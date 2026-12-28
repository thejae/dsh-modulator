// The environment variables of Modulator, shared by every adapter and the CLI. Nobody has to set one. A setting
// belongs in the user config, the project's config or an option of a command. A variable is right only where
// another program owns the command line, or where a sandbox or test must keep apart from the user's files:
// - `MODULATOR_ROLE` and `MODULATOR_MODE` choose for one session.
// - `MODULATOR_STATE_DIR` and `MODULATOR_USER_CONFIG` name another folder or file. An empty config means none.
// `MODULATOR_REVIEW_DEPTH` is not a setting: Modulator sets it for the agents that it starts itself, so that a
// review never starts another one.
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function parseCommaList(raw) {
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

/** Read a stack flag or option. `none` loads no stack; an empty value makes no choice, so detection applies. */
export function parseStackChoice(raw) {
  const names = parseCommaList(raw);
  if (names.length === 0) return null;
  return names.length === 1 && names[0].toLowerCase() === 'none' ? [] : names;
}

/**
 * Refuse variables that point Git at another repository. A Git hook can export absolute paths into the
 * caller's repository, and they override the working directory of every Git command, also in isolated copies.
 */
export function checkGitEnvironment(env = process.env) {
  const override = Object.keys(env).find(key =>
    /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE)$/i.test(key));
  if (override) throw new Error(`Unset ${override} first, so that Git uses the intended checkout.`);
}

// Git normally gets the environment of this process. A session that runs next to the user's own, such as
// an isolated review, cannot change that environment, so its folder gets an environment of its own.
const isolated = new Set();

function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Give Git commands in or below `folder` the environment `env`. Returns a function that ends this. */
export function isolateGitEnv(folder, env) {
  const entry = { folder: realPath(folder), env };
  isolated.add(entry);
  return () => { isolated.delete(entry); };
}

/** The environment for a Git command that runs in `cwd`. */
export function gitEnv(cwd) {
  if (isolated.size === 0) return process.env;
  const path = realPath(cwd);
  for (const { folder, env } of isolated) {
    const inside = relative(folder, path);
    if (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) return env;
  }
  return process.env;
}
