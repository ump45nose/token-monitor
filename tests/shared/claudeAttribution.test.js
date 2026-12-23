'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyClaudeDesktopSplit, applyClaudeAttributionToGraph, collectUsageOnce, localTodayKey, collectHistoryOnce } = require('../../src/shared/collector');
const { normalizeClientName, emptyPeriod } = require('../../src/shared/usage');
const { captureDailyHistoryArchive, graphFromDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
const { seedSplitClients } = require('../../src/shared/clientIdentitySplits');

const model = 'claude-opus-5-5';
const day = '2026-12-23';
const clients = 'claude,claude-desktop,claude-proxy,kiro';
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-attribution-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true }));
  const root = path.join(homeDir, '.claude/projects/test');
  fs.mkdirSync(root, { recursive: true });
  const write = (id, ...events) => fs.writeFileSync(path.join(root, id + '.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
  return { write, options: { homeDir, env: {}, timeZone: 'Asia/Taipei' } };
}
function event(id, input, extra = {}, usage = {}) {
  return { type: 'assistant', timestamp: '2026-12-22T17:00:00Z', ...extra,
    message: { id, model: 'claude-opus-5.5', usage: { input_tokens: input, ...usage } } };
}
const entry = (sessionId, name = model, input = 10) => ({ client: 'claude', sessionId, model: name, input, cost: 1 });
const graphRow = (client, modelId, input) => ({ client, modelId, tokens: { input }, cost: 1 });
const graph = (...rows) => ({ contributions: [{ date: day, clients: rows }] });

test('Claude Proxy is seeded independently after the Desktop migration', () => {
  assert.equal(normalizeClientName('Claude Proxy'), 'claude-proxy');
  assert.equal(normalizeClientName('claude-proxy'), 'claude-proxy');
  assert.deepEqual(seedSplitClients('claude', { applied: ['claude-desktop'] }).seeded, ['claude-proxy']);
});

test('Desktop wins over prefixes, exact tool aliases route and absent evidence stays Claude', t => {
  const { write, options } = fixture(t);
  write('desk', { entrypoint: 'claude-desktop' });
  write('third', { entrypoint: 'local-agent-3p' });
  write('empty', { type: 'assistant' });
  write('official', event('a', 1, { requestId: 'req_01valid' }));
  write('other', event('b', 2, { requestId: 'req_nonofficial' }));
  const json = { entries: [entry('desk', 'kiro/x'), entry('third'), entry('official'), entry('other'),
    entry('missing'), entry('empty'), ...['Kiro', 'aws-quick', 'openai', 'qwenwork', 'agy-cli', 'github-copilot'].map(p => entry('s', p + '/x'))] };
  applyClaudeDesktopSplit(json, clients + ',qwen,antigravity,copilot', options);
  assert.deepEqual(json.entries.map(r => r.client), ['claude-desktop', 'claude-proxy', 'claude', 'claude-proxy',
    'claude', 'claude', 'kiro', 'claude-proxy', 'claude-proxy', 'claude-proxy', 'antigravity', 'copilot']);
  const off = { entries: [entry('desk', 'kiro/x'), entry('a', 'kiro/x'), entry('third')] };
  applyClaudeDesktopSplit(off, 'claude,claude-desktop,claude-proxy', { ...options, claudeDesktopSplitEnabled: false });
  assert.deepEqual(off.entries.map(r => r.client), ['claude', 'claude-proxy', 'claude-proxy']);
});

test('streamed messages count once, integer totals and session metadata survive multi-client splits', t => {
  const { write, options } = fixture(t);
  write('s', event('a', 1, { requestId: 'req_01a' }), event('a', 2, { requestId: 'req_01a' }), event('b', 1, {}, { output_tokens: 3 }));
  const json = { entries: [{ ...entry('s'), output: 3, cost: 18 }, entry('s', 'kiro/x')], sessions: [{ client: 'claude', sessionId: 's', title: 'test' }] };
  applyClaudeDesktopSplit(json, clients, options);
  assert.deepEqual(json.entries.map(r => [r.client, r.input, r.output, r.cost]), [['claude', 7, 0, 2], ['claude-proxy', 3, 3, 16], ['kiro', 10, undefined, 1]]);
  assert.deepEqual(json.sessions.map(r => [r.client, r.title]), [['claude', 'test'], ['claude-proxy', 'test'], ['kiro', 'test']]);
});

test('Claude and Kiro watch ticks replace only the origin of routed rows', async t => {
  const { options } = fixture(t);
  let anchor;
  const now = day + 'T04:00:00Z';
  const scans = [];
  const tick = (targetClients, routed, native) => collectUsageOnce({
    ...options, now, clients, targetClients, deviceId: 'test', allTimeSince: '2025-01-01', limitsEnabled: false,
    todayOnlyAnchor: anchor && { ...anchor.windowsPeriods, dateKey: localTodayKey(new Date(now)), todayPartitions: anchor.todayPartitions },
    onAnchorComputed: value => { anchor = value; },
    collectWslUsage: async () => ({ bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] }),
    runTokscale: async input => {
      scans.push(input.clients);
      return { entries: [
        ...(input.clients.includes('claude') ? [entry('r', 'kiro/' + model, routed)] : []),
        ...(input.clients.includes('kiro') ? [{ ...entry('k', model, native), client: 'kiro' }] : [])
      ] };
    }
  });
  assert.equal((await tick('', 10, 100)).today.clients.kiro, 110);
  scans.length = 0;
  const fresh = await tick('claude', 20, 100);
  for (const period of ['today', 'month', 'allTime']) assert.equal(fresh[period].clients.kiro, 120);
  assert.deepEqual(scans, ['claude,claude-desktop,claude-proxy']);
  assert.equal((await tick('kiro', 20, 110)).today.clients.kiro, 130);
});

test('daily graph shares use local dates, cache and cost separately, including through history collection', async t => {
  const { write, options } = fixture(t);
  write('desk', event('a', 3, { entrypoint: 'claude-desktop' }, { cache_read_input_tokens: 97 }));
  write('proxy', event('b', 10, {}, { output_tokens: 1 }));
  const source = graph({ ...graphRow('claude', model, 13), tokens: { input: 13, output: 1, cacheRead: 97 }, messages: 2, cost: 27.7 },
    graphRow('claude', 'kiro/x', 7), graphRow('claude', 'unknown', 5));
  const result = structuredClone(source);
  applyClaudeAttributionToGraph(result, clients, options);
  const byClient = Object.fromEntries(result.contributions[0].clients.map(r => [r.client, r]));
  assert.deepEqual(byClient['claude-desktop'].tokens, { input: 3, output: 0, cacheRead: 97 });
  assert.deepEqual(byClient['claude-proxy'].tokens, { input: 10, output: 1, cacheRead: 0 });
  assert.ok(Math.abs(byClient['claude-desktop'].cost - 12.7) < 1e-9);
  assert.equal(byClient['claude-proxy'].messages, 1);
  assert.equal(byClient.kiro.modelId, 'kiro/x');
  assert.equal(byClient.claude.tokens.input, 5);
  const history = await collectHistoryOnce({ ...options, clients, todayKey: day, runGraph: async () => source });
  assert.equal(history.daily[0].perClient['claude-proxy'].tokens, 11);
});

test('repair a merged day once, retaining native tools, live history and deleted dates', () => {
  const native = graphRow('kiro', model, 70);
  const old = captureDailyHistoryArchive({}, graph(graphRow('claude', model, 30), graphRow('claude', 'kiro/x', 5), native));
  old.days[day].clientIdentityGeneration = 3;
  old.days['2026-12-01'] = { ...old.days[day], date: '2026-12-01' };
  old.liveDays = { [day]: structuredClone(old.days[day]) };
  const fresh = graph(graphRow('claude-desktop', model, 20), graphRow('claude-proxy', model, 10), graphRow('kiro', 'kiro/x', 5), native);
  let archive = old;
  for (let i = 0; i < 2; i++) {
    archive = captureDailyHistoryArchive(archive, fresh, { reconcileClaudeHistory: true });
    assert.equal(archive.days[day].clientIdentityGeneration, 4);
    assert.deepEqual(archive.days['2026-12-01'], old.days['2026-12-01']);
    for (const section of ['days', 'liveDays']) assert.equal(Object.values(archive[section][day].observations).some(r => r.client === 'claude'), false);
    const rows = graphFromDailyHistoryArchive([], archive).contributions.at(-1).clients;
    assert.deepEqual(rows.map(r => [r.client, r.modelId]), [['claude-desktop', model], ['claude-proxy', model], ['kiro', model], ['kiro', 'kiro/x']]);
  }
});

test('custom root edits invalidate cached shares and anthropic uses request evidence', t => {
  const { options } = fixture(t);
  const root = path.join(options.homeDir, 'custom');
  fs.mkdirSync(root);
  const file = path.join(root, 's.jsonl');
  const scan = requestId => {
    const line = event('a', 1, { requestId });
    line.message.model = 'anthropic/' + model;
    fs.writeFileSync(file, JSON.stringify(line));
    const raw = { entries: [{ client: 'claude', sessionId: 's', modelId: line.message.model, input: 2 }] };
    applyClaudeDesktopSplit(raw, clients, { ...options, customScanPaths: { claude: [root] } });
    return raw.entries[0].client;
  };
  assert.equal(scan('req_01abc'), 'claude');
  assert.equal(scan(''), 'claude-proxy');
});

test('partial model scans and missing transcript evidence never re-merge a healed day', () => {
  const known = captureDailyHistoryArchive({}, graph(graphRow('claude-desktop', model, 25), graphRow('claude-proxy', model, 5)));
  for (const [count, evidence] of [[15, undefined], [30, new Set()]]) {
    const next = captureDailyHistoryArchive(known, graph(graphRow('claude', model, count)),
      { reconcileClaudeHistory: true, claudeHistoryEvidence: evidence });
    assert.deepEqual(next.days[day], known.days[day]);
  }
});

test('both archives exclude pre-split Claude copies but keep genuine mixed sessions', () => {
  const { applyArchivedClientUsage } = require('../../src/shared/usage/clientUsageArchive');
  const { applySessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
  const { extractUsageFromTokscale } = require('../../src/shared/usage');
  for (const [client, name] of [['claude-proxy', model], ['kiro', 'kiro/' + model]]) {
    const old = extractUsageFromTokscale({ entries: [entry('s', name)] });
    const live = { allTime: extractUsageFromTokscale({ entries: [{ ...entry('s', name), client }] }) };
    const merged = { client: 'claude', sessionId: 's', clientIdentityGeneration: 3 };
    const retained = { ...merged, periods: { allTime: old.sessions['claude:s'] } };
    const snapshot = { ...merged, periods: { allTime: old } };
    const restored = applyArchivedClientUsage(live, { clients: { claude: snapshot } }, { activeClients: clients });
    assert.equal(restored.allTime.totalTokens, 10);
    const archive = { sessions: { 'claude:s': retained } };
    assert.equal(applySessionUsageArchive(live, archive).allTime.totalTokens, 10);
    retained.clientIdentityGeneration = 4;
    assert.equal(applySessionUsageArchive(live, archive).allTime.totalTokens, 20);
  }
});

test('healing unmarked Claude history leaves merged Pi totals intact on later scans', () => {
  const previous = captureDailyHistoryArchive({}, graph(graphRow('pi', 'shared', 30), graphRow('claude', model, 50)));
  delete previous.days[day].clientIdentityGeneration;
  const scan = graph(graphRow('pi', 'shared', 10), graphRow('omp', 'shared', 20), graphRow('claude-proxy', model, 50));
  const next = captureDailyHistoryArchive(previous, scan, { reconcileClaudeHistory: true });
  const again = captureDailyHistoryArchive(next, scan, { reconcileClaudeHistory: true });
  assert.equal(again.days[day].clientIdentityGeneration, 4);
  assert.deepEqual(Object.values(again.days[day].observations).map(r => r.tokens), [30, 50]);
});

test('pair identity survives streaming and mirrors, user turn sets the day and empty usage has no vote', t => {
  const { options, write } = fixture(t);
  const root = path.join(options.homeDir, '.claude/projects/other');
  fs.mkdirSync(root);
  const a = event('a', 2, { requestId: 'req_01a' });
  write('s', a, event('a', 3, { requestId: 'req_01b' }), event('b', 4, { requestId: 'req_01b' }),
    event('z', 9), { type: 'user', timestamp: '2026-12-22T15:59:54Z' },
    event('midnight', 10, { timestamp: '2026-12-22T16:00:01Z' }));
  fs.writeFileSync(path.join(root, 's.jsonl'), JSON.stringify(a));
  write('fork', a);
  write('empty', event('zero', 0));
  const json = { entries: [entry('s', model, 18), entry('empty')] };
  applyClaudeDesktopSplit(json, clients, { ...options, since: day });
  assert.deepEqual(json.entries.map(r => [r.client, r.input]), [['claude', 9], ['claude-proxy', 9], ['claude', 10]]);
  const daily = graph({ ...graphRow('claude', model, 18), messages: 4 });
  applyClaudeAttributionToGraph(daily, clients, options);
  assert.deepEqual(daily.contributions[0].clients.map(r => [r.client, r.tokens.input, r.messages]),
    [['claude', 9, 3], ['claude-proxy', 9, 1]]);
});

test('subagents count once under their parent in scans and history, and inherit Desktop', t => {
  const { write, options } = fixture(t);
  const routed = event('c', 30);
  routed.message.model = 'kiro/' + model;
  for (const id of ['parent', 'desk']) {
    fs.mkdirSync(path.join(options.homeDir, '.claude/projects/test', id, 'subagents'), { recursive: true });
    write(id, event(id, 10, { requestId: 'req_01a', ...(id === 'desk' ? { entrypoint: 'claude-desktop' } : {}) }));
    write(id + '/subagents/agent-' + id, event('b-' + id, 40), { ...routed, message: { ...routed.message, id: 'c-' + id } });
    const json = { entries: [entry(id, model, 50), entry(id, 'kiro/' + model, 30)] };
    applyClaudeDesktopSplit(json, clients, options);
    const expected = [['claude', 10], ['claude-proxy', 40], ['kiro', 30]];
    assert.deepEqual(json.entries.map(r => [r.client, r.input]), id === 'desk'
      ? [['claude-desktop', 50], ['claude-desktop', 30]] : expected);
    if (id === 'parent') {
      const daily = graph(graphRow('claude', model, 50), graphRow('claude', 'kiro/' + model, 30));
      applyClaudeAttributionToGraph(daily, clients, options);
      assert.deepEqual(daily.contributions[0].clients.map(r => [r.client, r.tokens.input]), expected);
    }
  }
});

test('lost transcripts leave a Claude remainder and cannot overwrite healed day evidence', t => {
  const { write, options } = fixture(t);
  write('proxy', event('p', 5));
  write('desk', event('d', 25, { entrypoint: 'claude-desktop' }));
  const scan = () => {
    const daily = graph(graphRow('claude', model, 30));
    const claudeHistoryEvidence = new Set();
    applyClaudeAttributionToGraph(daily, clients, { ...options, claudeHistoryEvidence });
    return { daily, opts: { claudeHistoryEvidence, reconcileClaudeHistory: true } };
  };
  const old = scan();
  assert.equal(old.opts.claudeHistoryEvidence.size, 1);
  const known = captureDailyHistoryArchive({}, old.daily, old.opts);
  fs.unlinkSync(path.join(options.homeDir, '.claude/projects/test/desk.jsonl'));
  const { daily, opts } = scan();
  assert.equal(opts.claudeHistoryEvidence.size, 0);
  assert.deepEqual(daily.contributions[0].clients.map(r => [r.client, r.tokens.input]), [['claude-proxy', 5], ['claude', 25]]);
  assert.deepEqual(captureDailyHistoryArchive(known, daily, opts).days[day], known.days[day]);
});

test('even small transcript loss or prefixed Desktop loss never overwrites healed history', t => {
  const { write, options } = fixture(t);
  write('proxy', event('p', 29));
  write('desk', event('d', 1, { entrypoint: 'claude-desktop' }));
  const routed = event('k', 5);
  routed.message.model = 'kiro/x';
  const deskRouted = event('dk', 25, { entrypoint: 'claude-desktop' });
  deskRouted.message.model = 'kiro/x';
  write('kproxy', routed);
  write('kdesk', deskRouted);
  const scan = () => {
    const daily = graph(graphRow('claude', model, 30), graphRow('claude', 'kiro/x', 30));
    const claudeHistoryEvidence = new Set();
    applyClaudeAttributionToGraph(daily, clients, { ...options, claudeHistoryEvidence });
    return { daily, opts: { claudeHistoryEvidence, reconcileClaudeHistory: true } };
  };
  const initial = scan();
  assert.equal(initial.opts.claudeHistoryEvidence.size, 2);
  const healed = captureDailyHistoryArchive({}, initial.daily, initial.opts);
  fs.unlinkSync(path.join(options.homeDir, '.claude/projects/test/desk.jsonl'));
  fs.unlinkSync(path.join(options.homeDir, '.claude/projects/test/kdesk.jsonl'));
  const partial = scan();
  assert.equal(partial.opts.claudeHistoryEvidence.size, 0);
  assert.deepEqual(captureDailyHistoryArchive(healed, partial.daily, partial.opts).days[day], healed.days[day]);
});

test('standalone subagent rows reported separately by scanner do not skew parent attribution', t => {
  const { write, options } = fixture(t);
  fs.mkdirSync(path.join(options.homeDir, '.claude/projects/test/parent/subagents'), { recursive: true });
  write('parent', event('p', 10, { requestId: 'req_01a' }));
  const routed = event('c', 30);
  routed.message.model = 'kiro/' + model;
  write('parent/subagents/agent-child', event('b', 40), routed);
  const json = {
    entries: [
      entry('parent', model, 10),
      entry('agent-child', model, 40),
      entry('agent-child', 'kiro/' + model, 30)
    ]
  };
  applyClaudeDesktopSplit(json, clients, options);
  assert.deepEqual(json.entries.map(r => [r.sessionId, r.client, r.input]), [
    ['parent', 'claude', 10],
    ['agent-child', 'claude-proxy', 40],
    ['agent-child', 'kiro', 30]
  ]);
});

test('model rates distinguish cache lifetimes, and split counters conserve scanner totals', t => {
  const { write, options } = fixture(t);
  write('s', event('a', 0, { requestId: 'req_01a' }, { cache_read_input_tokens: 100, cache_creation_input_tokens: 4 }),
    event('b', 1, {}, { output_tokens: 1, cache_creation_input_tokens: 5,
      cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 4 } }));
  const performance = { timedTokens: 111, timedDurationMs: 101, timedOutputTokens: 1, timedReasoningTokens: 1, sampleCount: 2 };
  const json = { entries: [{ ...entry('s', model, 1), output: 1, cacheRead: 100, cacheWrite: 9,
    cost: 25.25, unpricedTokens: 99, performance }] };
  applyClaudeDesktopSplit(json, clients, { ...options, modelPricing: new Map([[model, rates]]) });
  assert.deepEqual(json.entries.map(r => r.cost), [10, 15.25]);
  assert.equal(json.entries.reduce((n, r) => n + r.unpricedTokens, 0), 99);
  for (const [key, value] of Object.entries(performance)) {
    assert.equal(json.entries.reduce((n, r) => n + r.performance[key], 0), value);
  }
  assert.equal(json.entries[1].performance.timedOutputTokens, 1);
});

const rates = { pricing: { inputCostPerToken: 1, outputCostPerToken: 5, cacheReadInputTokenCost: 0.05,
  cacheCreationInputTokenCost: 1.25 }, allRates: { cache_creation_input_token_cost_above_1hr: 2 } };

test('collector ignores malformed date bounds and prices only split models once per revision', async t => {
  const { write, options } = fixture(t);
  write('s', event('a', 0, { requestId: 'req_01a' }, { cache_read_input_tokens: 100 }), event('b', 5));
  const calls = [];
  const lookupModelPricing = async id => { calls.push(id); return rates; };
  const scan = (allTimeSince, pricingRevision) => collectUsageOnce({
    ...options, clients, deviceId: 'test', now: day + 'T04:00:00Z', limitsEnabled: false, allTimeSince,
    pricingRevision, lookupModelPricing,
    runTokscale: async () => ({ entries: [{ ...entry('s', model, 5), cacheRead: 100, cost: 10 }, entry('r', 'kiro/x')] })
  });
  for (const bound of ['invalid', 99999999, '']) {
    const summary = await scan(bound, 'price-v1');
    assert.equal(summary.allTime.clients['claude-proxy'], 5);
    assert.equal(summary.allTime.clientCosts['claude-proxy'], 5);
  }
  const history = await collectHistoryOnce({ ...options, clients, todayKey: day, pricingRevision: 'price-v1', lookupModelPricing,
    runGraph: async () => graph({ ...graphRow('claude', model, 5), tokens: { input: 5, cacheRead: 100 }, cost: 10 }) });
  assert.equal(history.daily[0].perClient['claude-proxy'].cost, 5);
  assert.deepEqual(calls, [model]);
  await scan('2026-12-01', 'price-v2');
  assert.deepEqual(calls, [model, model]);
});

test('changing Kiro tracking nets only routed models out of both archives in either direction', async t => {
  const { applyArchivedClientUsage, captureArchivedClientUsage } = require('../../src/shared/usage/clientUsageArchive');
  const { applySessionUsageArchive, captureSessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
  const { options } = fixture(t);
  const now = new Date(day + 'T04:00:00Z');
  let anchor;
  const tick = async (targetClients, routed, native, tracked = clients) => {
    const result = await collectUsageOnce({
      ...options, now, clients: tracked, targetClients, deviceId: 'test', allTimeSince: '2025-01-01', limitsEnabled: false,
      todayOnlyAnchor: targetClients && { ...anchor.windowsPeriods, dateKey: localTodayKey(now), todayPartitions: anchor.todayPartitions },
      onAnchorComputed: value => { anchor = value; },
      runTokscale: async input => ({ entries: [
        ...(input.clients.includes('claude') ? [entry('S', 'kiro/' + model, routed)] : []),
        ...(input.clients.includes('kiro') ? [{ ...entry('S', model, native), client: 'kiro' }] : [])
      ] })
    });
    assert.equal(result.today.totalTokens, routed + native);
    return result;
  };
  await tick('', 10, 100);
  await tick('claude', 20, 100);
  await tick('kiro', 20, 130);
  await tick('claude-proxy', 35, 130);
  const full = await tick('', 35, 130);
  const untracked = await tick('', 35, 0, clients.replace(',kiro', ''));
  const retracked = await tick('', 35, 130);
  for (const [from, to, client] of [[full, untracked, 'kiro'], [untracked, retracked, 'claude-proxy']]) {
    const sessionArchive = captureSessionUsageArchive({}, from, now);
    const clientArchive = captureArchivedClientUsage({}, from, client, now);
    const restored = applyArchivedClientUsage(to, clientArchive, { now });
    for (const result of [restored, applySessionUsageArchive(to, sessionArchive, { now }),
      applySessionUsageArchive(restored, sessionArchive, { now })]) {
      for (const period of ['today', 'month', 'allTime']) {
        assert.equal(result[period].totalTokens, 165);
        assert.equal(result[period].costUsd, 2);
        assert.deepEqual(result[period].models, { [model]: 130, ['kiro/' + model]: 35 });
      }
    }
  }
});

test('archive replay matches the routed session and model even when Claude is the fallback', () => {
  const { extractUsageFromTokscale } = require('../../src/shared/usage');
  const { applyArchivedClientUsage, captureArchivedClientUsage } = require('../../src/shared/usage/clientUsageArchive');
  const { applySessionUsageArchive, captureSessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
  const routed = 'kiro/' + model;
  const report = (...entries) => ({ allTime: extractUsageFromTokscale({ entries }) });
  const old = report(...[entry('S', routed, 35), entry('native', model, 130), entry('other', routed, 7)]
    .map(row => ({ ...row, client: 'kiro' })));
  const sessionArchive = captureSessionUsageArchive({}, old);
  const clientArchive = captureArchivedClientUsage({}, old, 'kiro');
  for (const client of ['claude', 'claude-proxy']) {
    const live = report({ ...entry('S', routed, 40), client });
    for (const result of [applyArchivedClientUsage(live, clientArchive), applySessionUsageArchive(live, sessionArchive)]) {
      assert.equal(result.allTime.totalTokens, 177);
      assert.equal(result.allTime.sessions['kiro:S'], undefined);
      assert.equal(result.allTime.sessions['kiro:other'].totalTokens, 7);
      assert.equal(result.allTime.sessions['kiro:native'].totalTokens, 130);
    }
  }
});
