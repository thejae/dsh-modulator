// Shared helpers for the rule adaptation tests.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';
import { createFakeHost } from './fake-dsh.mjs';

export const MATCHING_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' };

export async function startPlugin(rawConfig = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mod-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-mod-cwd-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const host = createFakeHost();
  await apply(host.ctx, rawConfig);
  return {
    host,
    home,
    cwd,
    async close() {
      host.disposePlugin();
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

export function initGitRepo(dir, files = { 'package.json': JSON.stringify({ name: 'sample' }) }) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

/**
 * Execute one DSH-like turn: pre-step, one or more tool pre/post-execute
 * pairs, then turn-stopping. Returns each action's decision and appended note
 * blocks (the blocks after the original tool result content).
 * @param {object} env - startPlugin() result.
 * @param {object} agent - Fake DSH agent.
 * @param {Array<{ name: string, arguments?: object, content?: Array<{ type: 'text', text: string }>, isError?: boolean }>} actions
 * @param {{ turn: number, settle?: boolean }} options
 */
export async function runTurn(env, agent, actions, { turn, settle = true }) {
  await env.host.preStep(agent, { turn, step: 1 });
  const outcomes = [];
  for (const action of actions) {
    const pre = await env.host.preExecute(agent, {
      name: action.name,
      arguments: action.arguments ?? {},
      callId: action.callId,
    });
    const content = action.content ?? [{ type: 'text', text: 'ok' }];
    const post = await env.host.postExecute(agent, pre.exec, { content, isError: action.isError === true });
    const decision = post.decision;
    const noteBlocks = decision?.kind === 'accept' && Array.isArray(decision.content)
      ? decision.content.slice(content.length).map(block => block?.text ?? '').filter(Boolean)
      : [];
    outcomes.push({ action, pre, post, decision, noteBlocks });
  }
  if (settle) await env.host.turnStopping(agent, turn);
  return outcomes;
}

export function allNotes(outcomes) {
  return outcomes.flatMap(outcome => outcome.noteBlocks);
}

export function textBlocks(text, original = [{ type: 'text', text: 'ok' }]) {
  return original.map(block => ({ ...block, text }));
}
