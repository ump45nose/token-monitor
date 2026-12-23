// @ts-check
'use strict';

const { normalizeTokscaleModelNameForClient } = require('../../history');

// Match scanner spelling for lookups only. Public rows retain the full model.
/** @param {string} value */
function normalizeClaudeModel(value) {
  return normalizeTokscaleModelNameForClient(value, 'claude').toLowerCase().replace(/(\d)\.(?=\d)/g, '$1-');
}

const tools = new Set(('kiro antigravity copilot codex zed zcode qoder qodercn workbuddy codebuddy cursor grok gemini kimi qwen '
  + 'amp droid cline opencode pi omp kilo mimo muse dsh mistral devin lmstudio unsloth proma reasonix jcode junie magpie').split(' '));
const aliases = new Map([['agy', 'antigravity'], ['agy-cli', 'antigravity'], ['github-copilot', 'copilot'],
  ['qoder-cn', 'qodercn'], ['workbuddy-ai', 'workbuddy']]);
const PROXY = 'claude-proxy';

/** @param {string} model */
function prefixTarget(model) {
  const prefix = /^([^/]+)\/.+/.exec(model.toLowerCase())?.[1];
  if (!prefix || prefix === 'anthropic') return null;
  const id = aliases.get(prefix) || prefix;
  return tools.has(id) ? id : PROXY;
}

/** @param {string} client @param {Record<string, number>} models */
function hasClaudeRoute(client, models) {
  return Object.keys(models || {}).some(model => prefixTarget(model) === client);
}

module.exports = { tools, PROXY, prefixTarget, hasClaudeRoute, normalizeClaudeModel };
