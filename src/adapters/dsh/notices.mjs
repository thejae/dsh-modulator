// Lines for the user of DeepSeek Harness: in the browser page of the web profile, otherwise on stderr.
// They go straight to the page over a route of the host's web server. They are never a message, a tool
// result or an entry of the session log, so the model cannot receive them.
// Pure Node >=22.19 ESM, zero external dependencies.

/** The browser half (`client.js`) reads this path. */
export const NOTICE_PATH = '/modulator/events';
const KEPT_LINES = 3;
const KEPT_SESSIONS = 100;

export function createNotices(ctx) {
  const lines = new Map(); // Session ID to its last lines. A page that connects later gets them too.
  const pages = new Set();
  let hasWeb = false;

  const send = (page, session) => page.write(`data: ${JSON.stringify({ session, lines: lines.get(session) })}\n\n`);

  function serve(request, response, peer) {
    // Lines name files and commands of the project, so a guest of a shared session does not get them.
    if (peer?.principal?.kind !== 'owner') {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    response.write(': connected\n\n');
    pages.add(response);
    response.on('close', () => pages.delete(response));
    peer.signal?.addEventListener('abort', () => response.end(), { once: true });
    for (const session of lines.keys()) send(response, session);
  }

  function keep(session, text) {
    const kept = [...(lines.get(session) ?? []), text].slice(-KEPT_LINES);
    lines.delete(session);
    lines.set(session, kept);
    if (lines.size > KEPT_SESSIONS) lines.delete(lines.keys().next().value);
    for (const page of pages) send(page, session);
  }

  // A raw stdin means that a terminal UI draws the screen, and stderr would write over it.
  const terminalIsDrawn = () => process.stderr.isTTY && process.stdin.isRaw;

  // The web server is absent in headless mode, and can start after this plugin.
  ctx?.inject?.(['webServer'], (web) => {
    web.effect(() => {
      const remove = web.webServer.register({ kind: 'exact', path: NOTICE_PATH, handler: serve });
      hasWeb = true;
      return () => {
        hasWeb = false;
        for (const page of pages) page.end();
        remove();
      };
    });
  });

  return {
    /** Whether a browser page can show a line that is sent now. */
    get hasWeb() { return hasWeb; },
    /** One activity line. The terminal gets it when no page is connected. */
    show(session, line) {
      if (hasWeb) keep(session, line);
      if (pages.size === 0 && !terminalIsDrawn()) process.stderr.write(`${line}\n`);
    },
    /** A warning. It always goes to the terminal, and also to the page of its session. */
    warn(message, session = null) {
      if (terminalIsDrawn()) ctx.logger?.warn('%s', message);
      else process.stderr.write(`modulator: ${message}\n`);
      if (hasWeb && session) keep(session, `Modulator: ${message}`);
    },
  };
}
