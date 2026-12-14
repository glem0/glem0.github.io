// Small HTTP helper for the scrapers: realistic User-Agent, timeouts, retries with
// backoff, a per-host politeness limiter so we never hammer a retailer, and a response-size cap.
//
// The whole request (headers AND body) is read inside the timeout and while the per-host slot is
// held, so "30 s timeout" and "2 in flight" are true for complete responses, not just for the
// time-to-headers, and a multi-GB or slowly trickling body cannot pin the job until the workflow's
// timeout-minutes. fetchResponse() therefore returns the Response with its body already read into
// `res.bodyText` (never call res.text()/res.json() on it).

// Requests look like a current desktop Chrome. Since Chrome 101 the UA string is "reduced": the
// platform is frozen at 10_15_7 and only the major version moves, so bumping CHROME_MAJOR now and
// then (chrome://version, or https://chromiumdash.appspot.com/releases) keeps it current. The
// sec-ch-ua client hints are what Chrome sends alongside it and are kept consistent with it.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const CHROME_MAJOR = 153; // stable in September 2026
export const USER_AGENT = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
export const BROWSER_HEADERS = {
  'user-agent': USER_AGENT,
  'sec-ch-ua': `"Google Chrome";v="${CHROME_MAJOR}", "Chromium";v="${CHROME_MAJOR}", "Not_A Brand";v="24"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'accept-language': 'en-AU,en;q=0.9',
};

const DEFAULTS = {
  timeoutMs: 30_000,
  retries: 4,
  perHostConcurrency: 2,
  perHostMinDelayMs: 350,
  // The largest real page today is ~1.4 MB (a Shopify products.json page) and the previous-data
  // fallback JSON ~3.3 MB; the curl path in scubadoctor.js has a comparable 64 MB maxBuffer.
  maxBodyBytes: 32 * 1024 * 1024,
};
const execFileP = promisify(execFile);

// A host enters this set only after a Node 429 and a successful curl retry. Some storefront WAFs
// rate-limit Undici's TLS/HTTP fingerprint while accepting the same browser headers over curl.
const curlFallbackHosts = new Set();

/** Per-host queue: at most N in flight and at least `minDelay` between request starts. */
class HostLimiter {
  constructor(concurrency, minDelayMs) {
    this.concurrency = concurrency;
    this.minDelayMs = minDelayMs;
    this.active = 0;
    this.lastStart = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.active >= this.concurrency) {
      await new Promise((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    // Reserve the start slot before sleeping: two waiters that computed the same wake time used to
    // start together (0 ms apart), so pairs of requests hit the shop every minDelay instead of one.
    const start = Math.max(Date.now(), this.lastStart + this.minDelayMs);
    this.lastStart = start;
    const wait = start - Date.now();
    if (wait > 0) await sleep(wait);
  }
  release() {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

const limiters = new Map();
function limiterFor(url, opts) {
  const host = new URL(url).host;
  if (!limiters.has(host)) {
    limiters.set(host, new HostLimiter(opts.perHostConcurrency, opts.perHostMinDelayMs));
  }
  return limiters.get(host);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(status, url, bodySnippet) {
    super(`HTTP ${status} for ${url}${bodySnippet ? `: ${bodySnippet}` : ''}`);
    this.status = status;
    this.url = url;
  }
}

/** Thrown (and never retried) when a response body exceeds opts.maxBodyBytes. */
export class BodyTooLargeError extends Error {
  constructor(url, bytes, limit) {
    super(`response body exceeds ${limit} bytes (${bytes}${bytes === limit ? '+' : ''} received) for ${url}`);
    this.url = url;
    this.limit = limit;
  }
}

/**
 * Read a Response body as UTF-8 text, at most `limit` bytes. Throws BodyTooLargeError as soon as the
 * limit is passed (Content-Length first, then while streaming) unless `truncate`, in which case the
 * first `limit` bytes are returned. Breaking out of the loop cancels the stream and frees the socket.
 */
async function readBody(res, url, limit, { truncate = false } = {}) {
  const declared = Number(res.headers.get('content-length'));
  if (!truncate && Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError(url, declared, limit);
  const chunks = [];
  let total = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > limit) {
        if (!truncate) throw new BodyTooLargeError(url, limit, limit);
        chunks.push(chunk.subarray(0, chunk.length - (total - limit)));
        break;
      }
      chunks.push(chunk);
    }
  }
  // TextDecoder (like Response.text()) drops a leading BOM, which JSON.parse would choke on.
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

const accepted = (res, opts) => res.ok || (opts.allowStatus && opts.allowStatus.includes(res.status));

function errorForResponse(res, url) {
  const snippet = String(res.bodyText || '').slice(0, 200).replace(/\s+/g, ' ');
  const err = new HttpError(res.status, url, snippet);
  const retryable = res.status === 429 || res.status >= 500;
  const retryAfter = Number(res.headers.get('retry-after'));
  err.retryAfterMs = retryable && Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 90) * 1000 : 0;
  return { err, retryable };
}

function curlHeaderArgs(opts) {
  const headers = {
    ...BROWSER_HEADERS,
    accept: opts.accept || 'application/json, text/html;q=0.9, */*;q=0.8',
    ...(opts.headers || {}),
  };
  let userAgent = USER_AGENT;
  const args = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    if (name.toLowerCase() === 'user-agent') {
      userAgent = String(value);
    } else {
      args.push('-H', `${name}: ${value}`);
    }
  }
  return ['-A', userAgent, ...args];
}

function parseCurlHeaders(stderr) {
  let result = null;
  for (const block of String(stderr || '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const status = /^HTTP\/\S+\s+(\d{3})\b/i.exec(lines[0] || '');
    if (!status) continue;
    const headers = new Headers();
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    result = { status: Number(status[1]), headers };
  }
  return result;
}

async function curlResponse(url, opts) {
  const timeoutSeconds = Math.max(0.001, opts.timeoutMs / 1000);
  const args = [
    '-sS', '--http1.1', '--location',
    '--max-time', String(timeoutSeconds),
    '--connect-timeout', String(Math.max(1, Math.min(10, timeoutSeconds))),
    '-D', '/dev/stderr',
    ...curlHeaderArgs(opts),
    '-X', opts.method || 'GET',
  ];
  if (opts.body !== undefined && opts.body !== null) args.push('--data-binary', String(opts.body));
  args.push(url);

  try {
    const { stdout, stderr } = await execFileP('curl', args, {
      encoding: 'utf8',
      maxBuffer: opts.maxBodyBytes,
    });
    const response = parseCurlHeaders(stderr);
    if (!response) throw new Error(`curl returned no HTTP status for ${url}`);
    return {
      ...response,
      ok: response.status >= 200 && response.status < 300,
      bodyText: stdout.replace(/^\uFEFF/, ''),
    };
  } catch (err) {
    if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new BodyTooLargeError(url, opts.maxBodyBytes, opts.maxBodyBytes);
    }
    throw err;
  }
}

async function fetchWithCurl(url, opts, limiter) {
  let lastErr;
  for (let attempt = 0; attempt <= opts.retries; attempt += 1) {
    await limiter.acquire();
    try {
      const res = await curlResponse(url, opts);
      if (accepted(res, opts)) return res;
      const { err, retryable } = errorForResponse(res, url);
      lastErr = err;
      if (!retryable) throw err;
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      if (err && err.code === 'ENOENT') throw new Error(`curl fallback unavailable for ${url}: curl binary not found`);
      if (err instanceof HttpError && !(err.status === 429 || err.status >= 500)) throw err;
      lastErr = err;
    } finally {
      limiter.release();
    }
    if (attempt < opts.retries) await sleep(Math.max(lastErr?.retryAfterMs || 0, 1000 * 2 ** attempt) + Math.random() * 250);
  }
  throw lastErr;
}

/**
 * Fetch a URL and return the Response (already checked for 2xx unless opts.allowStatus) with its
 * body read into `res.bodyText` (capped at opts.maxBodyBytes, read within opts.timeoutMs).
 * Retries on network errors, 429 and 5xx with exponential backoff; not on an oversized body.
 */
export async function fetchResponse(url, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const limiter = limiterFor(url, o);
  const host = new URL(url).host;
  if (curlFallbackHosts.has(host)) return fetchWithCurl(url, o, limiter);

  let lastErr;
  for (let attempt = 0; attempt <= o.retries; attempt += 1) {
    let nodeRateLimited = false;
    await limiter.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), o.timeoutMs);
    try {
      const res = await fetch(url, {
        method: o.method || 'GET',
        headers: {
          ...BROWSER_HEADERS,
          accept: o.accept || 'application/json, text/html;q=0.9, */*;q=0.8',
          ...(o.headers || {}),
        },
        body: o.body,
        redirect: 'follow',
        signal: controller.signal,
      });
      if (accepted(res, o)) {
        res.bodyText = await readBody(res, url, o.maxBodyBytes);
        return res;
      }
      const snippet = await readBody(res, url, 4096, { truncate: true }).catch(() => '');
      const { err, retryable } = errorForResponse({ status: res.status, headers: res.headers, bodyText: snippet }, url);
      lastErr = err;
      if (res.status === 429) nodeRateLimited = true;
      else if (!retryable) throw err;
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      if (err instanceof HttpError && !(err.status === 429 || err.status >= 500)) throw err;
      lastErr = err;
    } finally {
      clearTimeout(timer);
      limiter.release();
    }

    if (nodeRateLimited) {
      const response = await fetchWithCurl(url, o, limiter);
      curlFallbackHosts.add(host);
      return response;
    }
    if (attempt < o.retries) await sleep(Math.max(lastErr?.retryAfterMs || 0, 1000 * 2 ** attempt) + Math.random() * 250);
  }
  throw lastErr;
}

export async function fetchText(url, opts = {}) {
  const res = await fetchResponse(url, opts);
  return res.bodyText;
}

export async function fetchJson(url, opts = {}) {
  const res = await fetchResponse(url, { accept: 'application/json', ...opts });
  const text = res.bodyText;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
  }
}

/** Tiny helper: run `fn` over items with bounded concurrency, preserving order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
