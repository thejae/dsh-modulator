// Gives each session of the user its own Modulator, in the folder of that session. The web profile serves
// sessions in many folders from one process, which can start in any folder, so packs, stacks and settings
// cannot come from the folder of the process.
// A fault in Modulator is reported once per session, and the session continues without that part.
// Pure Node >=22.19 ESM, zero external dependencies.

const EVENTS = [
  'agent/created', 'agent/inbox/inserted', 'agent/pre-step', 'tools/pre-execute', 'tools/execute',
  'tools/post-execute', 'agent/turn-stopping', 'session/event',
];

/**
 * Register each hook once and pass it to the Modulator of the session.
 *
 * @param {object} ctx Cordis context of the plugin
 * @param {object} options
 * @param {(hostCtx: object, cwd: string, id: string | null) => object} options.attach Starts Modulator for a folder. It registers its
 *   hooks on `hostCtx` and returns `{ ok, active, errors, dispose }`.
 * @param {() => string} [options.settingsKey] Identifies the current settings. A session without a message yet
 *   starts again when they change.
 * @param {(problem: string, session: string | null) => void} options.onProblem Reports what does not work
 */
export function routeSessions(ctx, { attach, settingsKey = () => '', onProblem }) {
  const runs = new Map();
  const removers = [];
  let spare = null; // Started before its session, by `start`.

  function hostContext(hooks) {
    const keep = (name, value) => { hooks[name] = value; };
    return {
      get: (service) => ctx.get?.(service),
      logger: ctx.logger,
      on: keep,
      // The host gets a section only when a session has one, so silent mode leaves the prompt unchanged.
      ...(typeof ctx.systemPrompt?.section === 'function' && {
        systemPrompt: { section(definition) { keep('section', definition.text); addSection(definition); } },
      }),
      ...(typeof ctx.tools?.guard === 'function' && { tools: { guard: (check) => keep('guard', check) } }),
    };
  }

  function open(cwd, id = null) {
    const hooks = {};
    const run = { hooks, result: null, settings: settingsKey(), used: false, told: false };
    try {
      run.result = attach(hostContext(hooks), cwd, id);
    } catch (error) {
      run.result = { ok: false, active: false, errors: [String(error?.message ?? error)], dispose() {} };
    }
    return run;
  }

  function tell(run, session, problem) {
    if (run.told) return;
    run.told = true;
    onProblem(problem, session?.id ?? null);
  }

  function folderOf(session) {
    try {
      const folder = ctx.get?.('workingDirectory')?.get(session);
      if (typeof folder === 'string' && folder) return folder;
    } catch { /* The header also has it. */ }
    return session?.header?.cwd || process.cwd();
  }

  /** The Modulator of a session. A subagent shares that of its parent, whose finish it can hold. */
  function runOf(session) {
    const id = session?.id ?? null;
    let run = runs.get(id);
    if (run && !run.used && run.settings !== settingsKey()) {
      run.result.dispose();
      run = null;
    }
    if (!run) {
      const { header } = session ?? {};
      run = (header?.origin === 'subagent' && runs.get(header.parentSession)) || spare || open(folderOf(session), id);
      spare = null;
      runs.set(id, run);
    }
    if (!run.result.ok) {
      tell(run, session, `Modulator could not start, so this session runs without its checks: ${(run.result.errors ?? []).join('; ')}`);
    }
    return run;
  }

  function reportFault(run, session, error) {
    tell(run, session, `Modulator had an internal error and skipped a step: ${String(error?.message ?? error)}`);
  }

  function call(name, session, args, fallback) {
    const run = runOf(session);
    if (name !== 'agent/created') run.used = true;
    try {
      return run.hooks[name]?.(...args) ?? fallback;
    } catch (error) {
      reportFault(run, session, error);
      return fallback;
    }
  }

  /** A hook without `next`. The host awaits it, so a rejection would end the session. */
  async function settle(name, session, args) {
    try {
      await call(name, session, args);
    } catch (error) {
      reportFault(runOf(session), session, error);
    }
  }

  async function chain(name, session, args, next) {
    let rest; // `next` must run once, and its errors belong to the host.
    const nextOnce = () => (rest ??= Promise.resolve().then(next));
    const run = runOf(session);
    run.used = true;
    const hook = run.hooks[name];
    if (!hook) return next();
    try {
      return await hook(...args, nextOnce);
    } catch (error) {
      if (!rest || await rest.then(() => true, () => false)) reportFault(run, session, error);
      return nextOnce();
    }
  }

  let hasSection = false;
  function addSection(definition) {
    if (hasSection) return;
    hasSection = true;
    removers.push(ctx.systemPrompt.section({
      ...definition,
      text: (assembly = {}) => call('section', assembly.session ?? assembly.scope?.session, [assembly], ''),
    }));
  }

  return {
    /** Start the Modulator of the first session now, for a host that runs one session in its own folder. */
    start(cwd) {
      spare = open(cwd);
      return spare.result;
    },
    runOf,
    register() {
      for (const name of EVENTS) {
        removers.push(ctx.on?.(name, (first, ...others) => {
          const next = others.at(-1);
          if (name === 'session/event') return void call(name, first, [first, ...others]);
          const session = first?.agent?.session;
          return typeof next === 'function'
            ? chain(name, session, [first, ...others.slice(0, -1)], next)
            : settle(name, session, [first]);
        }));
      }
      removers.push(ctx.tools?.guard?.((exec) => call('guard', exec?.agent?.session, [exec])));
    },
    dispose() {
      for (const remove of removers.splice(0)) {
        try { remove?.(); } catch { /* The host removes them too. */ }
      }
      spare?.result.dispose();
      for (const { result } of runs.values()) result.dispose();
      runs.clear();
    },
  };
}
