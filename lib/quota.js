import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const DEFAULT_ORIGIN = 'https://api.openkodo.dev';
const DEFAULT_USAGE_PATH = '/api/plugin/usage';
const DEFAULT_REF = 'OPENKODO_API_KEY';
const DEFAULT_TIMEOUT_MS = 9_000;
const DEFAULT_DEADLINE_MS = 20_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_CACHE_MS = 20_000;
const DEFAULT_BACKGROUND_MS = 60_000;
const PERSIST_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 240 ? value : undefined;
const iso = value => {
  if (typeof value !== 'string' || value === '') return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};
const clampPercent = value => typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined;
const percentOf = (used, limit) => {
  const u = number(used);
  const l = number(limit);
  return u !== undefined && l !== undefined && l > 0 ? clampPercent((u / l) * 100) : undefined;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fingerprintKey = key => createHash('sha256').update(key).digest('hex').slice(0, 24);

function quotaCachePath() {
  const base = homeCandidates()[0] ?? join(homedir(), '.dsh');
  return join(base, 'storages', 'openkodo-cockpit', 'quota-cache.json');
}

function readPersistedQuota() {
  try {
    const record = JSON.parse(readFileSync(quotaCachePath(), 'utf8'));
    if (record !== null && typeof record === 'object' && record.version === 1
      && typeof record.fingerprint === 'string' && record.data !== null && typeof record.data === 'object'
      && Number.isFinite(Date.parse(record.fetchedAt))) return record;
  } catch {
    // A missing or corrupt cache is the same as no cache.
  }
  return undefined;
}

function writePersistedQuota(key, value) {
  try {
    const file = quotaCachePath();
    mkdirSync(dirname(file), { recursive: true });
    const record = {
      version: 1,
      fingerprint: fingerprintKey(key),
      data: value.data,
      fetchedAt: value.fetchedAt,
      savedAt: new Date().toISOString(),
    };
    const temp = `${file}.tmp-${process.pid}`;
    writeFileSync(temp, JSON.stringify(record), 'utf8');
    renameSync(temp, file);
  } catch {
    // Persistence is an availability bonus; never fail a quota read for it.
  }
}

function isTransientQuotaFailure(result) {
  if (result.code === 'network' || result.code === 'timeout' || result.code === 'server' || result.code === 'invalid-response') return true;
  if (result.code === 'rate-limited') return result.retryAfterMs === undefined || result.retryAfterMs <= 2_500;
  return false;
}

/** Candidate DSH homes, most authoritative first. */
function homeCandidates() {
  const roots = [];
  const add = value => {
    if (typeof value === 'string' && value.trim() !== '' && !roots.includes(value.trim())) roots.push(value.trim());
  };
  add(process.env.DSH_HOME);
  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.trim() !== '') {
    const profile = process.env.DSH_PROFILE_DIR.trim();
    add(join(profile, '..', '..'));
  }
  add(join(homedir(), '.dsh'));
  return roots;
}

/** Read one named ref from the flat `refs:` block of a DSH credential file. */
export function readCredentialFile(ref) {
  const safe = String(ref).replace(/[^A-Za-z0-9_]/g, '');
  if (safe === '') return undefined;
  const pattern = new RegExp(`^\\s+${safe}\\s*:\\s*(\\S+)\\s*$`, 'm');
  for (const home of homeCandidates()) {
    let raw;
    try {
      raw = readFileSync(join(home, '.credentials.yaml'), 'utf8');
    } catch {
      continue;
    }
    const block = /^refs:\s*$/m.exec(raw);
    if (block === null) continue;
    const lines = raw.slice(block.index).split(/\r?\n/).slice(1);
    for (const line of lines) {
      if (/^\S/.test(line)) break;
      const hit = pattern.exec(line);
      if (hit !== null && hit[1] !== undefined) return hit[1].replace(/^['"]|['"]$/g, '');
    }
  }
  return undefined;
}

/** Find an OpenKodo-shaped key in any ref of the credential file. */
function scanCredentialFileForOpenKodo() {
  for (const home of homeCandidates()) {
    let raw;
    try {
      raw = readFileSync(join(home, '.credentials.yaml'), 'utf8');
    } catch {
      continue;
    }
    const block = /^refs:\s*$/m.exec(raw);
    if (block === null) continue;
    const lines = raw.slice(block.index).split(/\r?\n/).slice(1);
    for (const line of lines) {
      if (/^\S/.test(line)) break;
      const hit = /^\s{2}([A-Za-z0-9_]+):\s*(\S+)\s*$/.exec(line);
      if (hit === null) continue;
      const value = hit[2].replace(/^['"]|['"]$/g, '');
      if (/^ok_(live|test)_/.test(value)) return { value, ref: hit[1], source: 'file' };
    }
  }
  return undefined;
}

/**
 * Resolve the OpenKodo key without returning it to the browser.
 * Order: configured apiKey, credentials service for apiKeyRef, environment,
 * DSH credential file, then any other OpenKodo key in that file/environment.
 */
export async function resolveKey(ctx, config = {}) {
  const hard = text(config.apiKey);
  if (hard !== undefined) return { value: hard.trim(), ref: 'config', source: 'config' };
  const ref = text(config.apiKeyRef) ?? DEFAULT_REF;
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(ref);
      if (hit !== undefined && hit !== null && typeof hit.value === 'string' && hit.value.trim() !== '') {
        return { value: hit.value.trim(), ref, source: 'credentials' };
      }
    } catch {
      // Fall through to local sources.
    }
  }
  const fromEnv = process.env[ref];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return { value: fromEnv.trim(), ref, source: 'env' };
  const fromFile = readCredentialFile(ref);
  if (fromFile !== undefined) return { value: fromFile, ref, source: 'file' };
  const scanned = scanCredentialFileForOpenKodo();
  if (scanned !== undefined) return scanned;
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && /^ok_(live|test)_/.test(value.trim())) return { value: value.trim(), ref: name, source: 'env' };
  }
  return undefined;
}

/** Validate and normalize the plugin usage payload; unknown fields are dropped. */
export function normalizeUsage(raw, fetchedAt = Date.now()) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const usage = source.usage !== null && typeof source.usage === 'object' ? source.usage : {};
  const includedMicros = number(source.credits_included_micros);
  const remainingMicros = number(source.credits_remaining_micros);
  const usedMicros = includedMicros !== undefined && remainingMicros !== undefined
    ? Math.max(0, includedMicros - remainingMicros)
    : undefined;
  const f5Limit = number(source.credits_per_5h_micros);
  const f5Used = number(source.cost_5h_micros);
  const w7Limit = number(source.credits_per_week_micros);
  const w7Used = number(source.cost_7d_micros);
  const f5Pct = clampPercent(number(source.window_5h_used_pct) ?? percentOf(f5Used, f5Limit));
  const w7Pct = clampPercent(number(source.window_7d_used_pct) ?? percentOf(w7Used, w7Limit));
  const monthPct = percentOf(usedMicros, includedMicros);
  const modelWindows = Array.isArray(source.model_windows)
    ? source.model_windows
      .filter(entry => entry !== null && typeof entry === 'object')
      .map(entry => ({ model: text(entry.model), limit: number(entry.limit), used: number(entry.used) }))
      .filter(entry => entry.model !== undefined)
      .slice(0, 32)
    : [];
  const rawWindow = source.model_window !== null && typeof source.model_window === 'object' ? source.model_window : undefined;
  const modelWindow = rawWindow !== undefined
    ? { model: text(rawWindow.model), limit: number(rawWindow.limit), used: number(rawWindow.used) }
    : (modelWindows[0] ?? null);
  const account = {
    requests: number(usage.requests),
    succeeded: number(usage.succeeded),
    failed: number(usage.failed),
    inputTokens: number(usage.input_tokens),
    outputTokens: number(usage.output_tokens),
    cachedTokens: number(usage.cached_tokens),
    cacheWriteTokens: number(usage.cache_write_tokens),
    costMicros: number(usage.cost_micros),
    chargedMicros: number(usage.charged_micros),
    cacheHitPct: clampPercent(number(usage.cache_hit_pct)),
    tokPerSecond: number(usage.tok_per_second),
    avgTtftMs: number(usage.avg_ttft_ms),
  };
  return {
    apiVersion: number(source.api_version),
    fetchedAt: new Date(fetchedAt).toISOString(),
    plan: text(source.plan),
    planCode: text(source.plan_code),
    planUsedPct: clampPercent(number(source.plan_used_pct)),
    includedMicros,
    remainingMicros,
    usedMicros,
    windows: {
      fiveHour: {
        limitMicros: f5Limit,
        usedMicros: f5Used,
        usedPct: f5Pct,
        remainingPct: f5Pct === undefined ? undefined : clampPercent(100 - f5Pct),
        resetsAt: iso(source.resets_5h_at),
        requests: number(source.requests_5h),
        requestsLimit: number(source.requests_limit_5h),
      },
      sevenDay: {
        limitMicros: w7Limit,
        usedMicros: w7Used,
        usedPct: w7Pct,
        remainingPct: w7Pct === undefined ? undefined : clampPercent(100 - w7Pct),
        resetsAt: iso(source.resets_7d_at),
        requests: number(source.requests_7d),
      },
      monthly: {
        limitMicros: includedMicros,
        usedMicros,
        remainingMicros,
        usedPct: monthPct,
        remainingPct: monthPct === undefined ? undefined : clampPercent(100 - monthPct),
        resetsAt: iso(source.period_end),
      },
    },
    resets5hAt: iso(source.resets_5h_at),
    resets7dAt: iso(source.resets_7d_at),
    periodEnd: iso(source.period_end),
    oldest5h: iso(source.oldest_5h),
    oldest7d: iso(source.oldest_7d),
    modelWindow,
    modelWindows,
    account,
  };
}

/**
 * Cached reader for the OpenKodo plugin usage API. The API key stays on the Host.
 *
 * Reliability layers:
 * - an in-memory fresh cache and a last-good snapshot;
 * - retries with bounded jittered backoff for transient network / 5xx errors;
 * - a persisted last-good snapshot per API key so a restart or a transient
 *   outage still shows the previous reading with a stale marker;
 * - a low-rate background refresh that keeps the cache warm even before the
 *   panel is opened.
 */
export function createQuotaReader(ctx, config = {}) {
  const origin = (text(config.origin) ?? DEFAULT_ORIGIN).replace(/\/+$/, '');
  const usagePath = text(config.usagePath) ?? DEFAULT_USAGE_PATH;
  const bounded = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
  const timeoutMs = bounded(config.requestTimeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 30_000);
  const deadlineMs = bounded(config.requestDeadlineMs, DEFAULT_DEADLINE_MS, 2_000, 60_000);
  const retryCount = Math.trunc(bounded(config.retryCount, DEFAULT_RETRIES, 1, 5));
  const cacheMs = bounded(config.quotaCacheMs, DEFAULT_CACHE_MS, 0, 3_600_000);
  const backgroundMs = typeof config.backgroundRefreshMs === 'number' && Number.isFinite(config.backgroundRefreshMs) && config.backgroundRefreshMs >= 0
    ? Math.min(600_000, Math.trunc(config.backgroundRefreshMs))
    : DEFAULT_BACKGROUND_MS;
  let cache;
  let lastGood;
  let inflight;
  let backgroundTimer;
  let disposed = false;
  let persisted;
  let persistedLoaded = false;

  function adoptPersisted(keyInfo) {
    if (!persistedLoaded) {
      persistedLoaded = true;
      persisted = readPersistedQuota();
    }
    if (lastGood !== undefined && lastGood.key === keyInfo.value) return;
    const record = persisted;
    if (record === undefined || record.fingerprint !== fingerprintKey(keyInfo.value)) return;
    const fetched = Date.parse(record.fetchedAt);
    if (!Number.isFinite(fetched) || Date.now() - fetched > PERSIST_MAX_AGE_MS) return;
    lastGood = {
      key: keyInfo.value,
      value: { ok: true, stale: false, data: record.data, fetchedAt: record.fetchedAt, keyRef: keyInfo.ref, keySource: 'cache' },
    };
  }

  async function fetchOnce(key, attemptTimeoutMs) {
    let response;
    try {
      response = await fetch(`${origin}${usagePath.startsWith('/') ? usagePath : `/${usagePath}`}`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': 'dsh-openkodo-cockpit/1.0',
        },
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
    } catch (error) {
      const timedOut = error !== null && typeof error === 'object'
        && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const cause = error !== null && typeof error === 'object' && error.cause !== null && typeof error.cause === 'object'
        ? (typeof error.cause.code === 'string' ? error.cause.code : typeof error.cause.message === 'string' ? error.cause.message : undefined)
        : undefined;
      return {
        ok: false,
        code: timedOut ? 'timeout' : 'network',
        message: timedOut ? 'OpenKodo 额度请求超时' : '无法连接 OpenKodo 额度服务',
        detail: typeof cause === 'string' ? cause.slice(0, 160) : undefined,
      };
    }
    let rawText = '';
    try {
      rawText = await response.text();
    } catch {
      return { ok: false, code: 'network', message: 'OpenKodo 响应读取失败' };
    }
    let parsed;
    try {
      parsed = rawText === '' ? undefined : JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const status = response.status;
      const code = status === 401 || status === 403 ? 'unauthorized'
        : status === 402 ? 'insufficient'
          : status === 429 ? 'rate-limited'
            : status >= 500 ? 'server' : 'http';
      const upstream = parsed !== null && typeof parsed === 'object'
        ? (text(parsed.error) ?? text(parsed.message))
        : undefined;
      const retryAfter = Number(response.headers.get('retry-after'));
      return {
        ok: false,
        code,
        status,
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
        message: upstream ?? `OpenKodo 返回 HTTP ${status}`,
      };
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, code: 'invalid-response', message: 'OpenKodo 额度响应格式无法识别' };
    }
    return { ok: true, data: normalizeUsage(parsed) };
  }

  async function fetchWithRetry(key) {
    let last;
    let attempt = 0;
    const deadline = Date.now() + deadlineMs;
    while (attempt < retryCount) {
      const remaining = deadline - Date.now();
      if (remaining < 900) break;
      attempt += 1;
      const attemptTimeoutMs = Math.max(1_200, Math.min(timeoutMs, remaining));
      last = await fetchOnce(key, attemptTimeoutMs);
      if (last.ok) return last;
      if (!isTransientQuotaFailure(last) || attempt >= retryCount) break;
      let delay = Math.min(1_600, 320 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 180);
      if (last.code === 'rate-limited' && last.retryAfterMs !== undefined) delay = Math.max(delay, last.retryAfterMs);
      if (Date.now() + delay + 900 >= deadline) break;
      await sleep(delay);
    }
    return last;
  }

  async function read(force = false) {
    const keyInfo = await resolveKey(ctx, config);
    if (keyInfo === undefined) {
      return {
        ok: false,
        code: 'unconfigured',
        message: '未配置 OPENKODO_API_KEY；请在「设置 → 模型」的 OpenKodo 提供商里填写 API Key',
      };
    }
    adoptPersisted(keyInfo);
    const now = Date.now();
    if (!force && cache !== undefined && cache.value !== undefined && cache.key === keyInfo.value && now - cache.at < cacheMs) {
      return cache.value;
    }
    if (inflight !== undefined) return inflight;
    const pending = (async () => {
      const result = await fetchWithRetry(keyInfo.value);
      if (result.ok) {
        const value = { ok: true, stale: false, data: result.data, fetchedAt: result.data.fetchedAt, keyRef: keyInfo.ref, keySource: keyInfo.source };
        lastGood = { key: keyInfo.value, value };
        cache = { key: keyInfo.value, at: Date.now(), value };
        writePersistedQuota(keyInfo.value, value);
        return value;
      }
      if (lastGood !== undefined && lastGood.key === keyInfo.value) {
        const value = {
          ok: true,
          stale: true,
          data: lastGood.value.data,
          fetchedAt: lastGood.value.fetchedAt,
          keyRef: keyInfo.ref,
          keySource: keyInfo.source,
          error: { code: result.code, message: result.message, status: result.status, retryAfterMs: result.retryAfterMs, detail: result.detail },
        };
        // Let the next automatic poll try the upstream again after a few seconds,
        // while concurrent readers still receive this stale snapshot promptly.
        const staleAt = cacheMs > 5_000 ? Date.now() - (cacheMs - 5_000) : Date.now();
        cache = { key: keyInfo.value, at: staleAt, value };
        return value;
      }
      return { ok: false, code: result.code, status: result.status, retryAfterMs: result.retryAfterMs, message: result.message, detail: result.detail };
    })();
    inflight = pending;
    try {
      return await pending;
    } finally {
      if (inflight === pending) inflight = undefined;
    }
  }

  function scheduleBackground(delay) {
    if (disposed || backgroundMs <= 0) return;
    if (backgroundTimer !== undefined) clearTimeout(backgroundTimer);
    backgroundTimer = setTimeout(async () => {
      backgroundTimer = undefined;
      if (disposed) return;
      let next = backgroundMs;
      try {
        const value = await read(false);
        if (value === undefined || value.ok === false) {
          next = value?.code === 'unconfigured' ? Math.min(backgroundMs, 300_000) : Math.min(backgroundMs, 30_000);
        } else if (value.stale) {
          next = Math.min(backgroundMs, 30_000);
        }
      } catch {
        next = Math.min(backgroundMs, 30_000);
      }
      if (!disposed) scheduleBackground(next);
    }, Math.max(100, delay));
    if (typeof backgroundTimer.unref === 'function') backgroundTimer.unref();
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      disposed = false;
      scheduleBackground(Math.min(1_500, backgroundMs));
      return () => {
        disposed = true;
        if (backgroundTimer !== undefined) clearTimeout(backgroundTimer);
        backgroundTimer = undefined;
      };
    });
  }

  return { read };
}
