const DAY_MS = 86_400_000;
const HISTORY_WEEKS = 14;
const HISTORY_STALE_MS = 60_000;
const TITLE_LIMIT = 20;

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const nonNegative = value => Math.max(0, finite(value));
const int = value => Math.round(nonNegative(value));
const round1 = value => Math.round(value * 10) / 10;
const round2 = value => Math.round(value * 100) / 100;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function dateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

/** Monday-based 14-week grid ending on the Sunday of the current week. */
function historyWindow(now = new Date(), weeks = HISTORY_WEEKS) {
  const today = startOfDay(now);
  const mondayOffset = (today.getDay() + 6) % 7;
  const thisMonday = addDays(today, -mondayOffset);
  const start = addDays(thisMonday, -(weeks - 1) * 7);
  const end = addDays(thisMonday, 6);
  return { start, end, today, weeks, thisMonday };
}

function streamDurationMs(stream) {
  if (!Array.isArray(stream)) return 0;
  let first = Infinity;
  let last = -Infinity;
  for (const record of stream) {
    if (record === null || typeof record !== 'object') continue;
    if (Array.isArray(record.dt) && typeof record.time0 === 'number' && Number.isFinite(record.time0)) {
      let span = 0;
      for (const part of record.dt) span += nonNegative(part);
      first = Math.min(first, record.time0);
      last = Math.max(last, record.time0 + span);
    } else if (typeof record.time === 'number' && Number.isFinite(record.time)) {
      first = Math.min(first, record.time);
      last = Math.max(last, record.time);
    }
  }
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return 0;
  return last - first;
}

function estimateReasoningTokens(event) {
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks)) return 0;
  let chars = 0;
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      chars += block.text.length;
    }
  }
  return Math.round(chars / 4);
}

/**
 * Build the session metrics from the durable event log, with optional live
 * projections and token measurement. This is a pure function.
 */
export function computeMetrics({ id, title, events, live = false, projections, measurement }) {
  const eventBySeq = new Map();
  const stepsByKey = new Map();
  const turns = new Set();
  let currentHeader;
  let latestWindow = 0;

  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue;
    if (event.seq !== undefined) eventBySeq.set(event.seq, event);
    if (event.type === 'turn/start' && typeof event.data?.turn === 'number') turns.add(event.data.turn);
    if (event.type === 'request/header') {
      const config = event.data?.header?.config;
      if (config !== null && typeof config === 'object') currentHeader = config;
    }
    if (event.type === 'request/context' && typeof event.data?.contextWindow === 'number' && event.data.contextWindow > 0) {
      latestWindow = event.data.contextWindow;
    }
    if (event.type !== 'assistant/message' || event.data?.usage === undefined) continue;

    const usage = event.data.usage;
    const turn = typeof event.data.turn === 'number' ? event.data.turn : 0;
    const step = typeof event.data.step === 'number' ? event.data.step : 0;
    const inputTokens = nonNegative(usage.inputTokens);
    const cacheReadTokens = nonNegative(usage.cacheReadTokens);
    const cacheWriteTokens = nonNegative(usage.cacheWriteTokens);
    const outputTokens = nonNegative(usage.outputTokens);
    const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
    const source = event.data.message?.source;
    const durationMs = streamDurationMs(event.data.stream);
    const reasoningTokens = nonNegative(usage.reasoningTokens) || estimateReasoningTokens(event);
    const stepRecord = {
      key: `${turn}:${step}`,
      seq: finite(event.seq),
      time: finite(event.time),
      turn,
      step,
      model: typeof source?.model === 'string' ? source.model : undefined,
      provider: typeof source?.provider === 'string' ? source.provider : undefined,
      effort: typeof currentHeader?.reasoningEffort === 'string' ? currentHeader.reasoningEffort : undefined,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      contextTokens,
      totalTokens: contextTokens + outputTokens,
      durationMs,
      tokPerSec: durationMs > 0 && outputTokens > 0 ? round1(outputTokens / (durationMs / 1000)) : 0,
      cacheHitPct: contextTokens > 0 ? round1((cacheReadTokens / contextTokens) * 100) : 0,
    };
    stepsByKey.set(stepRecord.key, stepRecord);
  }

  const steps = [...stepsByKey.values()].sort((left, right) => left.seq - right.seq || left.time - right.time);
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let timedOutput = 0;
  let totalDurationMs = 0;
  for (const step of steps) {
    totalInput += step.inputTokens;
    totalCacheRead += step.cacheReadTokens;
    totalCacheWrite += step.cacheWriteTokens;
    totalOutput += step.outputTokens;
    if (step.durationMs > 0) {
      totalDurationMs += step.durationMs;
      timedOutput += step.outputTokens;
    }
  }
  const totalPrompt = totalInput + totalCacheRead + totalCacheWrite;
  const cumulativeTokens = totalPrompt + totalOutput;
  const lastStep = steps.at(-1);
  const pressure = projections?.contextPressure;
  const windowTokens = latestWindow || nonNegative(pressure?.contextWindow) || 0;
  let currentTokens = 0;
  for (const candidate of [pressure?.projectedTokens, pressure?.pressureTokens, measurement?.totalTokens, lastStep?.contextTokens]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      currentTokens = candidate;
      break;
    }
  }

  let lastSpeed = 0;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].tokPerSec > 0) {
      lastSpeed = steps[index].tokPerSec;
      break;
    }
  }
  const averageSpeed = totalDurationMs > 0 && timedOutput > 0 ? round1(timedOutput / (totalDurationMs / 1000)) : 0;

  const base = projections?.contextBreakdown;
  const categories = { tools: 0, messages: 0, system: 0, rules: 0, thinking: 0 };
  const baseTotal = base === undefined ? 0 : nonNegative(base.systemTokens) + nonNegative(base.toolsTokens) + nonNegative(base.messageTokens);
  if (base !== undefined && baseTotal > 0) {
    const systemTokens = nonNegative(base.systemTokens);
    const toolsSchema = nonNegative(base.toolsTokens);
    const messageTotal = nonNegative(base.messageTokens);
    const weights = { tools: 0, messages: 0, rules: 0, thinking: 0 };
    if (Array.isArray(measurement?.nodes)) {
      for (const node of measurement.nodes) {
        const event = eventBySeq.get(node?.seq);
        if (event === undefined || event.type === 'system/message') continue;
        const tokens = nonNegative(node.tokens);
        if (event.type === 'tool/result') weights.tools += tokens;
        else if (event.type === 'developer/message') weights.rules += tokens;
        else if (event.type === 'assistant/message') {
          const reasoning = Math.min(tokens, estimateReasoningTokens(event));
          weights.thinking += reasoning;
          weights.messages += tokens - reasoning;
        } else weights.messages += tokens;
      }
    }
    const weightTotal = weights.tools + weights.messages + weights.rules + weights.thinking;
    if (weightTotal > 0 && messageTotal > 0) {
      const scale = messageTotal / weightTotal;
      categories.tools = toolsSchema + weights.tools * scale;
      categories.messages = weights.messages * scale;
      categories.rules = weights.rules * scale;
      categories.thinking = weights.thinking * scale;
    } else {
      categories.tools = toolsSchema;
      categories.messages = messageTotal;
    }
    categories.system = systemTokens;
  } else {
    categories.messages = currentTokens || lastStep?.contextTokens || 0;
  }

  const breakdown = [
    { key: 'tools', tokens: int(categories.tools) },
    { key: 'messages', tokens: int(categories.messages) },
    { key: 'system', tokens: int(categories.system) },
    { key: 'rules', tokens: int(categories.rules) },
    { key: 'thinking', tokens: int(categories.thinking) },
  ];
  let breakdownTotal = breakdown.reduce((total, row) => total + row.tokens, 0);
  // Provider pressure and heuristic surface pricing can differ by a few
  // percent after compaction. Scale the displayed composition to the same
  // total as the orb so rows, percentages and the context headline agree.
  if (currentTokens > 0 && breakdownTotal > 0 && Math.abs(breakdownTotal - currentTokens) >= 1) {
    const factor = currentTokens / breakdownTotal;
    let scaledTotal = 0;
    let largest = 0;
    for (let index = 0; index < breakdown.length; index += 1) {
      breakdown[index] = { key: breakdown[index].key, tokens: Math.round(breakdown[index].tokens * factor) };
      scaledTotal += breakdown[index].tokens;
      if (breakdown[index].tokens > breakdown[largest].tokens) largest = index;
    }
    const residual = Math.round(currentTokens) - scaledTotal;
    if (residual !== 0 && breakdown[largest].tokens + residual >= 0) {
      breakdown[largest] = { key: breakdown[largest].key, tokens: breakdown[largest].tokens + residual };
    }
    breakdownTotal = breakdown.reduce((total, row) => total + row.tokens, 0);
  }
  const recentSteps = steps.slice(-12).reverse().map(step => ({
    n: steps.indexOf(step) + 1,
    turn: step.turn,
    step: step.step,
    seq: step.seq,
    time: step.time,
    model: step.model,
    provider: step.provider,
    effort: step.effort,
    contextTokens: round1(step.contextTokens),
    outputTokens: round1(step.outputTokens),
    cacheReadTokens: round1(step.cacheReadTokens),
    cacheHitPct: step.cacheHitPct,
    tokPerSec: step.tokPerSec,
  }));
  const model = typeof currentHeader?.model === 'string' && currentHeader.model !== '' ? currentHeader.model : (lastStep?.model ?? null);
  const provider = typeof currentHeader?.provider === 'string' && currentHeader.provider !== '' ? currentHeader.provider : (lastStep?.provider ?? null);
  const effort = typeof currentHeader?.reasoningEffort === 'string' && currentHeader.reasoningEffort !== '' ? currentHeader.reasoningEffort : (lastStep?.effort ?? null);

  return {
    ok: true,
    id,
    title: typeof title === 'string' ? title : '',
    live,
    model,
    provider,
    effort,
    context: {
      used: round1(currentTokens),
      window: round1(windowTokens),
      remainingPct: windowTokens > 0 ? Math.max(0, Math.min(100, round1((1 - currentTokens / windowTokens) * 100))) : null,
      breakdown,
      breakdownTotal,
    },
    totals: {
      inputTokens: int(totalInput),
      cacheReadTokens: int(totalCacheRead),
      cacheWriteTokens: int(totalCacheWrite),
      outputTokens: int(totalOutput),
      inputTotalTokens: int(totalInput + totalCacheRead + totalCacheWrite),
      totalTokens: int(cumulativeTokens),
    },
    cache: {
      avgHitPct: totalPrompt > 0 ? round1((totalCacheRead / totalPrompt) * 100) : 0,
      latestHitPct: lastStep?.cacheHitPct ?? 0,
      latestReadTokens: int(lastStep?.cacheReadTokens ?? 0),
      latestNewTokens: int(lastStep?.inputTokens ?? 0),
    },
    speed: {
      last: lastSpeed,
      avg: averageSpeed,
    },
    turns: turns.size || new Set(steps.map(step => step.turn)).size,
    steps: steps.length,
    recentSteps,
    updatedAt: new Date().toISOString(),
  };
}

function extractUsageBuckets(events, inheritedEventCount, target) {
  const finalSteps = new Map();
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    if (event.type !== 'assistant/message' || event.data?.usage === undefined) continue;
    const seq = finite(event.seq);
    if (seq < inheritedEventCount) continue;
    const turn = typeof event.data.turn === 'number' ? event.data.turn : 0;
    const step = typeof event.data.step === 'number' ? event.data.step : seq;
    const key = `${turn}:${step}`;
    const source = event.data.message?.source;
    const rawModel = typeof source?.model === 'string' && source.model !== '' ? source.model : 'unknown';
    // Roll dated snapshots (for example `...-1214`) into their base model in
    // the history breakdown so one model does not appear as two rows.
    const model = rawModel.replace(/-\d{4}$/, '').toLowerCase();
    finalSteps.set(key, {
      time: finite(event.time),
      model,
      input: nonNegative(event.data.usage.inputTokens),
      cacheRead: nonNegative(event.data.usage.cacheReadTokens),
      cacheWrite: nonNegative(event.data.usage.cacheWriteTokens),
      output: nonNegative(event.data.usage.outputTokens),
    });
  }
  for (const step of finalSteps.values()) {
    const day = dateKey(new Date(step.time));
    if (!target.has(day)) target.set(day, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, models: new Map() });
    const bucket = target.get(day);
    bucket.input += step.input;
    bucket.cacheRead += step.cacheRead;
    bucket.cacheWrite += step.cacheWrite;
    bucket.output += step.output;
    bucket.models.set(step.model, (bucket.models.get(step.model) ?? 0) + step.input + step.cacheRead + step.cacheWrite + step.output);
  }
}

/**
 * Session-scoped reads: live metrics, recent session list and local history.
 */
export function createSessionService(ctx, config = {}) {
  const get = name => typeof ctx.get === 'function' ? ctx.get(name) : undefined;
  const historyCacheMs = Number.isFinite(config.historyCacheMs) && config.historyCacheMs >= 0
    ? Math.min(10 * 60_000, config.historyCacheMs)
    : HISTORY_STALE_MS;
  const historyMaxSessions = Number.isFinite(config.historyMaxSessions) && config.historyMaxSessions >= 1
    ? Math.min(400, Math.trunc(config.historyMaxSessions))
    : 48;
  const sessionUsageCache = new Map();
  let historyCache;
  let historyInflight;

  async function readTitle(id) {
    const query = get('sessionQuery');
    if (query === undefined || query === null || typeof query.readTitle !== 'function') return undefined;
    try {
      const snapshot = await query.readTitle(id);
      return typeof snapshot?.title === 'string' && snapshot.title !== '' ? snapshot.title : undefined;
    } catch {
      return undefined;
    }
  }

  async function liveOrPersisted(id) {
    const sessions = get('sessions');
    const live = sessions !== undefined && sessions !== null && typeof sessions.get === 'function' ? sessions.get(id) : undefined;
    if (live !== undefined && live !== null) {
      return {
        header: live.header,
        inheritedEventCount: finite(live.inheritedEventCount),
        events: typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : [],
        liveSession: live,
      };
    }
    const query = get('sessionQuery');
    if (query === undefined || query === null || typeof query.readSession !== 'function') return undefined;
    const snapshot = await query.readSession(id);
    return {
      header: snapshot.session,
      inheritedEventCount: finite(snapshot.inheritedEventCount),
      events: Array.isArray(snapshot.events) ? snapshot.events : [],
      liveSession: undefined,
    };
  }

  async function snapshot(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(id)) {
      return { ok: false, code: 'bad-request', message: '会话标识无效' };
    }
    let loaded;
    try {
      loaded = await liveOrPersisted(id);
    } catch (error) {
      const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : '会话读取失败';
      return { ok: false, code: 'session-unreadable', message };
    }
    if (loaded === undefined) return { ok: false, code: 'unavailable', message: '当前 Host 没有可用的会话查询服务' };

    let projections;
    let measurement;
    if (loaded.liveSession !== undefined) {
      try {
        const projectionService = get('sessionProjections');
        if (projectionService !== undefined && projectionService !== null && typeof projectionService.getProjections === 'function') {
          const result = projectionService.getProjections(loaded.liveSession, ['contextPressure', 'contextBreakdown']);
          projections = result?.values;
        }
      } catch {
        // Projections are optional; raw events still provide a complete fallback.
      }
      try {
        const tokenMeter = get('tokenMeter');
        if (tokenMeter !== undefined && tokenMeter !== null && typeof tokenMeter.measure === 'function') {
          measurement = tokenMeter.measure(loaded.liveSession);
        }
      } catch {
        // Measurement is optional.
      }
    } else {
      try {
        const projectionService = get('sessionProjections');
        if (projectionService !== undefined && projectionService !== null && typeof projectionService.getProjectionsFromCache === 'function') {
          const result = projectionService.getProjectionsFromCache(loaded.header, ['contextPressure', 'contextBreakdown']);
          projections = result?.values;
        }
      } catch {
        // Zero-I/O cache read is best effort.
      }
    }

    const title = await readTitle(id);
    const metrics = computeMetrics({
      id,
      title,
      events: loaded.events,
      live: loaded.liveSession !== undefined,
      projections,
      measurement,
    });
    return metrics;
  }

  async function list(limit = 20) {
    const query = get('sessionQuery');
    if (query === undefined || query === null || typeof query.listSessions !== 'function') {
      return { ok: false, code: 'unavailable', message: '当前 Host 没有可用的会话列表服务' };
    }
    const safeLimit = Math.max(1, Math.min(40, Number.isFinite(limit) ? Math.trunc(limit) : 20));
    let records;
    try {
      records = await query.listSessions(AbortSignal.timeout(10_000));
    } catch (error) {
      return { ok: false, code: 'failed', message: error instanceof Error ? error.message : '会话列表读取失败' };
    }
    const selected = (Array.isArray(records) ? records : [])
      .filter(record => record !== null && typeof record === 'object' && record.header !== null && typeof record.header === 'object')
      .sort((left, right) => finite(right.header.createdAt) - finite(left.header.createdAt))
      .slice(0, safeLimit);
    const ids = selected.map(record => record.header.id);
    const titles = new Map();
    if (ids.length > 0) {
      try {
        if (typeof query.readTitleSnapshots === 'function') {
          const results = await query.readTitleSnapshots(ids);
          for (const result of Array.isArray(results) ? results : []) {
            if (result?.status === 'fulfilled' && typeof result.value?.title?.title === 'string') {
              titles.set(result.sessionId, result.value.title.title);
            }
          }
        } else {
          const resolved = await Promise.all(ids.map(async id => [id, await readTitle(id)]));
          for (const [id, title] of resolved) if (typeof title === 'string') titles.set(id, title);
        }
      } catch {
        // Titles fall back to the id prefix in the Client.
      }
    }
    return {
      ok: true,
      sessions: selected.map(record => ({
        id: record.header.id,
        title: titles.get(record.header.id) ?? '',
        createdAt: finite(record.header.createdAt),
        live: record.live === true,
        cwd: typeof record.header.cwd === 'string' ? record.header.cwd : null,
      })),
    };
  }

  async function historyEntry(record, query) {
    const id = record.header.id;
    const cached = sessionUsageCache.get(id);
    if (cached !== undefined && record.live !== true) return cached;
    const loaded = await liveOrPersisted(id);
    if (loaded === undefined) return null;
    const target = new Map();
    extractUsageBuckets(loaded.events, loaded.inheritedEventCount, target);
    const lastSeq = finite(loaded.events.at(-1)?.seq);
    const entry = { live: record.live === true, seq: lastSeq, buckets: target };
    if (record.live !== true) sessionUsageCache.set(id, entry);
    return entry;
  }

  async function computeHistory() {
    const query = get('sessionQuery');
    if (query === undefined || query === null || typeof query.listSessions !== 'function') {
      return { ok: false, code: 'unavailable', message: '当前 Host 没有可用的历史会话服务' };
    }
    const { start, end, today, weeks } = historyWindow(new Date(), HISTORY_WEEKS);
    const startMs = start.getTime();
    const oldestCreated = startMs - 30 * DAY_MS;
    let records;
    try {
      records = await query.listSessions(AbortSignal.timeout(12_000));
    } catch (error) {
      return { ok: false, code: 'failed', message: error instanceof Error ? error.message : '会话列表读取失败' };
    }
    const candidates = (Array.isArray(records) ? records : []).filter(record => {
      if (record === null || typeof record !== 'object' || record.header === null || typeof record.header !== 'object') return false;
      return record.live === true || finite(record.header.createdAt) >= oldestCreated;
    });
    // Live sessions are cheap to read and usually carry the freshest usage.
    // Persisted logs need a replay, so cap the work to the newest sessions;
    // 80 recent sessions comfortably cover the 7-day trend on a busy profile.
    const targets = candidates
      .sort((left, right) => Number(right.live === true) - Number(left.live === true) || finite(right.header.createdAt) - finite(left.header.createdAt))
      .slice(0, historyMaxSessions);
    const merged = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const index = cursor;
        cursor += 1;
        try {
          const entry = await historyEntry(targets[index], query);
          if (entry === null) continue;
          for (const [day, bucket] of entry.buckets) {
            if (!merged.has(day)) merged.set(day, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, models: new Map() });
            const target = merged.get(day);
            target.input += bucket.input;
            target.cacheRead += bucket.cacheRead;
            target.cacheWrite += bucket.cacheWrite;
            target.output += bucket.output;
            for (const [model, tokens] of bucket.models) {
              target.models.set(model, (target.models.get(model) ?? 0) + tokens);
            }
          }
        } catch {
          // A single unreadable session must not blank the history.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, targets.length)) }, worker));

    const days = [];
    for (let index = 0; index < weeks * 7; index += 1) {
      const date = addDays(start, index);
      const key = dateKey(date);
      const bucket = merged.get(key);
      const input = int(bucket?.input ?? 0);
      const cacheRead = int(bucket?.cacheRead ?? 0);
      const cacheWrite = int(bucket?.cacheWrite ?? 0);
      const output = int(bucket?.output ?? 0);
      days.push({
        date: key,
        weekday: (date.getDay() + 6) % 7,
        future: date.getTime() > today.getTime(),
        input,
        cacheRead,
        cacheWrite,
        output,
        total: input + cacheRead + cacheWrite + output,
        models: Object.fromEntries([...(bucket?.models ?? new Map())].sort((left, right) => right[1] - left[1])),
      });
    }

    const todayKey = dateKey(today);
    const sevenStart = dateKey(addDays(today, -6));
    const days7 = days.filter(day => day.date >= sevenStart && day.date <= todayKey);
    const totals7 = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
    const modelTotals = new Map();
    let activeDays7 = 0;
    let peakDay = null;
    for (const day of days7) {
      totals7.input += day.input;
      totals7.cacheRead += day.cacheRead;
      totals7.cacheWrite += day.cacheWrite;
      totals7.output += day.output;
      totals7.total += day.total;
      if (day.total > 0) activeDays7 += 1;
      if (day.total > 0 && (peakDay === null || day.total > peakDay.total)) peakDay = { date: day.date, total: day.total };
      for (const [model, tokens] of Object.entries(day.models)) {
        modelTotals.set(model, (modelTotals.get(model) ?? 0) + finite(tokens));
      }
    }
    const prompt7 = totals7.input + totals7.cacheRead + totals7.cacheWrite;
    const models = [...modelTotals.entries()]
      .map(([model, tokens]) => ({
        model,
        tokens: int(tokens),
        sharePct: totals7.total > 0 ? round1((tokens / totals7.total) * 100) : 0,
      }))
      .filter(entry => entry.tokens > 0)
      .sort((left, right) => right.tokens - left.tokens)
      .slice(0, 12);

    return {
      ok: true,
      fetchedAt: new Date().toISOString(),
      range: {
        start: dateKey(start),
        end: dateKey(end),
        today: todayKey,
        weeks,
      },
      days,
      days7,
      models,
      summary: {
        total7: int(totals7.total),
        output7: int(totals7.output),
        cacheRead7: int(totals7.cacheRead),
        cacheHitPct7: prompt7 > 0 ? round2((totals7.cacheRead / prompt7) * 100) : 0,
        activeDays7,
        peakDay,
        outputSharePct7: totals7.total > 0 ? round2((totals7.output / totals7.total) * 100) : 0,
        sessionsRead: targets.length,
        sessionsAvailable: candidates.length,
        limited: candidates.length > targets.length,
      },
    };
  }

  async function history(force = false) {
    if (!force && historyCache !== undefined && Date.now() - historyCache.at < historyCacheMs) return historyCache.value;
    if (historyInflight !== undefined) return historyInflight;
    historyInflight = (async () => {
      try {
        const value = await computeHistory();
        if (value.ok) historyCache = { at: Date.now(), value };
        return value;
      } catch (error) {
        return { ok: false, code: 'failed', message: error instanceof Error ? error.message : '历史数据生成失败' };
      } finally {
        historyInflight = undefined;
      }
    })();
    return historyInflight;
  }

  return { snapshot, list, history, titleLimit: TITLE_LIMIT };
}
