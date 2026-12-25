// Structured `explain` report builder and clean human-readable formatter for Modulator.
// Shows active, overridden, disabled, and rejected rules with exact origins
// (pack ID, layer, version, digest, file path, and reason).
// Pure Node >=22.19 ESM, zero external dependencies.

import { PACK_PRECEDENCE, normalizeModelId } from '../contracts/index.mjs';

const STATUS_ORDER = ['active', 'overridden', 'disabled', 'rejected'];

function layerRank(layer) {
  const idx = PACK_PRECEDENCE.indexOf(layer);
  return idx === -1 ? PACK_PRECEDENCE.length : idx;
}

function compareEntries(a, b) {
  const lDiff = layerRank(a.pack_layer) - layerRank(b.pack_layer);
  if (lDiff !== 0) return lDiff;
  const idDiff = String(a.rule_id).localeCompare(String(b.rule_id));
  if (idDiff !== 0) return idDiff;
  return String(a.pack_id).localeCompare(String(b.pack_id));
}

function shortDigest(digest) {
  if (typeof digest !== 'string') return 'unknown';
  if (digest.startsWith('sha256:') && digest.length > 19) {
    return `${digest.slice(0, 19)}...`;
  }
  return digest;
}

/**
 * Build a structured explain report from a `resolvePacks()` result (or raw entries array).
 *
 * @param {object | Array<object>} resolution
 * @returns {{
 *   ok: boolean,
 *   model: { raw: string, normalized: string } | null,
 *   summary: { total: number, active: number, overridden: number, disabled: number, rejected: number },
 *   packs: Array<object>,
 *   entries: Array<object>,
 *   grouped: { active: Array<object>, overridden: Array<object>, disabled: Array<object>, rejected: Array<object> },
 *   warnings: Array<object>,
 *   errors: string[],
 * }}
 */
export function buildExplainReport(resolution) {
  const rawEntries = Array.isArray(resolution) ? resolution : (resolution?.explain ?? []);
  const entries = rawEntries.map((entry) => structuredClone(entry)).sort(compareEntries);

  const grouped = {
    active: [],
    overridden: [],
    disabled: [],
    rejected: [],
  };

  for (const entry of entries) {
    if (Object.hasOwn(grouped, entry.status)) {
      grouped[entry.status].push(entry);
    } else {
      grouped.rejected.push(entry);
    }
  }

  const rawModel = !Array.isArray(resolution) && typeof resolution?.model === 'string' && resolution.model.trim()
    ? resolution.model.trim()
    : null;

  return {
    ok: Array.isArray(resolution) ? grouped.rejected.length === 0 : Boolean(resolution?.ok),
    model: rawModel ? { raw: rawModel, normalized: normalizeModelId(rawModel) } : null,
    summary: {
      total: entries.length,
      active: grouped.active.length,
      overridden: grouped.overridden.length,
      disabled: grouped.disabled.length,
      rejected: grouped.rejected.length,
    },
    packs: Array.isArray(resolution?.packs) ? structuredClone(resolution.packs) : [],
    entries,
    grouped,
    warnings: Array.isArray(resolution?.structuredWarnings)
      ? structuredClone(resolution.structuredWarnings)
      : (Array.isArray(resolution?.warnings)
          ? resolution.warnings.map((w) => (typeof w === 'string' ? { message: w } : structuredClone(w)))
          : []),
    errors: Array.isArray(resolution?.errors) ? [...resolution.errors] : [],
  };
}

/**
 * Format an explain report or resolution result as a clean, deterministic human-readable report.
 *
 * @param {object | Array<object>} input
 * @param {{ fullDigest?: boolean, showPacks?: boolean }} [options]
 * @returns {string}
 */
export function formatExplain(input, options = {}) {
  const report =
    input && typeof input === 'object' && !Array.isArray(input) && input.grouped && input.summary
      ? input
      : buildExplainReport(input);

  const fullDigest = options.fullDigest === true;
  const showPacks = options.showPacks !== false;
  const lines = [];

  lines.push('Modulator Rule Resolution (`explain`)');
  lines.push(
    `Summary: ${report.summary.active} active, ${report.summary.overridden} overridden, ${report.summary.disabled} disabled, ${report.summary.rejected} rejected (${report.summary.total} total)`,
  );

  if (report.model) {
    lines.push(`Model: ${report.model.raw} (normalized: ${report.model.normalized})`);
  }

  if (showPacks && report.packs.length > 0) {
    lines.push('');
    lines.push('Packs:');
    for (const p of report.packs) {
      const digestStr = fullDigest ? (p.digest ?? 'unknown') : shortDigest(p.digest);
      const pathStr = p.source_path ? ` path=${p.source_path}` : ' path=<in-memory>';
      const statusStr = p.status ? ` [${p.status}]` : '';
      lines.push(
        `  - ${p.pack_id} (layer=${p.layer}, v${p.version}, digest=${digestStr}${pathStr})${statusStr}${p.detected_from ? ` loaded automatically because of ${p.detected_from}` : ''}`,
      );
    }
    if (report.packs.some((p) => p.detected_from)) {
      lines.push('  To load no pack automatically, set "stacks": [] in .modulator/config.json or MODULATOR_STACK=none.');
    }
  }

  if (report.errors?.length) {
    lines.push('', 'Errors:');
    for (const error of report.errors) lines.push(`  ! ${error}`);
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of report.warnings) {
      const code = w.code ? `[${w.code}] ` : '';
      lines.push(`  ! ${code}${w.message ?? String(w)}`);
    }
  }

  const sectionLabels = {
    active: 'Active Rules',
    overridden: 'Overridden Rules',
    disabled: 'Disabled Rules',
    rejected: 'Rejected Rules',
  };

  for (const status of STATUS_ORDER) {
    const items = report.grouped[status] ?? [];
    lines.push('');
    lines.push(`${sectionLabels[status]} (${items.length}):`);
    if (items.length === 0) {
      lines.push('  (none)');
      continue;
    }
    for (const item of items) {
      const digestStr = fullDigest ? (item.pack_digest ?? 'unknown') : shortDigest(item.pack_digest);
      const origin = `${item.pack_id}@${item.pack_version} [${item.pack_layer}] digest=${digestStr}`;
      const pathPart = item.source_path ? ` path=${item.source_path}` : ' path=<in-memory>';
      let detail = '';
      if (status === 'overridden' && item.overridden_by_pack_id) {
        const byLayer = item.overridden_by_layer ? ` [${item.overridden_by_layer}]` : '';
        const byVer = item.overridden_by_version ? `@${item.overridden_by_version}` : '';
        detail = ` -> overridden by ${item.overridden_by_pack_id}${byVer}${byLayer}`;
      } else if (status === 'disabled') {
        const by = item.disabled_by ? ` (by ${item.disabled_by})` : '';
        const reason = item.reason ? `: ${item.reason}` : '';
        detail = `${by}${reason}`;
      } else if (status === 'rejected' && item.reason) {
        detail = ` -> ${item.reason}`;
      }
      lines.push(`  - ${item.rule_id} <- ${origin}${pathPart}${detail}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * One startup line for the rules that a successful `resolvePacks()` left out because the host cannot run them.
 * Rules the user disabled, or whose job the host already does, are not named. Empty when there are none.
 *
 * @param {{ unsupportedRules: string[] }} resolution
 * @param {{ host: string, adapter: string }} names Display name and `--adapter` value
 * @returns {string}
 */
export function formatUnsupportedRules({ unsupportedRules }, { host, adapter }) {
  if (unsupportedRules.length === 0) return '';
  return `modulator: ${host} cannot run these rules, so they are off: ${[...unsupportedRules].sort().join(', ')}. ` +
    `See \`modulator explain --adapter ${adapter}\`.\n`;
}
