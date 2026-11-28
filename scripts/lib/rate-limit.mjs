/* Общий async-rate-limiter и retry с Retry-After/backoff+jitter/дедлайном. */

export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

export function retryDelayMs({ attempt = 0, retryAfter, baseMs = 1000, maxMs = 60_000, jitter = 0.25, random = Math.random } = {}) {
  const serverDelay = parseRetryAfter(retryAfter);
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  /* Retry-After — требование сервера, его нельзя срезать нашим maxMs;
     maxMs ограничивает только собственный экспоненциальный backoff. */
  const base = serverDelay ?? exp;
  const jitterMs = Math.round(base * jitter * random());
  return base + jitterMs;
}

export function createRateLimiter({ minIntervalMs = 0, maxRequests = 0, deadlineMs = 0, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last = null;
  let used = 0;
  return {
    async acquire() {
      if (deadlineMs && now() >= deadlineMs) throw new Error('automation deadline exceeded');
      if (maxRequests && used >= maxRequests) throw new Error('automation request cap reached');
      const wait = last === null ? 0 : minIntervalMs - (now() - last);
      if (wait > 0) await sleep(wait);
      if (deadlineMs && now() >= deadlineMs) throw new Error('automation deadline exceeded');
      last = now();
      used++;
    },
    get used() { return used; },
    get remaining() { return maxRequests ? Math.max(0, maxRequests - used) : null; },
  };
}

export async function retryRequest(request, {
  maxAttempts = 5,
  baseMs = 1000,
  maxMs = 60_000,
  jitter = 0.25,
  limiter,
  deadlineMs = 0,
  onRetry = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random,
  now = Date.now,
} = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (deadlineMs && now() >= deadlineMs) throw new Error('automation deadline exceeded');
    if (limiter) await limiter.acquire();
    try {
      const response = await request();
      if (response?.status === 429 || response?.status >= 500) {
        lastError = new Error('HTTP ' + response.status);
        if (attempt === maxAttempts - 1) return response;
        const waitMs = retryDelayMs({ attempt, retryAfter: response.headers?.get?.('retry-after'), baseMs, maxMs, jitter, random });
        if (deadlineMs && now() + waitMs >= deadlineMs) {
          lastError = new Error('automation deadline exceeded before retry');
          break;
        }
        onRetry({ attempt, waitMs, status: response.status, error: lastError });
        await sleep(waitMs);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts - 1) throw error;
      const waitMs = retryDelayMs({ attempt, baseMs, maxMs, jitter, random });
      if (deadlineMs && now() + waitMs >= deadlineMs) throw new Error('automation deadline exceeded before retry');
      onRetry({ attempt, waitMs, error });
      await sleep(waitMs);
    }
  }
  throw lastError ?? new Error('retry exhausted');
}
