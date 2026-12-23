// Minimal fake DSH Host used by the adapter tests. It implements only the
// APIs the plugin touches: scoped events, effects, commands, skills, tools,
// and systemPrompt sections/contexts with agent-scope filtering.

let callCounter = 0;

const SECTION_ORDERS = {
  PLAN_POLICY: 500,
  HARNESS_SOURCE: 10000,
};

const CONTEXT_ORDERS = {
  HARNESS_SOURCE: 200,
};

function makeToolExec(agent, callId, name, args) {
  return {
    callId,
    rootCallId: callId,
    name,
    arguments: args,
    agent,
    signal: new AbortController().signal,
  };
}

export function createFakeHost() {
  const listeners = new Map();
  const rootEffects = [];
  const agentEffects = new WeakMap();
  const commands = new Map();
  const skills = new Map();
  const sections = [];
  const contexts = [];
  const toolRegistrations = [];
  const hosts = new WeakMap();
  const warnings = [];
  const agentCtxDisposes = new WeakMap();
  const liveAgents = new Set();

  function addListener(event, fn, scope) {
    const list = listeners.get(event) ?? [];
    const entry = { fn, scope, active: true };
    list.push(entry);
    listeners.set(event, list);
    const dispose = () => {
      if (!entry.active) return;
      entry.active = false;
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
    };
    return dispose;
  }

  function makeEffectRunner(scope, ownerList) {
    return (fn, label) => {
      if (typeof fn !== 'function') throw new TypeError('effect requires a function');
      let done = false;
      const result = fn();
      const cleanup = typeof result === 'function' ? result : null;
      const dispose = () => {
        if (done) return;
        done = true;
        if (cleanup) cleanup();
      };
      ownerList.push(dispose);
      if (label === undefined) return dispose;
      return dispose;
    };
  }

  function scopedListeners(event, scope) {
    const list = listeners.get(event) ?? [];
    return list.filter(entry => entry.active && (entry.scope === null || entry.scope === scope));
  }

  async function dispatchSerial(event, payload, scope = null) {
    const list = scopedListeners(event, scope);
    for (const entry of list) {
      await entry.fn(payload);
    }
  }

  async function dispatchEmit(event, payload, scope = null) {
    const list = scopedListeners(event, scope);
    for (const entry of list) {
      await entry.fn(payload);
    }
  }

  async function dispatchWaterfall(event, args, scope, defaultNext) {
    const list = scopedListeners(event, scope);
    const run = async (index) => {
      if (index >= list.length) return defaultNext();
      const entry = list[index];
      return entry.fn(...args, () => run(index + 1));
    };
    return run(0);
  }

  const systemPromptService = {
    getSectionOrder(name) {
      if (!(name in SECTION_ORDERS)) throw new Error(`unknown section order ${name}`);
      return SECTION_ORDERS[name];
    },
    getContextOrder(name) {
      if (!(name in CONTEXT_ORDERS)) throw new Error(`unknown context order ${name}`);
      return CONTEXT_ORDERS[name];
    },
    section(section) {
      return registerSection(section, null);
    },
    context(context) {
      return registerContext(context, null);
    },
  };

  function registerSection(section, scope) {
    const entry = { ...section, scope, active: true };
    sections.push(entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      const i = sections.indexOf(entry);
      if (i >= 0) sections.splice(i, 1);
    };
  }

  function registerContext(context, scope) {
    const entry = { ...context, scope, active: true };
    contexts.push(entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      const i = contexts.indexOf(entry);
      if (i >= 0) contexts.splice(i, 1);
    };
  }

  const toolsService = {
    register(tool, scope = null) {
      if (!tool || typeof tool.name !== 'string' || typeof tool.execute !== 'function') {
        throw new Error('tool requires name and execute');
      }
      if (!tool.output || typeof tool.output.render !== 'function' || !tool.output.schema) {
        throw new Error(`tool ${tool.name} requires output schema and render`);
      }
      const existing = toolRegistrations.find(entry => entry.active && entry.scope === scope && entry.name === tool.name);
      if (existing) throw new Error(`tool ${tool.name} already registered in this scope`);
      const entry = { name: tool.name, tool, scope, active: true };
      toolRegistrations.push(entry);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        const i = toolRegistrations.indexOf(entry);
        if (i >= 0) toolRegistrations.splice(i, 1);
      };
    },
    get(name, scope = null) {
      const exact = toolRegistrations.find(entry => entry.active && entry.name === name && entry.scope === scope);
      if (exact) return exact.tool;
      const global = toolRegistrations.find(entry => entry.active && entry.name === name && entry.scope === null);
      return global?.tool;
    },
    getAll(scope = null) {
      const visible = new Map();
      for (const entry of toolRegistrations) {
        if (!entry.active) continue;
        if (entry.scope === null || entry.scope === scope) visible.set(entry.name, entry.tool);
      }
      return [...visible.values()];
    },
  };

  const commandsService = {
    register(definition) {
      if (commands.has(definition.name)) throw new Error(`command ${definition.name} already registered`);
      commands.set(definition.name, definition);
      return () => commands.delete(definition.name);
    },
    find(_agent, name) {
      return commands.get(name);
    },
    async execute(agent, line) {
      const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(line);
      if (!match) return undefined;
      const definition = commands.get(match[1]);
      if (!definition) return undefined;
      const result = await definition.handler({
        commandId: 'fake-command-id',
        agent,
        rawInput: match[2] ?? '',
        attachments: [],
        signal: new AbortController().signal,
      });
      return { commandId: 'fake-command-id', result };
    },
  };

  const skillsService = {
    register(skill) {
      if (!skill || typeof skill.name !== 'string' || !skill.description || typeof skill.content !== 'string') {
        throw new Error('skill requires name, description, content');
      }
      if (skills.has(skill.name)) {
        warnings.push(`duplicate skill ${skill.name}`);
        return () => {};
      }
      const entry = { ...skill, active: true };
      skills.set(skill.name, entry);
      return () => {
        entry.active = false;
        skills.delete(skill.name);
      };
    },
    list() {
      return [...skills.values()].filter(entry => entry.active);
    },
  };

  const agentsService = {
    list: () => [...liveAgents],
    get: id => [...liveAgents].find(agent => agent.id === id),
  };

  const services = {
    agents: agentsService,
    tools: toolsService,
    systemPrompt: systemPromptService,
    commands: commandsService,
    skills: skillsService,
    get(name) {
      return services[name];
    },
  };

  const rootEffectRunner = makeEffectRunner(null, rootEffects);

  const rootCtx = {
    get(name) {
      return services[name];
    },
    on(event, fn) {
      const dispose = addListener(event, fn, null);
      rootEffects.push(dispose);
      return dispose;
    },
    effect: rootEffectRunner,
    agents: agentsService,
    commands: commandsService,
    skills: skillsService,
    tools: toolsService,
    systemPrompt: systemPromptService,
    logger: {
      warn: (...args) => warnings.push(args),
      info: () => {},
      error: (...args) => warnings.push(args),
    },
  };

  function makeAgentCtx(agent) {
    const effects = [];
    agentEffects.set(agent, effects);
    const agentEffectRunner = makeEffectRunner(agent, effects);
    const agentCtx = {
      get(name) {
        return services[name];
      },
      on(event, fn) {
        return addListener(event, fn, agent);
      },
      effect: agentEffectRunner,
      systemPrompt: {
        getSectionOrder: name => systemPromptService.getSectionOrder(name),
        getContextOrder: name => systemPromptService.getContextOrder(name),
        section: section => registerSection(section, agent),
        context: context => registerContext(context, agent),
      },
      tools: {
        register: tool => toolsService.register(tool, agent),
        get: name => toolsService.get(name, agent),
        getAll: () => toolsService.getAll(agent),
      },
      logger: rootCtx.logger,
    };
    agentCtxDisposes.set(agent, () => {
      for (const dispose of effects.splice(0).reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
      for (const list of listeners.values()) {
        for (const entry of [...list]) {
          if (entry.scope === agent) {
            entry.active = false;
            const i = list.indexOf(entry);
            if (i >= 0) list.splice(i, 1);
          }
        }
      }
    });
    return agentCtx;
  }

  function createAgent({ id, cwd, provider = 'deepseek-official', model = 'deepseek-flash', selection } = {}) {
    const agentId = id ?? `agent-${++callCounter}`;
    const agent = {
      id: agentId,
      session: {
        id: agentId,
        header: { cwd: cwd ?? process.cwd() },
      },
      options: { provider, model },
      status: 'idle',
      disposed: false,
      steered: [],
      injected: [],
    };
    let current = selection ?? { provider, model };
    agent.model = {
      current: () => current,
      select: next => { current = { ...next }; },
    };
    agent.steer = message => { agent.steered.push(message); };
    agent.inject = message => { agent.injected.push(message); };
    agent.ctx = makeAgentCtx(agent);
    liveAgents.add(agent);
    hosts.set(agent, {
      setSelection(next) { current = next ? { ...next } : undefined; },
      getSelection() { return current; },
    });
    return agent;
  }

  async function fireCreated(agent, source = 'startup') {
    await dispatchSerial('agent/created', { agent, source }, agent);
  }

  async function createAndFireAgent(options = {}) {
    const agent = createAgent(options);
    await fireCreated(agent);
    return agent;
  }

  async function disposeAgent(agent) {
    agent.disposed = true;
    liveAgents.delete(agent);
    agentCtxDisposes.get(agent)?.();
    await dispatchEmit('agent/disposed', { agent }, agent);
  }

  async function preStep(agent, { turn = 1, step = 1, messages = [] } = {}) {
    const selection = hosts.get(agent).getSelection();
    const payload = {
      agent,
      messages,
      turn,
      step,
      signal: new AbortController().signal,
      modelSelection: selection,
    };
    return dispatchWaterfall('agent/pre-step', [payload], agent, () => ({ kind: 'enter', messages }));
  }

  async function turnStopping(agent, turn = 1) {
    await dispatchSerial('agent/turn-stopping', {
      agent,
      turn,
      signal: new AbortController().signal,
    }, agent);
  }

  /** Evaluate scoped system prompt contexts (and sections) like an assembly would. */
  function assemblePrompt(agent) {
    const visibleContexts = contexts
      .filter(entry => entry.active && (entry.scope === null || entry.scope === agent))
      .map(entry => ({
        name: entry.name,
        text: typeof entry.text === 'function' ? entry.text({ agent, session: agent.session }) : entry.text,
      }))
      .filter(item => typeof item.text === 'string' && item.text.length > 0);
    const visibleSections = sections
      .filter(entry => entry.active && (entry.scope === null || entry.scope === agent))
      .map(entry => ({
        name: entry.name,
        order: entry.order,
        text: typeof entry.text === 'function' ? entry.text({ agent, session: agent.session }) : entry.text,
      }))
      .filter(item => typeof item.text === 'string' && item.text.length > 0);
    return { contexts: visibleContexts, sections: visibleSections };
  }

  async function preExecute(agent, { name, arguments: args = {}, callId = `call-${++callCounter}` }) {
    const exec = makeToolExec(agent, callId, name, args);
    const decision = await dispatchWaterfall('tools/pre-execute', [exec], agent, () => ({ kind: 'allow' }));
    return { exec, decision };
  }

  async function postExecute(agent, exec, { content = [], isError = false } = {}) {
    const result = { isError, content, ...(isError ? { error: { message: content[0]?.text ?? 'error' } } : { value: null }) };
    const decision = await dispatchWaterfall('tools/post-execute', [exec, result], agent, () => ({ kind: 'accept' }));
    return { result, decision };
  }

  /** Run a registered scoped tool through pre-execute, execute, and post-execute. */
  async function callTool(agent, name, args = {}) {
    const tool = toolsService.get(name, agent);
    if (!tool) throw new Error(`tool ${name} is not visible to ${agent.id}`);
    const callId = `call-${++callCounter}`;
    const exec = makeToolExec(agent, callId, name, args);
    const pre = await dispatchWaterfall('tools/pre-execute', [exec], agent, () => ({ kind: 'allow' }));
    if (pre.kind !== 'allow') return { denied: pre, concluded: false };
    let concluded = false;
    const runCtx = {
      ...exec,
      concludeTurn() { concluded = true; },
      deferContext() {},
    };
    let value;
    let error;
    try {
      value = await tool.execute(args, runCtx);
    } catch (caught) {
      error = caught;
    }
    let result;
    if (error) {
      result = {
        isError: true,
        error: { name: error.name ?? 'Error', message: error.message ?? String(error) },
        content: [{ type: 'text', text: error.message ?? String(error) }],
      };
    } else {
      result = { isError: false, value, content: tool.output.render(args, value) };
    }
    const decision = await dispatchWaterfall('tools/post-execute', [exec, result], agent, () => ({ kind: 'accept' }));
    let final = result;
    if (decision.kind === 'accept') {
      final = {
        ...result,
        ...(decision.content !== undefined ? { content: decision.content } : {}),
        ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
      };
    } else if (decision.kind === 'block') {
      final = { isError: true, content: decision.feedback };
    }
    return { pre, final, value, error, concluded };
  }

  function command(agent, input) {
    if (typeof input === 'string' && input.startsWith('/')) return commandsService.execute(agent, input);
    return commandsService.execute(agent, `/modulator ${input ?? ''}`.trimEnd());
  }

  const host = {
    ctx: rootCtx,
    services,
    warnings,
    createAgent,
    fireCreated,
    createAndFireAgent,
    disposeAgent,
    preStep,
    turnStopping,
    assemblePrompt,
    preExecute,
    postExecute,
    callTool,
    command,
    setModel(agent, selection) {
      hosts.get(agent).setSelection(selection);
    },
    getModel(agent) {
      return hosts.get(agent).getSelection();
    },
    sectionsFor(agent) {
      return sections.filter(entry => entry.active && (entry.scope === null || entry.scope === agent));
    },
    contextsFor(agent) {
      return contexts.filter(entry => entry.active && (entry.scope === null || entry.scope === agent));
    },
    toolsFor(agent) {
      return toolsService.getAll(agent);
    },
    toolNamesFor(agent) {
      return toolsService.getAll(agent).map(tool => tool.name).sort();
    },
    skills() {
      return skillsService.list();
    },
    commandNames() {
      return [...commands.keys()];
    },
    disposePlugin() {
      for (const dispose of rootEffects.splice(0).reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
    },
    agentListenerCount(event) {
      return (listeners.get(event) ?? []).filter(entry => entry.active && entry.scope === null).length;
    },
    listenerCount(event, agent) {
      return scopedListeners(event, agent).length;
    },
  };

  return host;
}
