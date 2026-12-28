// The commands of the spec workflow, as the user types them in each host.
// Pure Node >=22.19 ESM, zero external dependencies.

export const WORKFLOW_COMMANDS = Object.freeze(['spec', 'build', 'review']);

// `/skill:modulator-build`, `/modulator:build`, `/modulator-build`, `/modulator build` and `$modulator-build`.
const RE_COMMAND = /^\s*(?:\/skill:modulator-|[/$]modulator[:\- ])(spec|build|review)(?![\w-])[ \t]*([^\n]*)/;
const RE_MARKDOWN_PATH = /(?:^|\s)(?:"([^"]+\.md)"|'([^']+\.md)'|@?(\S+\.md))(?=\s|$)/i;

/** The Markdown file that the arguments name, or null. */
export function readSpecPath(args) {
  const match = RE_MARKDOWN_PATH.exec(args ?? '');
  return match ? match[1] ?? match[2] ?? match[3] : null;
}

/**
 * Read a workflow command at the start of a prompt. Returns `{ command, args, specPath }`, or null.
 * Text that only mentions a command is not one.
 */
export function parseWorkflowCommand(prompt) {
  const match = typeof prompt === 'string' ? RE_COMMAND.exec(prompt) : null;
  if (!match) return null;
  const args = match[2].trim();
  return { command: match[1], args, specPath: match[1] === 'spec' ? null : readSpecPath(args) };
}
