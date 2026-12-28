// Locate the installed Pi packages so callers can use Pi's libraries
// (model runtime, settings) without a runtime npm dependency.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { requirePiVersion } from './pi-version.mjs';

const IDLE_TIMEOUT_MS = 300_000;

function packageImportEntry(pkgDir) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const exp = pkg.exports?.['.'];
  const rel = typeof exp === 'string' ? exp : (exp?.import ?? exp?.default ?? pkg.main ?? 'index.js');
  return pathToFileURL(join(pkgDir, rel)).href;
}

function findHostPiRoot() {
  const candidates = [];
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const piBins = execFileSync(cmd, [process.platform === 'win32' ? '$PATH:pi' : 'pi'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split(/\r?\n/);
    for (const piBin of piBins) {
      let dir = dirname(realpathSync(piBin));
      for (let i = 0; i < 6; i += 1) {
        candidates.push(dir);
        if (process.platform === 'win32') candidates.push(join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent'));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch {
    // pi not on PATH; fall back to npm root -g
  }
  try {
    const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    const globalRoot = process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd root -g'], { ...options, cwd: dirname(process.execPath) }).trim()
      : execFileSync('npm', ['root', '-g'], options).trim();
    if (globalRoot) candidates.push(join(globalRoot, '@earendil-works', 'pi-coding-agent'));
  } catch {
    // npm unavailable
  }
  if (process.platform === 'win32') {
    const { NPM_CONFIG_PREFIX, APPDATA } = process.env;
    for (const prefix of [NPM_CONFIG_PREFIX, APPDATA && join(APPDATA, 'npm')]) {
      if (prefix) candidates.push(join(prefix, 'node_modules', '@earendil-works', 'pi-coding-agent'));
    }
  }
  for (const dir of candidates) {
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg.name === '@earendil-works/pi-coding-agent') return dir;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Pi's packages, for a command that runs Pi's library in its own process. Requests go through the proxy
 * that a `pi` program would use.
 */
export async function loadHostPi() {
  const { entry, ...pi } = await importPi();
  requirePiVersion(pi.piAgent.VERSION);
  useProxy(entry, pi.piAgent);
  return pi;
}

// `pi` does this in its main program, which a user of its library does not run. Pi's own undici must do it:
// Node.js has no proxy support for `fetch` that a running process can turn on in all supported versions.
function useProxy(entry, piAgent) {
  const { env } = process;
  const setting = piAgent.SettingsManager.create(homedir(), undefined, { projectTrusted: false }).getGlobalSettings().httpProxy?.trim();
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY ?? setting;
  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY ?? setting;
  if (!httpProxy && !httpsProxy) return;
  const undici = createRequire(entry)('undici');
  // An idle limit as in `pi`. The agent reads NO_PROXY itself.
  undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({
    httpProxy, httpsProxy, allowH2: false, proxyTunnel: true, bodyTimeout: IDLE_TIMEOUT_MS, headersTimeout: IDLE_TIMEOUT_MS,
  }));
  undici.install(); // `fetch` and its dispatcher must come from the same undici.
}

async function importPi() {
  try {
    const [piAgent, piAi] = await Promise.all([
      import('@earendil-works/pi-coding-agent'),
      import('@earendil-works/pi-ai'),
    ]);
    return { piAgent, piAi, entry: import.meta.resolve('@earendil-works/pi-coding-agent') };
  } catch {
    const piRoot = findHostPiRoot();
    if (!piRoot) {
      throw new Error(
        'Could not locate @earendil-works/pi-coding-agent. Install Pi globally (`npm i -g @earendil-works/pi-coding-agent`) and retry.',
      );
    }
    const piAiDir = [
      join(piRoot, 'node_modules', '@earendil-works', 'pi-ai'),
      join(piRoot, '..', 'pi-ai'),
    ].find((d) => existsSync(join(d, 'package.json')));
    if (!piAiDir) {
      throw new Error(`Found Pi at ${piRoot} but could not locate @earendil-works/pi-ai.`);
    }
    const entry = packageImportEntry(piRoot);
    const [piAgent, piAi] = await Promise.all([
      import(entry),
      import(packageImportEntry(piAiDir)),
    ]);
    return { piAgent, piAi, entry };
  }
}
