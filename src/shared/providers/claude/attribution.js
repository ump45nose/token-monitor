// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { normalizeClientsCsv } = require('../../clientTracking');
const { claudeSessionRoots } = require('./paths');
const { claudeDesktopUserDataRoots } = require('./desktopPaths');
const { boundedWalk, classifyEntrypoint, createClaudeDesktopSessionIndex, DESKTOP, DESKTOP_3P } = require('./desktopSessions');

const { tools, PROXY, prefixTarget, normalizeClaudeModel } = require('./modelRoutes');
const DESKTOP_CLIENT = 'claude-desktop';
const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite'];
const components = [...tokenFields, 'cacheWrite5m', 'cacheWrite1h', 'messages'];

/** @param {Row} usage */
function tokenTotal(usage) {
  return tokenFields.reduce((total, key) => total + (usage[key] || 0), 0);
}

/** @typedef {Record<string, any>} Row */
/** @typedef {Map<string, Record<string, number>>} Shares */
/** @param {Row} row */
function modelKey(row) {
  return normalizeClaudeModel(row.modelId || row.model || row.model_id);
}

/** @param {string} model @param {string | null} variant @param {boolean} official */
function source(model, variant, official) {
  if (variant === DESKTOP) return DESKTOP_CLIENT;
  return prefixTarget(model) || (variant === DESKTOP_3P || !official ? PROXY : 'claude');
}

/** @param {Shares} shares @param {string} client @param {Row} usage */
function add(shares, client, usage) {
  const bucket = shares.get(client) || {};
  accumulate(bucket, usage);
  shares.set(client, bucket);
}

/** @param {Row} bucket @param {Row} usage */
function accumulate(bucket, usage) {
  for (const key of components) bucket[key] = (bucket[key] || 0) + (usage[key] || 0);
}

// Bound individual records and file reads. A single tool result can be much
// larger than a normal assistant message. Never retain prompts or responses.
/** @param {string} file @param {number} size @param {(record: Row) => void} visit */
function readRecords(file, size, visit) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let parts = [];
    let length = 0;
    const maxLine = 8 * 1024 * 1024;
    for (let pos = 0; pos < size;) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (!count) break;
      pos += count;
      const data = chunk.subarray(0, count);
      for (let start = 0; start < count;) {
        const end = data.indexOf(10, start);
        const part = data.subarray(start, end < 0 ? count : end);
        length += part.length;
        if (end < 0 && pos < size) {
          if (length <= maxLine) parts.push(Buffer.from(part));
          break;
        }
        if (length <= maxLine) {
          const line = parts.length ? Buffer.concat([...parts, part]) : part;
          if (line.includes('"usage"') || line.includes('"entrypoint"') || line.includes('"user"')) {
            let record;
            try { record = JSON.parse(line.toString()); } catch { /* malformed or incomplete */ }
            if (record) visit(record);
          }
        }
        parts = [];
        length = 0;
        if (end < 0) break;
        start = end + 1;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

// A stream and its mirror can each contain only a partial observation.
// Never mutate an observation cached by another file or collection.
/**
 * @param {Map<string | symbol, Row>} messages
 * @param {string | symbol} key
 * @param {Row} item
 */
function mergeMessage(messages, key, item) {
  const previous = messages.get(key);
  if (!previous) return messages.set(key, item);
  const merged = { ...previous };
  for (const field of tokenFields) merged[field] = Math.max(previous[field], item[field]);
  merged.cacheWrite1h = Math.max(previous.cacheWrite1h, item.cacheWrite1h);
  merged.cacheWrite5m = merged.cacheWrite - merged.cacheWrite1h;
  return messages.set(key, merged);
}

const files = new Map();
/** @param {string} file @param {Intl.DateTimeFormat} calendar */
function transcript(file, calendar) {
  try {
    const { size, mtimeMs } = fs.statSync(file);
    const zone = calendar.resolvedOptions().timeZone;
    const cached = files.get(file);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.zone === zone) return cached;
    const messages = new Map();
    /** @type {string | null} */
    let variant = null;
    /** @type {string | undefined} */
    let turnStart;
    readRecords(file, size, record => {
      if (variant === null) variant = classifyEntrypoint(record.entrypoint);
      // Tokscale dates the first reply at the preceding user/tool turn,
      // which may fall on the previous calendar day.
      if (record.type === 'user') {
        turnStart = record.timestamp;
        return;
      }
      if (record.type !== 'assistant') return;
      const message = record.message;
      const usage = message?.usage;
      const date = new Date(turnStart || record.timestamp);
      turnStart = undefined;
      if (!usage || typeof usage !== 'object') return;
      const model = modelKey(message);
      if (!model || model === '<synthetic>') return;
      const key = message.id || record.requestId
        ? JSON.stringify([message.id || null, record.requestId || null]) : Symbol();
      const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
      const cacheWrite1h = Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0;
      const item = {
        model, messages: 1, date: Number.isFinite(date.getTime()) ? calendar.format(date) : undefined,
        official: /^req_01[0-9A-Za-z]+$/.test(record.requestId),
        input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0,
        cacheRead: Number(usage.cache_read_input_tokens) || 0, cacheWrite,
        cacheWrite5m: Number(usage.cache_creation?.ephemeral_5m_input_tokens ?? (cacheWrite - cacheWrite1h)),
        cacheWrite1h
      };
      if (tokenTotal(item)) mergeMessage(messages, key, item);
    });
    const result = { size, mtimeMs, zone, variant, messages };
    if (files.size >= 50000) files.clear();
    files.set(file, result);
    return result;
  } catch {
    return null;
  }
}

/** @param {Row} options */
function createClaudeAttributionIndex(options) {
  const homeDir = options.homeDir || os.homedir();
  const roots = claudeSessionRoots({ homeDir, env: options.env });
  const extra = /** @type {Record<string, string[]>} */ (normalizeCustomScanPaths(options.customScanPaths, options)).claude || [];
  const projectRoots = [roots.projects, roots.transcripts, ...extra];
  const desktop = options.claudeDesktopSessionIndex || createClaudeDesktopSessionIndex({ ...options, homeDir, projectRoots });
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone });
  const paths = new Map();
  const sessions = new Map();
  const parents = new Map();
  const dailyIds = new Set();
  const daily = new Map();
  let discovered = false;
  let indexed = false;

  function discover() {
    if (discovered) return;
    discovered = true;
    const budget = { left: 50000 };
    /** @param {string} root @param {string | null} variant */
    function scan(root, variant) {
      boundedWalk(fs, root, (/** @type {fs.Dirent} */ entry, /** @type {string} */ file) => {
        if (entry.isDirectory()) return !['node_modules', '.git'].includes(entry.name);
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) return false;
        if (variant && !/[\\/]\.claude[\\/](projects|transcripts)[\\/]/.test(file)) return false;
        const id = path.basename(file, '.jsonl');
        const dir = path.dirname(file);
        const parent = path.basename(dir) === 'subagents' ? path.basename(path.dirname(dir)) : id;
        if (parent !== id) parents.set(id, parent);
        dailyIds.add(parent);
        for (const key of new Set([id, parent])) {
          if (!paths.has(key)) paths.set(key, new Map());
          paths.get(key).set(file, variant);
        }
        return false;
      }, budget);
    }
    for (const root of projectRoots) scan(root, null);
    for (const root of claudeDesktopUserDataRoots({ ...options, homeDir })) {
      for (const dir of ['local-agent-mode-sessions', 'claude-code-sessions']) {
        scan(path.join(root.dir, dir), root.variant === '3p' ? DESKTOP_3P : DESKTOP);
      }
    }
  }

  /** @param {string} id @param {Set<string>} [excluded] */
  function readSession(id, excluded) {
    const parent = parents.get(id);
    let variant = desktop.classify(id) || (parent && desktop.classify(parent));
    const group = paths.get(id);
    const messages = new Map();
    const files = [];
    for (const [file, owner] of group || []) {
      const fileId = path.basename(file, '.jsonl');
      if (fileId !== id && excluded?.has(fileId)) continue;
      files.push([file, owner]);
    }
    for (const [file, owner] of files) {
      const data = transcript(file, calendar);
      if (!data) continue;
      variant ||= data.variant || owner;
      if (files.length === 1) return { variant, messages: data.messages };
      for (const [key, item] of data.messages) mergeMessage(messages, key, item);
    }
    return { variant, messages };
  }

  /** @param {string} id @param {Set<string>} [excluded] */
  function session(id, excluded) {
    discover();
    const group = paths.get(id);
    const hasExcludedChild = Boolean(excluded?.size && group && group.size > 1
      && [...group.keys()].some(file => {
        const fileId = path.basename(file, '.jsonl');
        return fileId !== id && excluded.has(fileId);
      }));
    if (!hasExcludedChild && sessions.has(id)) return sessions.get(id);
    const { variant, messages } = readSession(id, hasExcludedChild ? excluded : undefined);
    const totals = new Map();
    for (const item of messages.values()) {
      const key = JSON.stringify([item.date, item.model, item.official]);
      const bucket = totals.get(key) || { date: item.date, model: item.model, official: item.official };
      accumulate(bucket, item);
      totals.set(key, bucket);
    }
    const result = { variant, rows: [...totals.values()] };
    if (!hasExcludedChild) sessions.set(id, result);
    return result;
  }

  /** @param {string} date @param {string} model */
  function day(date, model) {
    if (!indexed) {
      discover();
      // Forked transcripts can also replay a turn under a different filename.
      const seen = new Set();
      for (const id of dailyIds) {
        const { variant, messages } = readSession(id);
        for (const [identity, row] of messages) {
          if (!row.date || seen.has(identity)) continue;
          seen.add(identity);
          const key = row.date + ':' + row.model;
          const shares = daily.get(key) || new Map();
          add(shares, source(row.model, variant, row.official), row);
          daily.set(key, shares);
        }
      }
      indexed = true;
    }
    return daily.get(date + ':' + model);
  }
  return { session, day };
}

/** @param {number} total @param {number[]} weights @param {boolean} integer */
function distribute(total, weights, integer) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map(w => total * w / sum);
  if (!integer) {
    const last = weights.findLastIndex(w => w > 0);
    exact[last] = total - exact.slice(0, last).reduce((a, b) => a + b, 0);
    return exact;
  }
  const parts = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, remainder: x - parts[i] })).sort((a, b) => b.remainder - a.remainder);
  const left = total - parts.reduce((a, b) => a + b, 0);
  for (let i = 0; i < left; i++) parts[order[i].i]++;
  return parts;
}

/** @param {Row} bucket @param {Row} [quote] */
function weightedCost(bucket, quote) {
  const rates = quote?.pricing || quote;
  const input = rates?.inputCostPerToken ?? 1;
  const write = rates?.cacheCreationInputTokenCost ?? 1.25 * input;
  return bucket.input * input + bucket.output * (rates?.outputCostPerToken ?? 5 * input)
    + bucket.cacheRead * (rates?.cacheReadInputTokenCost ?? 0.1 * input)
    + bucket.cacheWrite5m * write
    + bucket.cacheWrite1h * (quote?.allRates?.cache_creation_input_token_cost_above_1hr ?? 2 * input);
}

/** @param {Row} row @param {Shares} shares @param {Row} options */
function split(row, shares, options) {
  const clients = [...shares.keys()];
  if (clients.length === 1) return [{ ...row, client: clients[0] }];
  const nested = typeof row.tokens === 'object' ? row.tokens : null;
  const rows = clients.map(client => /** @type {Row} */ ({ ...row, client, ...(nested ? { tokens: { ...nested } } : {}) }));
  const buckets = [...shares.values()];
  const fallback = buckets.map(tokenTotal);
  /** @param {string} key */
  function weightsFor(key) {
    if (key === 'total') return fallback;
    const weights = buckets.map(b => b[key]);
    return weights.some(Boolean) ? weights : fallback;
  }
  for (const [field, key] of Object.entries({
    input: 'input', output: 'output', cacheRead: 'cacheRead', cacheWrite: 'cacheWrite',
    messages: 'messages', messageCount: 'messages', reasoning: 'output', unpricedTokens: 'total'
  })) {
    const token = nested && field in nested;
    const total = (token ? nested : row)[field];
    if (!Number.isFinite(total)) continue;
    distribute(total, weightsFor(key), true)
      .forEach((value, i) => { (token ? rows[i].tokens : rows[i])[field] = value; });
  }
  if (row.performance) {
    for (const part of rows) part.performance = { ...row.performance };
    for (const [key, total] of Object.entries(row.performance)) {
      // Coverage and rates are ratios, not additive counters.
      if (!Number.isFinite(total) || !/^(timed|total|sample)/i.test(key)) continue;
      const weight = /output|reasoning/i.test(key) ? 'output' : /sample/i.test(key) ? 'messages' : 'total';
      distribute(total, weightsFor(weight), Number.isInteger(total))
        .forEach((value, i) => { rows[i].performance[key] = value; });
    }
  }
  /** @param {Row} [quote] */
  function assignCost(quote) {
    const costs = buckets.map(b => weightedCost(b, quote));
    for (const field of ['cost', 'costUsd']) {
      if (!Number.isFinite(row[field])) continue;
      distribute(row[field], costs.some(Boolean) ? costs : fallback, false)
        .forEach((value, i) => { rows[i][field] = value; });
    }
  }
  if (row.cost || row.costUsd) {
    const model = modelKey(row);
    const pricing = options.modelPricing;
    if (options.deferClaudePricing) options.deferClaudePricing(model, assignCost);
    else assignCost(typeof pricing === 'function' ? pricing(model) : pricing?.get?.(model) ?? pricing?.[model]);
  }
  if (row.totalTokens !== undefined) {
    const computed = rows.map(part => tokenTotal(part.tokens || part));
    const values = computed.reduce((a, b) => a + b, 0) === row.totalTokens
      ? computed : distribute(row.totalTokens, fallback, true);
    rows.forEach((part, i) => { part.totalTokens = values[i]; });
  }
  return rows;
}

/** @param {string} clientsCsv @param {Row} options */
function attribution(clientsCsv, options) {
  const requested = new Set(normalizeClientsCsv(clientsCsv).split(','));
  const derived = requested.has(DESKTOP_CLIENT) || requested.has(PROXY);
  if (!derived && !(requested.has('claude') && [...requested].some(id => tools.has(id)))) return null;
  const index = options.claudeAttributionIndex || createClaudeAttributionIndex(options);
  /** @param {string} id */
  function target(id) {
    if (id === DESKTOP_CLIENT) return options.claudeDesktopSplitEnabled !== false && requested.has(id) ? id : 'claude';
    if (id === 'claude') return id;
    if (requested.has(id)) return id;
    return requested.has(PROXY) ? PROXY : 'claude';
  }
  /** @param {Row} row @param {Shares} shares @param {string} fallback */
  function assign(row, shares, fallback) {
    const selected = new Map();
    for (const [id, counts] of shares) add(selected, target(id), counts);
    if (!selected.size) selected.set(target(fallback), {});
    return split(row, selected, options).filter(r => requested.has(r.client));
  }
  return { index, assign, derived, requested };
}

/** @param {Row} row */
const sessionId = row => String(row.sessionId ?? row.session_id ?? '').trim();

/** @param {Row} json @param {string} clientsCsv @param {Row} options */
function applyClaudeAttribution(json, clientsCsv, options = {}) {
  const result = { moved: 0, dropped: 0 };
  const policy = attribution(clientsCsv, options);
  if (!policy || !json) return result;
  const targets = new Map();
  const partition = ['claude', PROXY, DESKTOP_CLIENT].find(c => policy.requested.has(c));
  const presentIds = new Set(
    (Array.isArray(json.entries) ? json.entries : [])
      .filter((/** @type {Row} */ row) => row?.client === 'claude')
      .map(sessionId)
      .filter(Boolean)
  );
  /** @param {Row} row */
  const route = (row) => {
    const id = sessionId(row);
    const model = modelKey(row);
    if (!policy.derived && !prefixTarget(model)) return [row];
    const { variant, rows } = policy.index.session(id, presentIds);
    const shares = new Map();
    for (const item of rows) {
      if (item.model !== model || (item.date && (item.date < options.since || item.date > options.until))) continue;
      add(shares, source(model, variant, item.official), item);
    }
    return policy.assign(row, shares, source(model, variant, true));
  };
  if (Array.isArray(json.entries)) json.entries = json.entries.flatMap((/** @type {Row} */ row) => {
    if (row?.client !== 'claude') return [row];
    const id = sessionId(row);
    const parts = route(row.modelId && !row.model ? { ...row, model: row.modelId } : row);
    if (!targets.has(id)) targets.set(id, new Set());
    for (const part of parts) {
      targets.get(id).add(part.client);
      if (part.client !== 'claude') result.moved++;
      if (tools.has(part.client)) options.sourcePartitions?.set(part, partition);
    }
    if (!parts.length) result.dropped++;
    return parts;
  });
  if (Array.isArray(json.sessions)) json.sessions = json.sessions.flatMap((/** @type {Row} */ row) => {
    if (row?.client !== 'claude') return [row];
    const ids = targets.get(sessionId(row));
    return ids ? [...ids].map(client => ({ ...row, client })) : route(row);
  });
  return result;
}

/** @param {Row} graph @param {string} clientsCsv @param {Row} options */
function applyClaudeAttributionToGraph(graph, clientsCsv, options = {}) {
  const policy = attribution(clientsCsv, options);
  if (!policy) return false;
  for (const day of graph?.contributions || []) {
    if (!Array.isArray(day?.clients)) continue;
    day.clients = day.clients.flatMap((/** @type {Row} */ row) => {
      if (row?.client !== 'claude') return [row];
      const model = modelKey(row);
      const prefix = prefixTarget(model);
      if (!policy.derived && !prefix) return [row];
      let shares = policy.index.day(day.date, model) || new Map();
      /** @type {Row} */
      const local = {};
      for (const bucket of shares.values()) accumulate(local, bucket);
      const localTotal = tokenTotal(local);
      const tokens = row.tokens || row;
      const rowTotal = tokenTotal(tokens);
      if (rowTotal > 0 && localTotal >= rowTotal) {
        options.claudeHistoryEvidence?.add(day.date + ':' + model);
      } else if (localTotal && rowTotal) {
        // A cached scanner row can outlive part of its source. Leave unknown
        // components with the default bucket and never confirm partial evidence.
        const fallback = prefix || 'claude';
        const remainder = Object.fromEntries(tokenFields.map(key => [key, Math.max(0, (tokens[key] || 0) - local[key])]));
        remainder.messages = Math.max(0, (row.messages || 0) - local.messages);
        remainder.cacheWrite5m = remainder.cacheWrite;
        shares = new Map(shares);
        shares.set(fallback, { ...shares.get(fallback) });
        add(shares, fallback, remainder);
      }
      return policy.assign(row, shares, prefix || 'claude');
    });
  }
  return true;
}

module.exports = { applyClaudeAttribution, applyClaudeAttributionToGraph, createClaudeAttributionIndex };
