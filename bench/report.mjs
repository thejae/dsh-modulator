#!/usr/bin/env node
// Aggregate bench/ab-dsh.mjs result.json files into summary.json + summary.md.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSummary, renderSummaryMarkdown } from './lib/core.mjs';

function collectResultFiles(dir, files = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectResultFiles(full, files);
    else if (entry.isFile() && entry.name === 'result.json') files.push(full);
  }
  return files;
}

function parseCli(argv) {
  const opts = { dirs: [], out: null, meta: {}, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--operator') opts.meta.operator = argv[++i];
    else if (arg === '--run-id') opts.meta.runId = argv[++i];
    else if (arg === '--meta') {
      const file = argv[++i];
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--meta must be a JSON object');
      opts.meta = { ...opts.meta, ...parsed };
    } else if (arg.startsWith('--')) throw new Error(`Unknown argument ${arg}`);
    else opts.dirs.push(arg);
  }
  return opts;
}

const opts = parseCli(process.argv.slice(2));
if (opts.help || opts.dirs.length === 0) {
  process.stdout.write(`Usage: node bench/report.mjs <results-dir> [<results-dir>...] [--out <dir>] [--meta <json>] [--operator <name>] [--run-id <id>]
Reads every result.json under the given directories and writes summary.json and summary.md.
`);
  process.exitCode = opts.help ? 0 : 1;
} else {
  const results = [];
  for (const dir of opts.dirs) {
    const abs = resolve(dir);
    try {
      if (!statSync(abs).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      process.stderr.write(`report: ${dir}: ${error.message}\n`);
      process.exitCode = 1;
      continue;
    }
    for (const file of collectResultFiles(abs)) {
      try {
        const result = JSON.parse(readFileSync(file, 'utf8'));
        results.push({ ...result, resultFile: file });
      } catch (error) {
        process.stderr.write(`report: skipping malformed ${file}: ${error.message}\n`);
      }
    }
  }
  if (process.exitCode !== 1) {
    const outDir = resolve(opts.out || opts.dirs[0]);
    const summary = buildSummary(results, opts.meta);
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    writeFileSync(join(outDir, 'summary.md'), renderSummaryMarkdown(summary), 'utf8');
    process.stdout.write(`Wrote ${join(outDir, 'summary.json')} and ${join(outDir, 'summary.md')} from ${results.length} result file(s)\n`);
  }
}
