import { createQuotaReader } from './lib/quota.js';
import { createSessionService } from './lib/sessions.js';
import { createBalanceService } from './lib/balances.js';

export const name = 'openkodo-cockpit';
export const inject = ['credentials', 'connection'];

const READY = value => Response.json(value, { headers: { 'Cache-Control': 'no-store' } });

/**
 * Host half of the OpenKodo cockpit. It owns every credential and upstream
 * request, and exposes only normalized, read-only data to the same-origin UI.
 */
export function apply(ctx, rawConfig) {
  const config = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {};
  const quota = createQuotaReader(ctx, config);
  const sessions = createSessionService(ctx, config);
  const balances = createBalanceService(ctx, config);

  const route = (path, handler) => {
    ctx.effect(() => ctx.connection.fetch.register({
      path,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          const url = new URL(request.url, 'http://localhost');
          return READY(await handler(url));
        } catch (error) {
          const message = error instanceof Error && error.message.length <= 240 ? error.message : '插件数据读取失败';
          return READY({ ok: false, code: 'failed', message });
        }
      },
    }));
  };

  route('/api/openkodo-cockpit/quota', url => quota.read(url.searchParams.get('refresh') === '1'));
  route('/api/openkodo-cockpit/session', url => sessions.snapshot(url.searchParams.get('id') ?? ''));
  route('/api/openkodo-cockpit/sessions', url => {
    const raw = Number(url.searchParams.get('limit') ?? '20');
    return sessions.list(Number.isFinite(raw) ? raw : 20);
  });
  route('/api/openkodo-cockpit/history', url => sessions.history(url.searchParams.get('refresh') === '1'));
  route('/api/openkodo-cockpit/balance', url => balances.read(
    url.searchParams.get('provider') ?? '',
    url.searchParams.get('refresh') === '1',
  ));
}
