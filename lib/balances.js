import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DORO_ORIGIN = 'https://doro.lat';
const DORO_DEFAULT_CREDENTIAL_KEY = 'doro-balance/primary';
const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const DEEPSEEK_DEFAULT_REF = 'DEEPSEEK_API_KEY';
const DORO_FALLBACK_PROVIDERS = ['gptdoro', 'dorogptastra'];
const DEEPSEEK_PROVIDERS = new Map([
  ['deepseek-official', 'deepseek'],
  ['deepseek', 'deepseek'],
  ['deepseek-account', 'deepseek-account'],
]);
const DEFAULT_CACHE_MS = 180_000;
const DEFAULT_TIMEOUT_MS = 12_000;
const STALE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const DECIMAL = /^-?\d{1,24}(?:\.\d{1,18})?$/;

const text = value => typeof value === 'string' && value.length > 0 && value.length <= 240 ? value : undefined;
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const nonNegative = value => {
  const n = finite(value);
  return n === undefined ? undefined : Math.max(0, n);
};

class BalanceError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.name = 'BalanceError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function hostVersion() {
  try {
    const dir = process.env.DSH_INSTALL_DIR;
    if (typeof dir !== 'string' || dir === '') return '0';
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '0';
  } catch {
    return '0';
  }
}

function settingsEntries(ctx) {
  try {
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
    if (settings !== undefined && settings !== null && typeof settings.describe === 'function') {
      const entries = settings.describe({ redactSecrets: true });
      if (Array.isArray(entries)) return entries;
    }
  } catch {
    // Settings are advisory: a missing service only disables automatic provider discovery.
  }
  return [];
}

function profilesOf(entries) {
  const profiles = new Map();
  for (const entry of entries) {
    const value = entry?.value;
    if (value === null || typeof value !== 'object') continue;
    if (value.providers !== null && typeof value.providers === 'object' && !Array.isArray(value.providers)) {
      for (const [id, profile] of Object.entries(value.providers)) {
        if (typeof id === 'string' && id !== '' && profile !== null && typeof profile === 'object') {
          profiles.set(id, profile);
        }
      }
    }
    if (typeof value.provider === 'string' && value.provider !== '') profiles.set(value.provider, value);
  }
  return profiles;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isDoroProvider(profile) {
  if (profile === null || typeof profile !== 'object') return false;
  const host = hostOf(profile.baseURL);
  return host === 'doro.lat' || host.endsWith('.doro.lat');
}

function providerKind(provider, entries, config) {
  if (typeof provider !== 'string' || provider === '') return undefined;
  const knownDeepSeek = DEEPSEEK_PROVIDERS.get(provider);
  if (knownDeepSeek !== undefined) return knownDeepSeek;

  const profiles = profilesOf(entries);
  if (isDoroProvider(profiles.get(provider))) return 'doro';

  const fallback = Array.isArray(config.doroProviders)
    ? config.doroProviders.filter(item => typeof item === 'string' && item !== '')
    : DORO_FALLBACK_PROVIDERS;
  if (fallback.includes(provider)) return 'doro';
  return undefined;
}

function credentialService(ctx) {
  const service = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  return service !== undefined && service !== null ? service : undefined;
}

async function resolveCredential(ctx, ref) {
  const credentials = credentialService(ctx);
  if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined;
  try {
    const hit = await credentials.resolve(ref);
    const value = typeof hit?.value === 'string' ? hit.value.trim() : '';
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

async function fetchJson(url, options, timeoutMs) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new BalanceError('timeout');
    throw new BalanceError('network');
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403
      ? 'unauthorized'
      : response.status === 429
        ? 'rate-limited'
        : response.status >= 500 ? 'server' : 'failed';
    throw new BalanceError(code, { status: response.status });
  }
  if (body === null || typeof body !== 'object') throw new BalanceError('invalid-response');
  return body;
}

async function readDoro(ctx, config, timeoutMs) {
  const credentials = credentialService(ctx);
  const key = text(config.doroCredentialKey) ?? DORO_DEFAULT_CREDENTIAL_KEY;
  if (credentials === undefined || typeof credentials.readRecord !== 'function') {
    throw new BalanceError('unconfigured');
  }
  let record;
  try {
    record = await credentials.readRecord(key);
  } catch {
    throw new BalanceError('unavailable');
  }
  const userId = record?.kind === 'grant' ? String(record.payload?.userId ?? '') : '';
  const token = record?.kind === 'grant' && typeof record.payload?.token === 'string' ? record.payload.token : '';
  if (!/^\d+$/.test(userId) || token === '') throw new BalanceError('unconfigured');

  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
    'new-api-user': userId,
  };
  const [statusPayload, accountPayload] = await Promise.all([
    fetchJson(`${DORO_ORIGIN}/api/status`, { headers }, timeoutMs),
    fetchJson(`${DORO_ORIGIN}/api/user/self`, { headers }, timeoutMs),
  ]);
  if (statusPayload?.success !== true || accountPayload?.success !== true) {
    throw new BalanceError('invalid-response');
  }
  const unit = nonNegative(statusPayload.data?.quota_per_unit);
  const quota = nonNegative(accountPayload.data?.quota);
  if (unit === undefined || unit <= 0 || quota === undefined) throw new BalanceError('invalid-response');
  if (String(accountPayload.data?.id ?? '') !== userId) throw new BalanceError('unauthorized');
  const usd = quota / unit;

  return {
    ok: true,
    kind: 'doro',
    status: 'ready',
    balances: [{ currency: 'USD', amount: usd.toFixed(2) }],
    isAvailable: usd > 0,
    updatedAt: new Date().toISOString(),
  };
}

function deepseekSettings(entries) {
  const exact = entries.find(entry => {
    const ns = String(entry?.ns ?? '');
    return ns === 'llm-deepseek' || ns.endsWith(':llm-deepseek') || ns.endsWith('/llm-deepseek');
  });
  if (exact !== undefined) return exact.value;
  const byRef = entries.find(entry => entry?.value?.apiKeyEnv === DEEPSEEK_DEFAULT_REF);
  return byRef?.value;
}

async function readDeepSeekApi(ctx, config, entries, timeoutMs) {
  const provider = deepseekSettings(entries) ?? {};
  const ref = text(provider.apiKeyEnv) ?? DEEPSEEK_DEFAULT_REF;
  const baseURL = text(provider.baseURL) ?? text(process.env.DEEPSEEK_BASE_URL) ?? DEEPSEEK_ORIGIN;
  let origin;
  try {
    const url = new URL(baseURL);
    if (url.username !== '' || url.password !== '') throw new Error('credentials');
    origin = url.origin;
  } catch {
    throw new BalanceError('invalid-response');
  }
  if (origin !== DEEPSEEK_ORIGIN) throw new BalanceError('endpoint');

  const key = await resolveCredential(ctx, ref);
  if (key === undefined) throw new BalanceError('unconfigured');
  if (!/^[\x21-\x7E]{1,1024}$/.test(key) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(key) || /^(["']).*\1$/.test(key)) {
    throw new BalanceError('unauthorized');
  }
  const payload = await fetchJson(DEEPSEEK_BALANCE_URL, {
    headers: { accept: 'application/json', authorization: `Bearer ${key}` },
  }, timeoutMs);
  if (typeof payload.is_available !== 'boolean' || !Array.isArray(payload.balance_infos)
    || payload.balance_infos.length === 0 || payload.balance_infos.length > 2) {
    throw new BalanceError('invalid-response');
  }
  const balances = [];
  for (const row of payload.balance_infos) {
    if (row === null || typeof row !== 'object' || !['CNY', 'USD'].includes(row.currency)
      || typeof row.total_balance !== 'string' || !DECIMAL.test(row.total_balance)
      || balances.some(item => item.currency === row.currency)) {
      throw new BalanceError('invalid-response');
    }
    balances.push({ currency: row.currency, amount: row.total_balance });
  }
  return {
    ok: true,
    kind: 'deepseek',
    status: 'ready',
    balances,
    isAvailable: payload.is_available,
    updatedAt: new Date().toISOString(),
  };
}

function walletAmount(value) {
  if (typeof value !== 'string' || !DECIMAL.test(value)) return undefined;
  return value;
}

function sumWallets(wallets) {
  const totals = new Map();
  for (const wallet of wallets) {
    if (wallet === null || typeof wallet !== 'object' || !['CNY', 'USD'].includes(wallet.currency)) {
      throw new BalanceError('invalid-response');
    }
    const amount = walletAmount(wallet.balance);
    if (amount === undefined) throw new BalanceError('invalid-response');
    totals.set(wallet.currency, (totals.get(wallet.currency) ?? 0) + Number(amount));
  }
  return [...totals.entries()]
    .map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) }))
    .sort((left, right) => left.currency === right.currency ? 0 : left.currency === 'CNY' ? -1 : 1);
}

async function readDeepSeekAccount(ctx) {
  const service = typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined;
  if (service === undefined || service === null || typeof service.getBalance !== 'function') {
    throw new BalanceError('unavailable');
  }
  const result = await service.getBalance({
    version: hostVersion(),
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  });
  if (result === null || result === undefined) throw new BalanceError('signed-out');
  if (result.status !== 'ready') throw new BalanceError('server');
  const recharge = Array.isArray(result.value) ? result.value : [];
  const bonus = Array.isArray(result.bonusWallets) ? result.bonusWallets : [];
  const balances = sumWallets([...recharge, ...bonus]);
  const bonusBalances = sumWallets(bonus);
  if (balances.length === 0) throw new BalanceError('invalid-response');
  return {
    ok: true,
    kind: 'deepseek-account',
    status: 'ready',
    balances,
    bonusBalances,
    isAvailable: balances.some(row => Number(row.amount) > 0),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeFailure(error) {
  if (error instanceof BalanceError) return { code: error.code, ...(error.status ? { status: error.status } : {}) };
  return { code: 'failed' };
}

/**
 * Provider-aware balance reader. A provider is mapped to doro.lat, the official
 * DeepSeek API-key balance, or the signed-in DeepSeek account balance. Last-good
 * values remain available briefly and are returned as stale when the upstream
 * fails transiently.
 */
export function createBalanceService(ctx, config = {}) {
  const cacheMs = finite(config.balanceCacheMs) !== undefined
    ? Math.max(0, Math.min(30 * 60_000, config.balanceCacheMs))
    : DEFAULT_CACHE_MS;
  const timeoutMs = finite(config.balanceTimeoutMs) !== undefined
    ? Math.max(1000, Math.min(30_000, config.balanceTimeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const slots = new Map();

  async function fetchKind(kind, entries) {
    if (kind === 'doro') return readDoro(ctx, config, timeoutMs);
    if (kind === 'deepseek') return readDeepSeekApi(ctx, config, entries, timeoutMs);
    if (kind === 'deepseek-account') return readDeepSeekAccount(ctx);
    throw new BalanceError('unmapped');
  }

  function slotOf(kind) {
    let slot = slots.get(kind);
    if (slot === undefined) {
      slot = { value: undefined, at: 0, pending: undefined };
      slots.set(kind, slot);
    }
    return slot;
  }

  async function read(provider, force = false) {
    if (typeof provider !== 'string' || provider === '' || provider.length > 160) {
      return { ok: false, code: 'bad-request' };
    }
    const entries = settingsEntries(ctx);
    const kind = providerKind(provider, entries, config);
    if (kind === undefined) return { ok: false, code: 'unmapped', provider };
    const slot = slotOf(kind);
    const now = Date.now();
    if (!force && slot.value !== undefined && now - slot.at < cacheMs) {
      return { ...slot.value, provider };
    }
    try {
      let result;
      if (slot.pending !== undefined) {
        result = await slot.pending;
      } else {
        slot.pending = (async () => {
          try {
            const value = await fetchKind(kind, entries);
            slot.value = value;
            slot.at = Date.now();
            return value;
          } catch (error) {
            const failure = normalizeFailure(error);
            if (slot.value !== undefined && Date.now() - slot.at <= STALE_MAX_AGE_MS && failure.code !== 'unconfigured') {
              return { ...slot.value, status: 'stale', error: failure };
            }
            throw Object.assign(new BalanceError(failure.code, failure.status ? { status: failure.status } : {}), {});
          } finally {
            slot.pending = undefined;
          }
        })();
        result = await slot.pending;
      }
      return { ...result, provider };
    } catch (error) {
      const failure = normalizeFailure(error);
      return {
        ok: false,
        code: failure.code,
        provider,
        kind,
        ...(failure.status === undefined ? {} : { status: failure.status }),
      };
    }
  }

  return { read };
}
