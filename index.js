import { createQuotaReader } from './lib/quota.js';
import { createSessionService } from './lib/sessions.js';
import { createBalanceService } from './lib/balances.js';
import { createPetService } from './lib/pet.js';
import { readFile } from 'node:fs/promises';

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
  const pet = createPetService(ctx, config);

  const route = (path, handler, options = {}) => {
    ctx.effect(() => ctx.connection.fetch.register({
      path,
      methods: options.methods || ['GET'],
      requestBody: 'buffered',
      fetch: async request => {
        try {
          const url = new URL(request.url, 'http://localhost');
          let body = null;
          if (request.method === 'POST') {
            try {
              body = await request.json();
            } catch {
              body = {};
            }
          }
          return READY(await handler(url, body, request));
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
  route('/api/openkodo-cockpit/pet/status', () => pet.status());
  route('/api/openkodo-cockpit/pet/warm', (_url, body) => pet.warm(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/open', (_url, body) => pet.open(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/press', (_url, body) => pet.press(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/release', (_url, body) => pet.release(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/cancel', (_url, body) => pet.cancel(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/sync', (_url, body) => pet.sync(body), { methods: ['POST'] });
  route('/api/openkodo-cockpit/pet/close', () => pet.close(), { methods: ['POST'] });

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/openkodo-cockpit/outfit',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async request => {
      try {
        const url = new URL(request.url, 'http://localhost');
        const variant = url.searchParams.get('variant') === 'full' ? 'full' : 'bust';
        const file = pet.outfitAsset(url.searchParams.get('name') || 'deepseek', variant);
        if (!file) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
        const bytes = await readFile(file);
        return new Response(bytes, {
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'private, max-age=86400',
          },
        });
      } catch {
        return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
    },
  }));
}
