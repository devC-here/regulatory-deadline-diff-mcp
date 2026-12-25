export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 10_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 15_000;
export const DEFAULT_USER_AGENT = 'RegulatoryDiffMCP/1.0 (+https://apify.com)';

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export class ValidationError extends Error {
  constructor(message, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

export class HttpError extends Error {
  constructor(message, { status = 0, url = '', bodySnippet = '', code = 'HTTP_ERROR' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    this.url = url;
    this.bodySnippet = bodySnippet;
  }
}

export class ResponseTooLargeError extends HttpError {
  constructor(maxBytes, url) {
    super(`Response exceeded maximum allowed size of ${maxBytes} bytes`, {
      status: 0,
      url,
      code: 'RESPONSE_TOO_LARGE',
    });
    this.name = 'ResponseTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export class TimeoutError extends HttpError {
  constructor(timeoutMs, url) {
    super(`Request timed out after ${timeoutMs} ms`, {
      status: 0,
      url,
      code: 'TIMEOUT',
    });
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export function redactUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    for (const secretParam of ['api_key', 'apikey', 'token', 'key']) {
      if (parsed.searchParams.has(secretParam)) {
        parsed.searchParams.set(secretParam, 'REDACTED');
      }
    }
    return parsed.toString();
  } catch {
    return String(rawUrl).replace(/([?&](?:api_key|apikey|token|key)=)[^&]+/gi, '$1REDACTED');
  }
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now(), maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS) {
  if (headerValue == null) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Math.round(seconds * 1000), maxRetryAfterMs);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(Math.max(0, parsedDate - nowMs), maxRetryAfterMs);
  }

  return null;
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

async function cancelBodyQuietly(response) {
  try {
    if (response?.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch {
    // Ignore stream cancel errors on retry cleanup
  }
}

async function readTextWithLimit(response, maxBytes, safeUrl) {
  const contentLengthRaw = getHeader(response.headers, 'content-length');
  if (contentLengthRaw !== null) {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await cancelBodyQuietly(response);
      throw new ResponseTooLargeError(maxBytes, safeUrl);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    const chunks = [];

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const byteLen = value?.byteLength ?? value?.length ?? 0;
        totalBytes += byteLen;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes, safeUrl);
        }
        if (value) {
          chunks.push(decoder.decode(value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } finally {
      if (typeof reader.releaseLock === 'function') {
        try {
          reader.releaseLock();
        } catch {
          // Already released or errored
        }
      }
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ResponseTooLargeError(maxBytes, safeUrl);
  }
  return text;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function snippet(text, maxLen = 240) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}...` : compact;
}

/**
 * Fetch a JSON response with timeout, max byte limit, and polite 429/5xx backoff.
 * Returns `{ status, headers, data, text, attempts }` for 2xx or `allowStatuses`.
 */
export async function fetchJsonResponse(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    nowImpl = () => Date.now(),
    method = 'GET',
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRetries = DEFAULT_MAX_RETRIES,
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
    allowStatuses = [],
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new ValidationError('No fetch implementation available.');
  }

  const safeUrl = redactUrl(url);
  const allowed = new Set(allowStatuses);
  const reqHeaders = {
    Accept: 'application/json',
    'User-Agent': DEFAULT_USER_AGENT,
    ...headers,
  };

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: reqHeaders,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (timedOut || err?.name === 'AbortError') {
        throw new TimeoutError(timeoutMs, safeUrl);
      }
      lastError = new HttpError(`Network error fetching ${safeUrl}: ${err?.message ?? String(err)}`, {
        url: safeUrl,
        code: 'NETWORK_ERROR',
      });
      if (attempt < maxRetries) {
        const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
        await sleepImpl(delayMs);
        continue;
      }
      throw lastError;
    }

    const status = Number(response?.status ?? 0);

    try {
      if (RETRYABLE_STATUSES.has(status) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(
          getHeader(response.headers, 'retry-after'),
          nowImpl(),
          maxRetryAfterMs,
        );
        await cancelBodyQuietly(response);
        const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
        await sleepImpl(retryAfterMs !== null ? retryAfterMs : backoffMs);
        continue;
      }

      const text = await readTextWithLimit(response, maxBytes, safeUrl);
      const isOk = (status >= 200 && status < 300) || allowed.has(status);

      if (!isOk) {
        throw new HttpError(`HTTP ${status} from ${safeUrl}`, {
          status,
          url: safeUrl,
          bodySnippet: snippet(text),
          code: status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
        });
      }

      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (parseErr) {
        throw new HttpError(`Invalid JSON from ${safeUrl}: ${parseErr.message}`, {
          status,
          url: safeUrl,
          bodySnippet: snippet(text),
          code: 'INVALID_JSON',
        });
      }

      return {
        status,
        headers: response.headers,
        data,
        text,
        attempts: attempt + 1,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new HttpError(`Exhausted retries fetching ${safeUrl}`, { url: safeUrl });
}

export async function fetchJsonWithRetry(url, options = {}) {
  const result = await fetchJsonResponse(url, options);
  return result.data;
}
