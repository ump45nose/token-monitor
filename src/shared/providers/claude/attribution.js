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
const components = ['input', 'output', 'cacheRead', 'cacheWrite', 'messages'];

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
  for (const key of components) bucket[key] = (bucket[key] || 0) + (usage[key] || 0);
  shares.set(client, bucket);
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
          if (line.includes('"usage"') || line.includes('"entrypoint"')) {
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

const files = new Map();
/** @param {string} file @param {Intl.DateTimeFormat} calendar */
function transcript(file, calendar) {
  try {
    const { size, mtimeMs } = fs.statSync(file);
    const zone = calendar.resolvedOptions().timeZone;
    const cached = files.get(file);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.zone === zone) return cached;
    const messages = new Set();
    const seen = new Map();
    /** @type {string | null} */
    let variant = null;
    readRecords(file, size, record => {
      if (variant === null) variant = classifyEntrypoint(record.entrypoint);
      const message = record.message;
      const usage = message?.usage;
      if (record.type !== 'assistant' || !usage || typeof usage !== 'object') return;
      const model = modelKey(message);
      if (!model || model === '<synthetic>') return;
      const id = message.id && 'm:' + message.id;
      const request = record.requestId && 'r:' + record.requestId;
      const item = seen.get(id) || seen.get(request) || { model, messages: 1 };
      if (id) seen.set(id, item);
      if (request) seen.set(request, item);
      const date = new Date(record.timestamp);
      if (Number.isFinite(date.getTime())) item.date = calendar.format(date);
      item.official ||= /^req_01[0-9A-Za-z]+$/.test(record.requestId);
      item.input = Math.max(item.input || 0, Number(usage.input_tokens) || 0);
      item.output = Math.max(item.output || 0, Number(usage.output_tokens) || 0);
      item.cacheRead = Math.max(item.cacheRead || 0, Number(usage.cache_read_input_tokens) || 0);
      item.cacheWrite = Math.max(item.cacheWrite || 0, Number(usage.cache_creation_input_tokens) || 0);
      messages.add(item);
    });
    const totals = new Map();
    for (const item of messages) {
      const key = JSON.stringify([item.date, item.model, item.official]);
      const bucket = totals.get(key) || { date: item.date, model: item.model, official: item.official };
      for (const field of components) bucket[field] = (bucket[field] || 0) + item[field];
      totals.set(key, bucket);
    }
    const result = { size, mtimeMs, zone, variant, totals: [...totals.values()] };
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
        if (!paths.has(id)) paths.set(id, new Map());
        paths.get(id).set(file, variant);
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

  /** @param {string} id */
  function session(id) {
    if (sessions.has(id)) return sessions.get(id);
    discover();
    let variant = desktop.classify(id);
    const rows = [];
    for (const [file, owner] of paths.get(id) || []) {
      const data = transcript(file, calendar);
      if (!data) continue;
      variant ||= data.variant || owner;
      rows.push(...data.totals);
    }
    const result = { variant, rows };
    sessions.set(id, result);
    return result;
  }

  /** @param {string} date @param {string} model */
  function day(date, model) {
    if (!indexed) {
      discover();
      for (const id of paths.keys()) {
        const { variant, rows } = session(id);
        for (const row of rows) {
          if (!row.date) continue;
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

/** @param {Row} row @param {Shares} shares */
function split(row, shares) {
  const clients = [...shares.keys()];
  if (clients.length === 1) return [{ ...row, client: clients[0] }];
  const nested = typeof row.tokens === 'object' ? row.tokens : null;
  const rows = clients.map(client => /** @type {Row} */ ({ ...row, client, ...(nested ? { tokens: { ...nested } } : {}) }));
  const buckets = [...shares.values()];
  const totals = buckets.map(b => b.input + b.output + b.cacheRead + b.cacheWrite);
  const fallback = totals.some(Boolean) ? totals : buckets.map(b => b.messages);
  const costs = buckets.map(b => b.input + 5 * b.output + 0.1 * b.cacheRead + 1.25 * b.cacheWrite);
  for (const [field, key] of Object.entries({
    input: 'input', output: 'output', cacheRead: 'cacheRead', cacheWrite: 'cacheWrite',
    messages: 'messages', messageCount: 'messages', reasoning: 'output', cost: 'cost', costUsd: 'cost'
  })) {
    const token = nested && field in nested;
    const total = (token ? nested : row)[field];
    if (!Number.isFinite(total)) continue;
    const weights = key === 'cost' ? costs : buckets.map(b => b[key]);
    distribute(total, weights.some(Boolean) ? weights : fallback, key !== 'cost')
      .forEach((value, i) => { (token ? rows[i].tokens : rows[i])[field] = value; });
  }
  if (row.totalTokens !== undefined) {
    const computed = rows.map(part => (part.input || 0) + (part.output || 0) + (part.cacheRead || 0) + (part.cacheWrite || 0));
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
    return split(row, selected).filter(r => requested.has(r.client));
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
  /** @param {Row} row */
  const route = (row) => {
    const id = sessionId(row);
    const model = modelKey(row);
    if (!policy.derived && !prefixTarget(model)) return [row];
    const { variant, rows } = policy.index.session(id);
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
      const shares = policy.index.day(day.date, model) || new Map();
      if (shares.size || prefix) {
        options.claudeHistoryEvidence?.add(day.date + ':' + model);
      }
      return policy.assign(row, shares, prefix || 'claude');
    });
  }
  return true;
}

module.exports = { applyClaudeAttribution, applyClaudeAttributionToGraph, createClaudeAttributionIndex };
