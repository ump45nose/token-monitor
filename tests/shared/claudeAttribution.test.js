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
