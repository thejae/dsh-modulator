// `modulator init`: write a minimal `.modulator/config.json` and print the commands for each installed harness.
// Models never go in that file. `--write-user-config` saves them in the user's own config instead.
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkoutRoot } from '../adapters/dsh/index.mjs';
import { buildOpenCodeAdapterCapabilities } from '../adapters/opencode/index.mjs';
import { RE_MODEL_REFERENCE, isSelfReference, parseWitnessModels, userConfigPath } from '../config/user-config.mjs';
import { checkRuleCapabilities } from '../contracts/index.mjs';
import { detectStacks } from '../packs/detect-stacks.mjs';
import {
  MODULATOR_CONFIG_FILE, MODULATOR_DIR_NAME, loadBundledPacks, loadRepoConfig, validateRepoConfig,
} from '../packs/index.mjs';
import { canonicalizeRepoPath, checkStoreFile, isPathInsideDir, writeFileAtomic } from '../packs/local-files.mjs';
import { chooseWitness, listPiProviders } from './witness-auto.mjs';

const HARNESSES = Object.freeze({ pi: 'Pi', dsh: 'DeepSeek Harness', opencode: 'OpenCode', kilo: 'Kilo Code', claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity CLI', omp: 'omp', cursor: 'Cursor', cline: 'Cline', strix: 'Strix', hermes: 'Hermes Agent' });
const MAX_USER_CONFIG_BYTES = 64 * 1024; // A larger file is ignored.
const sourcePath = (path) => fileURLToPath(new URL(path, import.meta.url));

/** Check the values that `init` prints inside shell commands. */
export function checkInitFlags(flags) {
  if (flags['state-dir'] !== undefined) throw new Error('Invalid option for init: --state-dir');
  if (flags.cwd !== undefined && flags.repo !== undefined) throw new Error('Use either --cwd or --repo');
  for (const name of ['review-model', 'second-look']) {
    if (flags[name] !== undefined && !RE_MODEL_REFERENCE.test(flags[name])) throw new Error(`Expected --${name} <provider/model>`);
  }
  if (flags.witness !== undefined && flags.witness !== 'auto' && !parseWitnessModels(flags.witness)) {
    throw new Error('Expected --witness <provider/model[,provider/model]> with one or two models, --witness self or --witness auto');
  }
  if (flags['write-user-config'] && !['witness', 'second-look', 'review-model'].some((name) => flags[name])) {
    throw new Error('--write-user-config needs --witness, --second-look or --review-model');
  }
}

/** The chosen models under their names in the user's own config. */
function userSettings(flags) {
  return {
    ...(flags['review-model'] && { review_model: flags['review-model'] }),
    ...(flags['second-look'] && { second_look_model: flags['second-look'] }),
    ...(flags.witness && { witness_models: parseWitnessModels(flags.witness) }),
  };
}

/**
 * Work out the change to the user's own config, without writing it. Throws if the harnesses would not read the
 * file or if it cannot be changed safely. Messages never quote the file.
 */
function planUserConfig(settings, root, env) {
  const path = userConfigPath(env);
  if (!path) throw new Error('MODULATOR_USER_CONFIG is empty, which turns the user config off. Unset it or give it a path.');
  // The harnesses ignore a config inside the project, also when a link on the way leads out of it.
  const checkout = checkoutRoot(root);
  for (let at = path; ; at = dirname(at)) {
    if (isPathInsideDir(at, checkout)) throw new Error(`Refused to write the user config inside the project: ${path}`);
    if (dirname(at) === at) break;
  }
  const stat = checkStoreFile(path);
  if (!stat) return { path, status: 'created', settings, text: `${JSON.stringify(settings, null, 2)}\n` };
  if (stat.size > MAX_USER_CONFIG_BYTES) throw new Error(`${path} is too large to be a user config`);
  const previous = readFileSync(path, 'utf8');
  let data;
  try {
    data = JSON.parse(previous);
  } catch {
    throw new Error(`${path} is not valid JSON. Correct it, then run init again.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${path} is not a JSON object. Correct it, then run init again.`);
  const merged = { ...data, ...settings };
  if (JSON.stringify(merged) === JSON.stringify(data)) return { path, status: 'unchanged', settings };
  const backupPath = `${path}.bak`;
  checkStoreFile(backupPath);
  return { path, status: 'updated', settings, text: `${JSON.stringify(merged, null, 2)}\n`, previous, backupPath };
}

const shellQuote = (text) => /^[\w./:@+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** Find a command on PATH without running it. */
function findCommand(name, env) {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const names = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'].map((ext) => name + ext) : [name];
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    for (const file of names.map((entry) => join(dir, entry))) {
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch { /* Not here. */ }
    }
  }
  return null;
}

/** Rules in these stack packs that stop OpenCode 1.x and Kilo Code from starting when the config names the stack. */
function rulesOpenCodeCannotRun(stacks) {
  const capabilities = buildOpenCodeAdapterCapabilities();
  return loadBundledPacks({ stacks, includeUniversal: false }).packs
    .flatMap(({ pack }) => pack.rules)
    .filter((rule) => rule.enabled !== false && !checkRuleCapabilities(rule, capabilities).ok)
    .map((rule) => rule.id);
}

function piBuildArgs(reviewModel, secondLook, witness) {
  return [
    '--modulator-role build',
    reviewModel && `--modulator-review-model ${reviewModel}`,
    secondLook && `--modulator-second-look ${secondLook}`,
    witness && `--modulator-witness ${witness.join(',')}`,
  ].filter(Boolean).join(' ');
}

/** What a build may start in active mode. The witness check replaces a review by the build's own model. */
function describeChecks({ reviewModel, secondLook, witness }) {
  return [
    (reviewModel || !witness) && 'one review', secondLook && 'one second look',
    witness && `one witness check by ${witness.length > 1 ? 'each of the two models' : isSelfReference(witness[0]) ? "the build's own model" : witness[0]}`,
  ].filter(Boolean).join(' and ');
}

function nextSteps(id, { config, reviewModel, secondLook, witness, env }) {
  const task = '"Implement and verify the change"';
  if (id === 'pi') {
    const checks = describeChecks({ reviewModel, secondLook, witness });
    return {
      commands: [
        'pi install git:github.com/PathGuided/modulator',
        `pi ${piBuildArgs(reviewModel, secondLook, witness)}`,
      ],
      note: `Install once. The build role turns on finish checks${config.mode === 'active' ? ` and may start ${checks}, billed by your provider` : ''}.`,
    };
  }
  if (id === 'hermes') {
    return {
      commands: [
        'plugins="${HERMES_HOME:-$HOME/.hermes}/plugins"',
        'mkdir -p "$plugins"',
        `test -e "$plugins/modulator" || ln -s ${shellQuote(sourcePath('../adapters/hermes'))} "$plugins/modulator"`,
        'hermes plugins enable modulator',
        'hermes config set plugins.entries.modulator.settings.role build',
        'hermes gateway stop',
        'hermes',
      ],
      note: 'Set this up once, from a permanent installation. Stopping the gateway applies the role. Hermes asks before it interrupts work in progress. '
        + `Hermes can request another turn after edits${config.mode === 'active' ? ' and may start one review, billed by your provider' : ''}.`,
    };
  }
  if (id === 'dsh') {
    const settings = [
      'MODULATOR_ROLE=build',
      reviewModel && `DSH_MODULATOR_REVIEW_MODEL=${reviewModel}`,
      secondLook && `DSH_MODULATOR_SECOND_LOOK=${secondLook}`,
      witness && `DSH_MODULATOR_WITNESS=${witness.join(',')}`,
    ].filter(Boolean).join(' ');
    const lines = ['- insert:', '    - id: modulator', `      name: ${JSON.stringify(sourcePath('../adapters/dsh/plugin.mjs'))}`];
    return {
      commands: [
        `printf '%s\\n' ${lines.map(shellQuote).join(' ')} > "$HOME/modulator-patch.yml"`,
        `${settings} dsh --profile headless --patch "$HOME/modulator-patch.yml" ${task}`,
      ],
      note: `Create the patch file once. In active mode, a build with changes may start ${describeChecks({ reviewModel, secondLook, witness })}.`
        + ' Each provider bills its requests and receives your changes, messages and any attached spec.'
        // Without a review by the build's own model, that rule has nothing to turn off.
        + (reviewModel || !witness ? ' Set DSH_MODULATOR_DISABLE_RULES=fresh-self-review to skip automatic review and any second look.' : '')
        + (witness?.some((name) => !isSelfReference(name)) ? ' If dsh does not have the witness provider, add DSH_MODULATOR_WITNESS_HOST=pi to use the one in Pi.' : ''),
    };
  }
  if (id === 'opencode' || id === 'kilo') {
    const kilo = id === 'kilo';
    const off = rulesOpenCodeCannotRun(config.stacks ?? []);
    const plugin = pathToFileURL(sourcePath(`../adapters/${id}/plugin.mjs`)).href;
    return {
      commands: [`${off.length ? `${id.toUpperCase()}_MODULATOR_DISABLE_RULES=${off.join(',')} ` : ''}MODULATOR_ROLE=build ${id} run ${task}`],
      note: `First add to ${id}.json: "plugin": [${JSON.stringify(plugin)}].${kilo ? '' : ' OpenCode 2.x: see docs/adapters/opencode-adapter.md.'}${
        off.length ? ` ${kilo ? 'Kilo Code' : 'OpenCode 1.x'} cannot hold a finish, so it needs those stack checks off to start.${kilo ? '' : ' Leave the variable out on 2.x.'}` : ''}`,
    };
  }
  if (id === 'claude' || id === 'codex') {
    const claude = id === 'claude';
    const prefix = claude ? 'CLAUDE_MODULATOR' : 'CODEX_MODULATOR';
    // Each program takes the names of its own models alone. Another provider's model reviews through Pi. The
    // Claude Code adapter runs every provider/model witness through Pi, and `self` with Claude Code.
    const provider = claude ? 'anthropic/' : 'openai/';
    const reviewer = (model) => model.startsWith(provider) ? [id, model.slice(provider.length)] : ['pi', model];
    const [program, model] = reviewModel ? reviewer(reviewModel) : [];
    const witnesses = claude ? witness : null;
    const throughPi = [...new Set([...[reviewModel, secondLook].filter((name) => name && reviewer(name)[0] === 'pi'), ...(witnesses ?? []).filter((name) => !isSelfReference(name))])];
    const settings = [
      program && `${prefix}_REVIEW_CMD=${program} ${prefix}_REVIEW_MODEL=${model}`,
      secondLook && `${prefix}_SECOND_LOOK=${reviewer(secondLook).join(':')}`,
      witnesses && `${prefix}_WITNESS=${witnesses.join(',')}`,
    ].filter(Boolean).map((setting) => `${setting} `).join('');
    const adapter = pathToFileURL(sourcePath(`../adapters/${claude ? 'claude-code' : 'codex'}/index.mjs`)).href;
    const text = claude ? 'JSON.stringify(m.buildClaudeSettingsSnippet({ role: "build" }), null, 2)' : 'm.buildCodexHooks()';
    const print = `import(${JSON.stringify(adapter)}).then(m => console.log(${text}))`;
    return {
      commands: [
        `node -e ${shellQuote(print)} > "$HOME/modulator-${claude ? 'claude.json' : 'codex.toml'}"`,
        claude ? `${settings}claude --settings "$HOME/modulator-claude.json"`
          : `CODEX_MODULATOR_ROLE=build ${settings}codex -c "hooks=$(cat "$HOME/modulator-codex.toml")"`,
      ],
      note: 'Create the settings file once. It adds hooks for the sessions you start with it. '
        + (claude ? '' : 'Codex asks you to trust them at the first start. Trust them before you use codex exec, which skips untrusted hooks without a message. ')
        + (!settings ? `Reviews are off. Add ${claude ? '--review-model, --second-look or --witness' : '--review-model or --second-look'} to let a model check each build.`
          : config.mode === 'active' ? 'Each check by a model is billed by its provider, which receives your changes and messages.'
            : `Checks by a model do not run in ${config.mode} mode.`)
        + (throughPi.length && !findCommand('pi', env) ? ` ${throughPi.join(' and ')} would run through Pi, which is not on PATH, so install Pi first.` : ''),
    };
  }
  if (id === 'agy') {
    const adapter = pathToFileURL(sourcePath('../adapters/agy/index.mjs')).href;
    const write = `import(${JSON.stringify(adapter)}).then(m => m.writeAgyPlugin(process.argv[1]))`;
    return {
      commands: [`node -e ${shellQuote(write)} "$HOME/.gemini/config/plugins/modulator"`, 'AGY_MODULATOR_ROLE=build agy'],
      note: 'Run the first command once. It adds an agy plugin, which runs in every agy session. Without the variable, a session gets only '
        + 'the safety and recovery rules. "agy plugin disable modulator" turns the plugin off. '
        + 'The Antigravity CLI has no model review through Modulator.',
    };
  }
  if (id === 'omp') {
    return {
      commands: [`OMP_MODULATOR_ROLE=build omp -e ${shellQuote(sourcePath('../adapters/omp/extension.mjs'))}`],
      note: 'The extension runs in this session only. It needs Node.js 22.19 or later as "node", or its path in OMP_MODULATOR_NODE. '
        + 'omp has no model review through Modulator.',
    };
  }
  if (id === 'cursor') {
    const adapter = pathToFileURL(sourcePath('../adapters/cursor/index.mjs')).href;
    const write = `import(${JSON.stringify(adapter)}).then(m => m.writeCursorHooks(process.argv[1]))`;
    return {
      commands: [`node -e ${shellQuote(write)} "$PWD/.cursor/hooks.json"`],
      note: 'Run this once in the project folder, then start Cursor or its CLI there. It adds hooks with the path of this installation, '
        + 'so do not commit them. The print mode of the CLI (-p) does not hold a finish. Cursor has no model review through Modulator.',
    };
  }
  if (id === 'cline') {
    const adapter = pathToFileURL(sourcePath('../adapters/cline/index.mjs')).href;
    const write = `import(${JSON.stringify(adapter)}).then(m => m.writeClinePlugin(process.argv[1]))`;
    return {
      commands: [`node -e ${shellQuote(write)} "$PWD"`, 'CLINE_MODULATOR_ROLE=build cline'],
      note: 'Run the first command once in the project folder. It writes a plugin file with the path of this installation, so do not commit it. '
        + 'Only the Cline CLI runs plugins, not the editor extensions. Cline has no model review through Modulator.',
    };
  }
  if (id === 'strix') {
    return {
      commands: [`STRIX_MODULATOR_ROLE=build uv run --no-project --python '>=3.12' --with strix-agent==1.8.1 python ${shellQuote(sourcePath('../adapters/strix/launch.py'))} --target .`],
      note: 'Run it in the project folder, in place of `strix --target .`; every option of `strix` works. It needs uv, and starts the tested version of Strix in an environment of its own. '
        + 'Only a scan of a local folder has rules. Strix has no model review through Modulator.',
    };
  }
  const harness = findCommand('modulator-harness', env) ? 'modulator-harness' : `node ${shellQuote(sourcePath('./harness.mjs'))}`;
  const mode = config.mode === 'active' ? '' : ` --mode ${config.mode}`; // The harness does not read the mode in the config.
  return {
    commands: [
      `${harness} build ../spec.md${mode}${reviewModel ? ` --review-model ${reviewModel}` : ''}${secondLook ? ` --second-look ${secondLook}` : ''}${witness ? ` --witness ${witness.join(',')}` : ''}`,
      `${harness} review main..HEAD${mode}`,
    ],
    note: 'Unattended, experimental, and uses your Pi models. A build needs a clean checkout, so commit .modulator/config.json first.',
  };
}

export async function cmdInit(flags, io, env = process.env) {
  const root = resolve(flags.cwd ?? flags.repo ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Project directory does not exist: ${root}`);
  const configPath = join(root, MODULATOR_DIR_NAME, MODULATOR_CONFIG_FILE);
  if (!isPathInsideDir(configPath, root)) throw new Error(`Refused to write outside the project: ${configPath}`);

  const stacks = detectStacks(root);
  const generated = {
    schema_version: 'pathguided-modulator-config/v2',
    // An empty list would turn automatic detection off for a stack that is added later.
    ...(stacks.length ? { stacks: stacks.map(({ stack }) => stack) } : {}),
    mode: flags.mode ?? 'active',
  };
  const check = validateRepoConfig(generated);
  if (!check.ok) throw new Error(`Generated config is invalid: ${check.errors.join('; ')}`);
  const text = `${JSON.stringify(generated, null, 2)}\n`;

  const exists = Boolean(checkStoreFile(configPath));
  const unchanged = exists && readFileSync(configPath, 'utf8') === text;
  const dryRun = Boolean(flags['dry-run']);
  const found = Object.keys(HARNESSES).map((id) => ({
    id, name: HARNESSES[id], path: findCommand(id, env) ?? (id === 'cursor' ? findCommand('cursor-agent', env) : null), // The app or its CLI.
  })).filter(({ path }) => path);
  const auto = flags.witness === 'auto' ? await chooseWitness({ env, harnesses: found.map(({ id }) => id) }) : null;
  const settings = userSettings(auto ? { ...flags, witness: auto.model } : flags);
  const witness = settings.witness_models;
  // Someone who adds a witness to a project that is already set up wants to keep its config.
  const wantsModels = witness || flags['write-user-config'];
  const own = exists && !unchanged && !flags.force && !flags.mode && wantsModels ? loadRepoConfig(root).config : null;
  const config = own ? { ...own, mode: own.mode ?? 'active' } : generated;
  if (exists && !unchanged && !own && !flags.force && !dryRun) {
    const error = `Refusing to overwrite ${configPath}. Use --dry-run to see the new config or --force to replace it.`;
    if (flags.json) io.stdout(`${JSON.stringify({ ok: false, status: 'refused', config_path: configPath, error }, null, 2)}\n`);
    else io.stderr(`${error}\n`);
    return 1;
  }
  // Before the first write, so that a user config that cannot be changed leaves the project as it was.
  const userConfig = flags['write-user-config'] ? planUserConfig(settings, root, env) : null;
  const dropped = unchanged || own ? [] : Object.keys(loadRepoConfig(root).config ?? {}).filter((key) => !Object.hasOwn(generated, key));
  const status = own ? 'kept' : unchanged ? 'unchanged' : dryRun ? 'preview' : exists ? 'replaced' : 'created';
  if (status === 'created' || status === 'replaced') writeFileAtomic(configPath, text);
  if (userConfig?.text && !dryRun) {
    if (userConfig.previous !== undefined) writeFileAtomic(userConfig.backupPath, userConfig.previous);
    writeFileAtomic(userConfig.path, userConfig.text);
  }

  const reviewModel = flags['review-model'];
  const secondLook = flags['second-look'];
  const hasPi = found.some(({ id }) => id === 'pi');
  const reviewsWithoutPi = found.some(({ id }) => ['dsh', 'claude', 'codex'].includes(id));
  if (hasPi) found.push({ id: 'modulator-harness', name: 'modulator-harness', path: sourcePath('./harness.mjs') });
  const harnesses = found.map((harness) => ({ ...harness, ...nextSteps(harness.id, { config, reviewModel, secondLook, witness, env }) }));
  const providers = hasPi ? listPiProviders(env) : [];

  const notes = [];
  if (dropped.length) notes.push(`${dryRun ? 'Replacing the config would remove' : 'Removed'} these settings: ${dropped.join(', ')}.`);
  if (stacks.length && !own) notes.push('The stacks list replaces automatic detection. Run "modulator init --force" after you add a stack.');
  const checkout = checkoutRoot(root);
  if (canonicalizeRepoPath(checkout) !== canonicalizeRepoPath(root)) {
    notes.push(`dsh, Hermes, OpenCode, Kilo Code, Claude Code, Codex, the Antigravity CLI, omp, Cursor, Cline and Strix read the config at the checkout root, ${checkout}.`);
  }
  if (witness) {
    if (!hasPi) notes.push('Pi is not on PATH. Install it before running the Pi witness command.');
    for (const { id, name } of found) {
      if (['opencode', 'kilo', 'codex', 'agy', 'omp', 'cursor', 'cline', 'strix'].includes(id)) notes.push(`${name} has no witness check, so its command leaves the models out.`);
    }
    if (hasPi) notes.push('modulator-harness does not read the user config. Pass --witness or set MODULATOR_WITNESS for each build.');
    notes.push('Witness models saved in the user config also run, and are billed, in dsh and Claude Code builds. DSH_MODULATOR_WITNESS="" and CLAUDE_MODULATOR_WITNESS="" turn them off there.');
    if (config.mode !== 'active') notes.push(`The witness check does not run in ${config.mode} mode.`);
    notes.push('Each witness provider bills its requests and receives the task, your messages, your changes and the files its model reads. The model can run shell commands in a copy of the project, which is not a sandbox.');
  }
  if (secondLook) {
    if (hasPi) {
      notes.push('In active mode, a build can ask for one second look, after its review or before a witness check that replaces it. Its provider bills the request and receives the task and changes. For every Pi session, set second_look_model in ~/.config/modulator/config.json.');
    } else if (!reviewsWithoutPi) {
      notes.push('Pi, dsh, Claude Code and Codex are not on PATH, so no command uses --second-look.');
    }
  }
  if (reviewModel) {
    if (hasPi) {
      notes.push('The project config cannot store a review model. Pass the flag, or set review_model in ~/.config/modulator/config.json for every Pi session. Its provider bills the review and receives your code changes, spec and messages.');
    } else if (!reviewsWithoutPi) {
      notes.push(`Pi, dsh, Claude Code and Codex are not on PATH, so no command uses ${reviewModel}.`);
    }
  } else if (!secondLook && !witness && providers.length > 1) {
    const names = `${providers.slice(0, 4).join(', ')}${providers.length > 4 ? ', ...' : ''}`;
    notes.push(`Pi has ${providers.length} providers (${names}). For a review by another model, add --modulator-review-model <provider/model>. Its provider bills the review and receives your code changes, spec and messages. To let another model test the finished build, run init with --witness auto or --witness <provider/model>.`);
  }

  // Loads the extension from this checkout, so it also works before `pi install`.
  const witnessCommand = witness
    && `pi -e ${shellQuote(sourcePath('../../extensions/modulator.ts'))} ${piBuildArgs(reviewModel, secondLook, witness)}`;
  const userPath = userConfig?.path ?? userConfigPath(env);
  const userStatus = userConfig && (dryRun && userConfig.text ? 'preview' : userConfig.status);

  if (flags.json) {
    io.stdout(`${JSON.stringify({
      ok: true, status, dry_run: dryRun, repo_path: root, config_path: configPath, config,
      detected_stacks: stacks, harnesses, pi_providers: providers, review_model: reviewModel ?? null, second_look: secondLook ?? null,
      witness: witness ? { models: witness, command: witnessCommand } : null,
      witness_auto: auto,
      user_config: witness || userConfig ? {
        path: userPath, status: userStatus ?? 'not_written', settings, backup_path: (!dryRun && userConfig?.backupPath) || null,
      } : null,
      notes,
    }, null, 2)}\n`);
    return 0;
  }
  const title = {
    created: `Created ${configPath}`,
    replaced: `Replaced ${configPath}`,
    unchanged: `${configPath} is up to date`,
    kept: `Kept ${configPath} as it is`,
    preview: `Dry run. ${exists ? 'With --force, init would replace' : 'Init would create'} ${configPath}:\n${text.trimEnd()}`,
  }[status];
  const snippet = JSON.stringify(settings);
  const saved = userConfig ? {
    created: [`Created ${userPath} with ${snippet}`],
    updated: [`Updated ${userPath} with ${snippet}`, `  # The previous version is in ${userConfig.backupPath}.`],
    unchanged: [`${userPath} already has ${snippet}`],
    preview: [`Dry run. Init would ${userConfig.previous === undefined ? 'create' : 'update'} ${userPath} with ${snippet}`],
  }[userStatus].concat(
    `  # Every ${witness ? 'Pi, dsh and Claude Code' : 'Pi'} build uses these models without a flag. Flags and environment variables come first.`,
    witness && (reviewModel || secondLook) ? '  # Only Pi reads the review and second-look models there.' : [],
  ) : [];
  const setup = witness ? [
    '', `Witness check (${witness.every(isSelfReference) ? "a new session of the build's own model" : 'another model'} tries to break the finished build with probes that Modulator runs again)`,
    ...(auto ? [`  # --witness auto chose ${auto.model}. ${auto.reason}`] : []),
    '  # For one Pi session, without installing:', `  ${witnessCommand}`,
    ...(userConfig ? [] : userPath
      ? [`  # For every Pi, dsh and Claude Code build, add this to ${userPath}, or run init again with --write-user-config:`, `  ${snippet}`]
      : ['  # MODULATOR_USER_CONFIG is empty, so no harness reads a user config. Unset it to save the models there.']),
  ] : [];
  const cli = findCommand('modulator', env) ? 'modulator' : `node ${shellQuote(sourcePath('./modulator.mjs'))}`;
  io.stdout([
    title,
    `Stacks: ${stacks.map(({ stack, file }) => `${stack} (${file})`).join(', ') || 'none found, so the general rules apply'}`,
    `Mode:   ${config.mode}`,
    ...harnesses.flatMap(({ name, commands, note }) => ['', name, ...commands.map((command) => `  ${command}`), `  # ${note}`]),
    ...(harnesses.length ? [] : ['', 'No harness found on PATH (looked for pi, dsh, opencode, kilo, claude, codex, agy, omp, cursor, cline, strix, hermes). Install one, then run init again.']),
    ...setup,
    ...(saved.length ? ['', ...saved] : []),
    ...(notes.length ? ['', ...notes.map((note) => `Note: ${note}`)] : []),
    '',
    `After a session, run: ${cli} summary`,
    '',
  ].join('\n'));
  return 0;
}
