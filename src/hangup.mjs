/**
 * Whether SIGHUP should stop an unattended run. Call the run's cancel function
 * if true; otherwise ignore the signal and keep enforcing the time limit.
 *
 * Node restores the default SIGHUP action at startup, so `nohup` does not
 * protect a Node process, and nothing records that it was used. But `nohup`
 * redirects output away from the terminal, and a run that another process
 * launched without a terminal has none to begin with.
 * Windows ends the process shortly after the console closes, whatever the
 * handler does. Read this at startup: a closed terminal is no longer a TTY.
 */
export const hangupStopsRun = process.platform === 'win32' ||
  Boolean(process.stdout.isTTY || process.stderr.isTTY);
