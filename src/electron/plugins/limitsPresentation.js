'use strict';

const { isPluginLimitModuleId } = require('../../shared/limits/providers');

const STATUS_RANK = Object.freeze({
  ok: 5,
  rateLimited: 4,
  sourceRateLimited: 3,
  unauthorized: 2,
  unavailable: 1,
  error: 1,
  notConfigured: 0,
  disabled: 0
});

function statusRank(status) {
  return Object.prototype.hasOwnProperty.call(STATUS_RANK, status) ? STATUS_RANK[status] : 0;
}

function updatedAtMs(row) {
  const parsed = Date.parse(row?.updatedAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function preferPluginLimitRow(localRow, remoteRow) {
  if (!localRow) return remoteRow;
  if (!remoteRow) return localRow;
  const rankDiff = statusRank(remoteRow.status) - statusRank(localRow.status);
  if (rankDiff !== 0) return rankDiff > 0 ? remoteRow : localRow;
  // Prefer remote only when it is strictly newer so local desktop-only
  // presentation metadata (such as notes/infoRows) survives on ties.
  return updatedAtMs(remoteRow) > updatedAtMs(localRow) ? remoteRow : localRow;
}

function mergePluginLimitsForSync(summary, snapshot) {
  if (!summary || typeof summary !== 'object') return summary;
  const pluginProviders = (snapshot?.providers || [])
    .filter(row => isPluginLimitModuleId(row?.provider));
  if (!pluginProviders.length) return summary;
  const baseLimits = summary.limits && typeof summary.limits === 'object' ? summary.limits : {};
  const nonPlugin = (baseLimits.providers || []).filter(row => !isPluginLimitModuleId(row?.provider));
  return {
    ...summary,
    limits: {
      ...baseLimits,
      updatedAt: baseLimits.updatedAt || new Date().toISOString(),
      providers: [...nonPlugin, ...pluginProviders]
    }
  };
}

function projectPluginLimits(stats, snapshot) {
  if (!stats) return stats;
  const modules = snapshot?.modules || [];
  const byId = new Map(modules.map(module => [module.id, module]));
  const existingProviders = stats.limits?.providers || [];
  const nonPlugin = existingProviders.filter(row => !String(row?.provider || '').startsWith('plugin:'));
  const remoteById = new Map();
  for (const row of existingProviders) {
    if (byId.has(row?.provider)) {
      remoteById.set(row.provider, preferPluginLimitRow(remoteById.get(row.provider), row));
    }
  }
  const localById = new Map();
  for (const row of snapshot?.providers || []) {
    if (byId.has(row?.provider)) localById.set(row.provider, row);
  }
  const orderedIds = [...new Set([...localById.keys(), ...remoteById.keys()])];
  const providers = orderedIds.map(id => {
    const module = byId.get(id);
    const chosen = preferPluginLimitRow(localById.get(id), remoteById.get(id));
    return {
      ...chosen,
      pluginQuota: { label: module.label, presentation: module.presentation, identityIcon: module.identityIcon }
    };
  });
  return {
    ...stats,
    limits: { ...stats.limits, providers: [...nonPlugin, ...providers] },
    pluginLimitModules: modules
  };
}

module.exports = { mergePluginLimitsForSync, projectPluginLimits };
