// The spec workflow commands and the lines for the user, for OpenCode 1.x, OpenCode 2.x and Kilo Code.
// The plugin registers the commands itself, so the user installs one thing.
// Pure Node >=22.19 ESM, zero external dependencies.

import { WORKFLOW_COMMANDS } from '../../workflow/commands.mjs';
import { readSpecSkill } from '../../workflow/spec-skills.mjs';
import { activityLine } from '../activity-line.mjs';

const TOAST_MS = 5000;
const MAX_TOAST_LINES = 5;
const command = (step) => `/modulator-${step}`;

/** The commands as `{ step, name, description, template }`. OpenCode adds what the user typed after the template. */
export function readWorkflowCommands({ name: hostName, tools }) {
  return WORKFLOW_COMMANDS.map((step) => {
    const { name, description, body } = readSpecSkill(step, { hostName, command, tools: { find: 'glob', oldText: 'oldString', ...tools } });
    return { step, name, description, template: body.trim() };
  });
}

/**
 * What the plugin does and says when a session starts or runs a command. `show` displays a line to the user only.
 * Nothing is shown in silent mode, or when the user turned the lines off.
 */
export function createWorkflow({ host, runtime, show }) {
  const { controller } = runtime;
  const isShown = runtime.mode === 'active' && runtime.notices === 'on';
  const say = (text, sessionID) => { if (isShown) show(activityLine(text), sessionID); };
  const holdsFinish = runtime.adapter.getCapabilities().capabilities.refuse_finish;
  const used = new Map(); // Session to the last command that it ran.
  let hasCommands = false;
  if (isShown) {
    controller.onActivity(show);
    controller.onUncheckedEdit((sessionID) => {
      if (hasCommands) say(`${holdsFinish ? 'checks' : 'build reminders'} are off. Use ${command('build')} to turn them on`, sessionID);
    });
  }
  return {
    commands: readWorkflowCommands(host),
    /** The build command belongs to Modulator, so the lines can name the commands. */
    registered() {
      hasCommands = true;
    },
    /** A new session of the user got its first message. */
    started(sessionID) {
      const step = used.get(sessionID);
      if (step !== 'build') say(hasCommands && !step ? `on. Start with ${command('spec')} <goal>` : 'on', sessionID);
    },
    /** The user ran one of the commands. Only the build command changes the session. */
    run(step, sessionID) {
      used.set(sessionID, step);
      if (step !== 'build') return;
      controller.startBuild(sessionID);
      say(holdsFinish ? 'checks are on. Open checks can hold a finish'
        : `build reminders are on. This version of ${host.name} cannot hold a finish`, sessionID);
    },
  };
}

/** Show lines as toasts. A new toast replaces the one on the screen, so it repeats the lines that are still new. */
export function createToastLines(showToast, now = Date.now) {
  let shown = [];
  return (text, duration = TOAST_MS) => {
    const time = now();
    shown = [...shown.filter(({ until }) => until > time), { text, until: time + duration }].slice(-MAX_TOAST_LINES);
    const message = shown.map((line) => line.text).join('\n');
    showToast({ message, variant: 'info', duration: Math.max(...shown.map(({ until }) => until - time)) });
  };
}
