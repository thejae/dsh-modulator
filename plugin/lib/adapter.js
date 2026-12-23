// Per-agent DSH adapter for the vendored modulator engine.
//
// One global agent/created listener registers every runtime hook on the
// agent's own context (agent.ctx), and all engine state lives in a WeakMap
// keyed by Agent. Concurrent agents and subagents are therefore isolated.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { createModulatorSession } from '../../src/engine.mjs';
import { parseSpecMarkdown } from '../../src/spec-parser.mjs';
import { parseSha256 } from './config.js';
import {
  WIDEN_NOTE,
  adaptResultTextForEngine,
  contentToText,
  isMetaTool,
  mapToolName,
  normalizeToolInput,
  rewriteModelFacingText,
} from './normalize.js';
import { selectionMatchesProfile } from './profile-store.js';
import {
  createArtifactTool,
  createCompleteBuildTool,
  createCompleteReviewTool,
} from './tools.js';

const PLUGIN_LOG = 'dsh-modulator';
const RE_BUNDLED_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const RE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

function safeCall(fn) {
  if (typeof fn !== 'function') return;
  try {
    fn();
  } catch {
    // Cleanup must never break agent disposal or plugin unload.
  }
}

function logWarn(ctx, message, error) {
  try {
    ctx?.logger?.warn?.(`${PLUGIN_LOG}: ${message}: %o`, error);
  } catch {
    // Logging is best-effort.
  }
}

function safeId(value) {
  return String(value ?? 'agent').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function isTruthyEnv(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function normalizePathArg(rawPath) {
  const trimmed = String(rawPath ?? '').trim().replace(/^['"]|['"]$/g, '');
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

function currentSelection(agent) {
  try {
    return agent?.model?.current?.() ?? null;
  } catch {
    return null;
  }
}

function resolveAgentCwd(ctx, agent) {
  try {
    const workingDirectory = ctx?.get?.('workingDirectory');
    if (workingDirectory && typeof workingDirectory.get === 'function' && agent?.session) {
      const cwd = workingDirectory.get(agent.session);
      if (typeof cwd === 'string' && cwd) return cwd;
    }
  } catch {
    // Fall back to the Session header/listener cwd.
  }
  return agent?.session?.header?.cwd || agent?.cwd || process.cwd();
}

function makeUserMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'modulator',
      form: 'notice',
      summary: String(summary ?? 'Modulator notice').slice(0, 120),
    },
  };
}

function specSignature(spec) {
  if (!spec) return '';
  return [
    spec.path ?? '',
    spec.title ?? '',
    spec.charCount ?? '',
    spec.requirementCount ?? '',
    spec.difficulty ?? '',
    Array.isArray(spec.targetFiles) ? spec.targetFiles.join(',') : '',
  ].join('|');
}

/**
 * Create the plugin's per-agent runtime.
 * @param {object} ctx - Plugin context (Host Cordis context).
 * @param {object} config - Normalized plugin config.
 * @param {{ store: object, dshHome: string }} deps - Shared profile store and DSH home.
 */
export function createModulatorPlugin(ctx, config, { store, dshHome }) {
  const states = new WeakMap();
  const liveAgents = new Map();
  const offline = config.offline === true || isTruthyEnv(process.env.DSH_OFFLINE);

  function createState(agent) {
    return {
      agent,
      role: config.role,
      shadow: config.shadow,
      profileSource: config.profileSource,
      profileSha256: config.profileSha256,
      profileEntry: null,
      profileError: null,
      spec: null,
      specError: null,
      specPath: config.specPath ?? null,
      specLoaded: !config.specPath,
      engine: null,
      activeKey: '',
      modelMatched: false,
      cwd: null,
      sectionDispose: null,
      envContextDispose: null,
      toolDisposers: [],
      envFacts: null,
      envFactsSeen: false,
      envFactsEmpty: false,
      currentTurn: null,
      turnEnded: true,
      turnCalls: [],
      pendingNotes: new Map(),
      telemetry: {
        denies: 0,
        notesInjected: 0,
        turnsStarted: 0,
        activations: 0,
        steers: 0,
        profileLoads: 0,
      },
      disposed: false,
    };
  }

  function attachProfileEntry(state, entry) {
    state.profileEntry = entry?.record ?? null;
    state.profileError = entry?.error ?? null;
  }

  function disposeEnvContext(state) {
    if (state.envContextDispose) {
      safeCall(state.envContextDispose);
      state.envContextDispose = null;
    }
  }

  function disposeEngineResources(state) {
    for (const dispose of state.toolDisposers.splice(0)) safeCall(dispose);
    if (state.sectionDispose) {
      safeCall(state.sectionDispose);
      state.sectionDispose = null;
    }
    disposeEnvContext(state);
    state.engine = null;
    state.activeKey = '';
    state.pendingNotes.clear();
  }

  function registerEngineResources(state) {
    const { agent, engine } = state;
    if (!agent || !engine || state.disposed) return;
    const scopedPrompt = agent.ctx?.systemPrompt;

    // Stable Turn-0 rules as a scoped system prompt section. Registered once
    // per engine and never churned per turn, preserving provider KV caches.
    let sectionText = '';
    try {
      const sections = engine.systemSections() ?? {};
      sectionText = Object.values(sections).filter(value => typeof value === 'string' && value).join('\n\n');
    } catch (error) {
      logWarn(ctx, 'failed to render turn-0 sections', error);
    }
    if (sectionText && scopedPrompt && typeof scopedPrompt.section === 'function') {
      const order = typeof scopedPrompt.getSectionOrder === 'function'
        ? scopedPrompt.getSectionOrder('PLAN_POLICY') + 1
        : 501;
      try {
        state.sectionDispose = scopedPrompt.section({
          name: 'modulator:rules',
          order,
          text: sectionText,
        });
      } catch (error) {
        logWarn(ctx, 'failed to register system prompt section', error);
      }
    }

    // One-time environment facts through scoped runtime context (placed after
    // history by DSH), not by rewriting the stable system prompt.
    const profile = state.profileEntry?.profile;
    const hasEnvRule = Array.isArray(profile?.rules) && profile.rules.some(rule => rule?.primitive === 'env_fact_sheet');
    if (hasEnvRule && state.shadow) {
      // Shadow mode exposes no context, but record the would-have-fired env rule.
      try {
        engine.turn1Message();
      } catch (error) {
        logWarn(ctx, 'failed to evaluate environment fact sheet in shadow mode', error);
      }
    }
    if (hasEnvRule && !state.shadow && scopedPrompt && typeof scopedPrompt.context === 'function') {
      const order = typeof scopedPrompt.getContextOrder === 'function'
        ? scopedPrompt.getContextOrder('HARNESS_SOURCE') + 1
        : 201;
      try {
        state.envContextDispose = scopedPrompt.context({
          name: 'modulator:env-facts',
          order,
          text: () => {
            if (state.disposed || state.envFactsEmpty) return '';
            try {
              if (state.envFacts === null) {
                const facts = engine.turn1Message();
                if (typeof facts === 'string' && facts) state.envFacts = facts;
                else {
                  state.envFacts = null;
                  state.envFactsEmpty = true;
                }
              }
              return state.envFacts ?? '';
            } catch (error) {
              logWarn(ctx, 'failed to build environment fact sheet', error);
              state.envFactsEmpty = true;
              return '';
            }
          },
        });
      } catch (error) {
        logWarn(ctx, 'failed to register environment fact context', error);
      }
    }

    // Contract meta-tools, registered on the owning agent's scoped context the
    // moment the matching active role exists.
    if (agent.ctx?.tools && typeof agent.ctx.tools.register === 'function' && (state.role === 'build' || state.role === 'review')) {
      const definitions = [createArtifactTool(state)];
      definitions.push(state.role === 'build' ? createCompleteBuildTool(state) : createCompleteReviewTool(state));
      for (const definition of definitions) {
        try {
          const dispose = agent.ctx.tools.register(definition);
          if (typeof dispose === 'function') state.toolDisposers.push(dispose);
        } catch (error) {
          logWarn(ctx, `failed to register ${definition.name}`, error);
        }
      }
    }
  }

  function reconcile(state, selection, { force = false } = {}) {
    if (!state || state.disposed) return;
    const profile = state.profileSource === 'off' ? null : state.profileEntry?.profile ?? null;
    const modelMatched = Boolean(profile && selectionMatchesProfile(profile, selection));
    const wantActive = state.role !== 'off'
      && state.profileSource !== 'off'
      && profile !== null
      && !state.profileError
      && (!state.specPath || (state.specLoaded && !state.specError))
      && modelMatched;
    const key = wantActive
      ? `${state.profileEntry.sha256}|${state.role}|${state.shadow ? '1' : '0'}|${specSignature(state.spec)}`
      : '';

    if (!force && state.activeKey === key && state.modelMatched === modelMatched) return;
    state.modelMatched = modelMatched;

    if (!wantActive) {
      if (state.engine || state.sectionDispose || state.envContextDispose || state.toolDisposers.length > 0) {
        disposeEngineResources(state);
      } else {
        state.activeKey = '';
      }
      return;
    }

    if (!force && state.engine && state.activeKey === key) return;

    disposeEngineResources(state);
    const cwd = resolveAgentCwd(ctx, state.agent);
    state.cwd = cwd;
    const scratchDir = join(dshHome, 'modulator-scratch', safeId(state.agent.id));
    try {
      state.engine = createModulatorSession({
        cwd,
        scratchDir,
        role: state.role,
        profile,
        spec: state.spec,
        difficulty: state.spec?.difficulty ?? null,
        shadowMode: state.shadow,
      });
    } catch (error) {
      logWarn(ctx, 'failed to create modulator session', error);
      state.engine = null;
      state.activeKey = '';
      return;
    }
    state.activeKey = key;
    state.currentTurn = null;
    state.turnEnded = true;
    state.turnCalls = [];
    state.envFacts = null;
    state.envFactsSeen = false;
    state.envFactsEmpty = false;
    state.telemetry.activations += 1;
    registerEngineResources(state);
  }

  function recordTurnCall(state, toolName, input) {
    if (isMetaTool(toolName)) return;
    // The engine only inspects the bash command when folding turn streaks;
    // avoid retaining large edit/write payloads for the rest of the turn.
    state.turnCalls.push({
      name: toolName,
      input: toolName === 'bash' ? { command: input?.command ?? '' } : null,
    });
  }

  function registerAgentHooks(agent, state) {
    if (state.disposed || !agent?.ctx) return;
    const offs = [];
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      state.disposed = true;
      for (const off of offs.splice(0)) safeCall(off);
      disposeEngineResources(state);
    };

    let hookDisposer;
    try {
      hookDisposer = agent.ctx.effect(() => {
        // --- pre-step: model matching, turn bookkeeping, one-time env facts ---
        offs.push(agent.ctx.on('agent/pre-step', async (payload, next) => {
          if (state.disposed) return next();
          try {
            const selection = payload?.modelSelection ?? currentSelection(agent);
            reconcile(state, selection);
            const engine = state.engine;
            if (engine) {
              const turn = Number(payload?.turn ?? 0);
              if (state.currentTurn !== turn) {
                if (state.currentTurn !== null && !state.turnEnded) {
                  engine.endTurn(state.turnCalls);
                  state.turnCalls = [];
                }
                state.pendingNotes.clear();
                engine.startTurn();
                state.currentTurn = turn;
                state.turnEnded = false;
                state.telemetry.turnsStarted += 1;
              }
              if (state.envContextDispose) {
                if (state.envFactsEmpty) {
                  disposeEnvContext(state);
                } else if (!state.envFactsSeen) {
                  state.envFactsSeen = true;
                } else {
                  // The first step already admitted the context (assembly and
                  // refreshContext); drop it so later steps never repeat it.
                  disposeEnvContext(state);
                }
              }
            }
          } catch (error) {
            logWarn(ctx, 'pre-step hook failed', error);
          }
          return next();
        }));

        // --- pre-execute: hard denies only (never `ask`, never arg rewriting) ---
        offs.push(agent.ctx.on('tools/pre-execute', async (exec, next) => {
          // A configured specPath is a required contract. If it cannot be
          // loaded, refuse tool use instead of silently running an
          // unprotected build.
          if (
            state.specPath
            && state.role !== 'off'
            && state.profileSource !== 'off'
            && state.modelMatched
            && (state.specError || !state.specLoaded)
          ) {
            state.telemetry.denies += 1;
            const reason = state.specError
              ? `[modulator] configured specPath '${state.specPath}' could not be loaded (${state.specError}); refusing tool use (fail closed).`
              : `[modulator] configured specPath '${state.specPath}' is still loading; refusing tool use until the spec is ready.`;
            return { kind: 'deny', reason };
          }
          const engine = state.engine;
          if (!engine || state.disposed || isMetaTool(exec.name)) return next();
          const mapped = mapToolName(exec.name);
          const input = normalizeToolInput(exec.name, exec.arguments);
          recordTurnCall(state, mapped, input);
          let outcome;
          try {
            outcome = engine.toolCall(mapped, input);
          } catch (error) {
            logWarn(ctx, 'pre-execute hook failed', error);
            return next();
          }
          if (outcome?.block) {
            state.telemetry.denies += 1;
            return { kind: 'deny', reason: rewriteModelFacingText(outcome.block.reason) };
          }
          if (Array.isArray(outcome?.events)) {
            for (const event of outcome.events) {
              // DSH forbids argument rewriting, so the Pi read-widening rule
              // becomes an appended post-result note instead.
              if (event?.action === 'widen_small_reads') {
                state.pendingNotes.set(exec.callId, `${WIDEN_NOTE} (${event.lineCount} lines)`);
              }
            }
          }
          return next();
        }));

        // --- post-execute: append notes; return next() untouched when silent ---
        offs.push(agent.ctx.on('tools/post-execute', async (exec, result, next) => {
          const decision = await next();
          const engine = state.engine;
          if (!engine || state.disposed || isMetaTool(exec.name)) return decision;
          const notes = [];
          const pending = state.pendingNotes.get(exec.callId);
          if (pending !== undefined) {
            state.pendingNotes.delete(exec.callId);
            notes.push(pending);
          }
          try {
            const input = normalizeToolInput(exec.name, exec.arguments);
            const resultText = adaptResultTextForEngine(contentToText(result?.content));
            const outcome = engine.toolResult({
              toolName: mapToolName(exec.name),
              input,
              content: resultText,
              isError: result?.isError === true,
            });
            for (const note of outcome?.notes ?? []) {
              const rewritten = rewriteModelFacingText(note);
              if (rewritten) notes.push(rewritten);
            }
          } catch (error) {
            logWarn(ctx, 'post-execute hook failed', error);
          }
          if (notes.length === 0) return decision;
          if (decision?.kind !== 'accept') return decision;
          state.telemetry.notesInjected += notes.length;
          const blocks = notes.map(text => ({ type: 'text', text }));
          if (Object.hasOwn(decision, 'value')) {
            return {
              ...decision,
              additionalContexts: [
                ...(decision.additionalContexts ?? []),
                ...notes.map(text => makeUserMessage(text, 'Modulator note')),
              ],
            };
          }
          const base = Array.isArray(decision.content)
            ? decision.content
            : (Array.isArray(result?.content) ? result.content : []);
          return { ...decision, content: [...base, ...blocks] };
        }));

        // --- turn-stopping: settle nudge through DSH steering ---
        offs.push(agent.ctx.on('agent/turn-stopping', async (payload) => {
          const engine = state.engine;
          if (!engine || state.disposed) return;
          const turn = Number(payload?.turn ?? state.currentTurn ?? 0);
          try {
            if (state.currentTurn === turn && !state.turnEnded) {
              engine.endTurn(state.turnCalls);
              state.turnCalls = [];
              state.turnEnded = true;
              state.pendingNotes.clear();
            }
            const settlement = engine.beforeSettle();
            if (settlement?.nudge) {
              const target = payload?.agent ?? agent;
              if (typeof target?.steer === 'function') {
                target.steer(makeUserMessage(rewriteModelFacingText(settlement.nudge), 'Modulator settle nudge'));
                state.telemetry.steers += 1;
              }
            }
          } catch (error) {
            logWarn(ctx, 'turn-stopping hook failed', error);
          }
        }));

        return cleanup;
      }, 'dsh-modulator: agent hooks');
    } catch (error) {
      logWarn(ctx, 'failed to register per-agent hooks', error);
    }

    liveAgents.set(agent, () => {
      liveAgents.delete(agent);
      safeCall(hookDisposer);
      cleanup();
    });
  }

  function ensureState(agent) {
    if (!agent) return null;
    let state = states.get(agent);
    if (state) return state;
    state = createState(agent);
    states.set(agent, state);
    if (state.profileSource !== 'off') {
      const entry = store.get(state.profileSource, state.profileSha256);
      if (entry) attachProfileEntry(state, entry);
    }
    registerAgentHooks(agent, state);
    return state;
  }

  function describeProfile(state) {
    if (state.profileSource === 'off') return 'off';
    if (state.profileError) return `error (${state.profileError})`;
    if (!state.profileEntry) return 'none';
    const profile = state.profileEntry.profile;
    const shortSha = String(state.profileEntry.sha256 ?? '').slice(0, 12);
    const cacheTag = state.profileEntry.fromCache ? ', cached' : '';
    const matchTag = state.modelMatched ? 'matched' : 'unmatched for current model';
    return `${profile.profile_id} v${profile.version ?? '?'} (sha256:${shortSha}…${cacheTag}, ${matchTag})`;
  }

  function describeSpec(state) {
    if (state.spec) {
      return `${state.spec.path ?? '(inline)'} (${state.spec.title || 'untitled'}, ${state.spec.requirementCount} reqs, ${state.spec.charCount} chars, ${state.spec.difficulty})`;
    }
    if (state.specError) return `error (${state.specError})`;
    return 'none';
  }

  function formatStatus(agent, state) {
    const selection = currentSelection(agent);
    const modelLabel = selection ? `${selection.provider}/${selection.model}` : 'none';
    const lines = [
      `role: ${state.role}${state.shadow ? ' (shadow mode)' : ''}`,
      `active: ${state.engine ? 'yes' : 'no'}`,
      `model: ${modelLabel}`,
      `profile: ${describeProfile(state)}`,
      ...(state.profileEntry ? [`profile_sha256: ${state.profileEntry.sha256}`] : []),
      `spec: ${describeSpec(state)}`,
    ];
    const summary = state.engine?.summary?.();
    if (summary) {
      lines.push(`turns: ${summary.turn} (single-call turns: ${summary.singleCallTurns}/${summary.totalTurns})`);
      lines.push(`acted: ${JSON.stringify(summary.acted)}`);
      lines.push(`wouldHaveFired: ${JSON.stringify(summary.wouldHaveFired)}`);
      if (summary.artifacts?.length) lines.push(`artifacts: ${summary.artifacts.join(', ')}`);
      lines.push(`completed: ${summary.completed}`);
    }
    lines.push(`telemetry: ${JSON.stringify(state.telemetry)}`);
    if (state.profileSha256) lines.push(`profile_pin: ${state.profileSha256}`);
    return lines.join('\n');
  }

  async function readSpecFile(state, rawPath) {
    const cleaned = normalizePathArg(rawPath);
    if (!cleaned) return { ok: true, cleared: true, spec: null };
    const cwd = state.cwd || resolveAgentCwd(ctx, state.agent);
    const absPath = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
    try {
      const markdown = await readFile(absPath, 'utf8');
      return { ok: true, spec: parseSpecMarkdown(markdown, absPath), error: null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), spec: null };
    }
  }

  async function loadConfiguredSpec(state) {
    if (!state.specPath) {
      state.specLoaded = true;
      return;
    }
    const loaded = await readSpecFile(state, state.specPath);
    if (state.disposed) return;
    if (!loaded.ok) {
      state.spec = null;
      state.specError = loaded.error;
    } else {
      state.spec = loaded.spec;
      state.specError = null;
    }
    state.specLoaded = true;
  }

  async function loadAgentProfile(state, source, sha256, { force = false } = {}) {
    const trimmed = String(source ?? '').trim();
    let resolvedSource = trimmed.toLowerCase() === 'off' ? 'off' : trimmed;
    if (resolvedSource !== 'off' && !RE_URL.test(resolvedSource) && !(RE_BUNDLED_ID.test(resolvedSource) && !resolvedSource.endsWith('.json'))) {
      if (!isAbsolute(resolvedSource)) {
        const cwd = state.cwd || resolveAgentCwd(ctx, state.agent);
        resolvedSource = resolve(cwd, resolvedSource);
      }
    }
    state.profileSource = resolvedSource;
    state.profileSha256 = sha256;
    state.telemetry.profileLoads += 1;
    if (state.profileSource === 'off') {
      state.profileEntry = null;
      state.profileError = null;
      return { ok: true, error: null };
    }
    const entry = await store.load(state.profileSource, sha256, { force });
    attachProfileEntry(state, entry);
    return { ok: !entry.error, error: entry.error };
  }

  const USAGE = 'Usage: /modulator [status|load <profile-id|path|https-url> [sha256]|spec <path>|build [spec]|review [spec]|ambient|off]';

  async function handleCommand(invocation) {
    const agent = invocation?.agent;
    if (!agent) return { kind: 'error', text: '/modulator requires an agent.' };
    const state = ensureState(agent);
    if (state.profileSource !== 'off' && !state.profileEntry && !state.profileError) {
      const entry = await store.load(state.profileSource, state.profileSha256);
      attachProfileEntry(state, entry);
      reconcile(state, currentSelection(agent));
    }
    if (state.specPath && !state.specLoaded) {
      await loadConfiguredSpec(state);
      reconcile(state, currentSelection(agent), { force: true });
    }
    const rawInput = String(invocation?.rawInput ?? '').trim();
    const parts = rawInput ? rawInput.split(/\s+/) : [];
    const verb = (parts[0] ?? 'status').toLowerCase();
    const rest = parts.slice(1);
    // Reflect a durable model-selection change before reporting or acting.
    reconcile(state, currentSelection(agent));

    try {
      if (verb === 'status') {
        return { kind: 'success', text: formatStatus(agent, state) };
      }

      if (verb === 'load') {
        const source = rest[0];
        if (!source) {
          return { kind: 'error', text: 'Usage: /modulator load <profile-id|path|https-url> [sha256]' };
        }
        let pin;
        try {
          pin = parseSha256(rest[1] ?? null);
        } catch (error) {
          return { kind: 'error', text: `modulator: ${error.message}` };
        }
        const outcome = await loadAgentProfile(state, source, pin, { force: true });
        if (outcome.ok && state.role === 'off' && state.profileSource !== 'off') state.role = 'ambient';
        reconcile(state, currentSelection(agent), { force: true });
        if (!outcome.ok) {
          return { kind: 'error', text: `modulator: failed to load profile '${source}': ${outcome.error}` };
        }
        return { kind: 'success', text: `modulator: loaded ${describeProfile(state)}` };
      }

      if (verb === 'spec') {
        const rawPath = rest.join(' ').trim();
        // An explicit command spec overrides the configured specPath.
        state.specPath = null;
        state.specLoaded = true;
        if (!rawPath) {
          state.spec = null;
          state.specError = null;
          reconcile(state, currentSelection(agent), { force: true });
          return { kind: 'success', text: 'modulator: cleared active spec' };
        }
        const loaded = await readSpecFile(state, rawPath);
        if (!loaded.ok) {
          state.spec = null;
          state.specError = loaded.error;
          reconcile(state, currentSelection(agent), { force: true });
          return { kind: 'error', text: `modulator: failed to read spec '${rawPath}': ${loaded.error}` };
        }
        state.spec = loaded.spec;
        state.specError = null;
        reconcile(state, currentSelection(agent), { force: true });
        const warnings = loaded.spec?.warnings?.length ? ` (${loaded.spec.warnings.length} warning(s))` : '';
        return {
          kind: 'success',
          text: `modulator: attached spec '${loaded.spec?.title || rawPath}' (${loaded.spec?.requirementCount ?? 0} reqs, ${loaded.spec?.difficulty ?? 'unknown'})${warnings}`,
        };
      }

      if (verb === 'build' || verb === 'review' || verb === 'ambient' || verb === 'off') {
        if ((verb === 'build' || verb === 'review') && rest.length > 0) {
          const rawPath = rest.join(' ').trim();
          const loaded = await readSpecFile(state, rawPath);
          if (!loaded.ok) {
            return { kind: 'error', text: `modulator: failed to read spec '${rawPath}': ${loaded.error}` };
          }
          state.spec = loaded.spec;
          state.specError = null;
          state.specPath = null;
          state.specLoaded = true;
        }
        state.role = verb;
        reconcile(state, currentSelection(agent), { force: true });
        const specTag = state.spec ? ` · spec: ${state.spec.title || state.spec.path}` : '';
        return { kind: 'success', text: `modulator: role ${state.role} · ${describeProfile(state)}${specTag}` };
      }

      return { kind: 'error', text: `Unknown /modulator subcommand '${verb}'. ${USAGE}` };
    } catch (error) {
      return { kind: 'error', text: `modulator: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  async function agentCreated(agent) {
    if (!agent) return;
    const state = ensureState(agent);
    if (!state) return;
    if (state.profileSource !== 'off' && !state.profileEntry && !state.profileError) {
      const entry = await store.load(state.profileSource, state.profileSha256);
      if (!state.disposed) attachProfileEntry(state, entry);
    }
    if (state.specPath && !state.specLoaded && !state.disposed) {
      await loadConfiguredSpec(state);
    }
    if (!state.disposed) reconcile(state, currentSelection(agent));
  }

  function agentDisposed(agent) {
    const cleanup = liveAgents.get(agent);
    if (cleanup) cleanup();
    const state = states.get(agent);
    if (state) {
      state.disposed = true;
      disposeEngineResources(state);
      states.delete(agent);
    }
  }

  function disposeAll() {
    for (const cleanup of [...liveAgents.values()]) safeCall(cleanup);
    liveAgents.clear();
  }

  return {
    handleCommand,
    agentCreated,
    agentDisposed,
    disposeAll,
    /** Diagnostics for tests only; not part of the Host API. */
    _stateOf(agent) {
      return states.get(agent) ?? null;
    },
  };
}
