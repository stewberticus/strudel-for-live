// Remote control for one Strudel4Live device: a small HTTP server on 127.0.0.1 that the MCP server
// (or any local tool) uses to send code, assign parts and render. Every request gets an answer:
// the command's result, or an error saying why (unknown part, Remote off, bad code...).
//
// Discovery: each device writes ~/Library/Application Support/Strudel4Live/devices/<id>.json with its
// port, a random token and its track, and removes it when it stops. Clients read that folder.
//
// Security: code runs with Live's privileges. The port is random and bound to 127.0.0.1, every
// request needs the token (the file is readable by this user only), and requests from web pages
// (they carry an Origin header) are refused. The device also refuses everything while its Remote
// switch is off. The device only starts this listener when the user enables Remote.
//
// No Max here: the device's node.script passes `forward` (hands a command to the v8 engine).
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const REGISTRY_DIR = process.env.STRUDEL_DEVICES_DIR
  || join(homedir(), 'Library/Application Support/Strudel4Live/devices');
const MAX_BODY = 4 * 1024 * 1024;

/** The device sends its latest settings on startup, on a switch change and on edits.
 * Close immediately on opt-out, even if a previous listen() hasn't resolved yet. */
export function remoteSwitch({ forward, log = () => {}, ...options }) {
  let active;
  return async (info) => {
    if (info.remote !== true) {
      active?.server?.close();
      active = undefined;
      return;
    }
    if (active) {
      active.info = info;
      active.server?.setInfo(info);
      return;
    }
    const session = { info };
    active = session;
    try {
      const server = await startControlServer({
        ...options, log,
        forward: (...args) => {
          if (active !== session) throw new Error('Remote control is off');
          return forward(...args);
        },
      });
      if (active !== session) { server.close(); return; }
      session.server = server;
      server.setInfo(session.info);
      log('control server', server.port, server.file);
    } catch (e) {
      if (active === session) active = undefined;
      log('control server failed', e?.stack ?? e);
    }
  };
}

/**
 * Start the server. `forward(command, args)` runs a command in the device and resolves with its
 * result (or rejects with an Error). Commands run one at a time, in the order they arrive.
 * Returns { port, token, id, setInfo(info), close() }.
 */
export async function startControlServer({ forward, dir = REGISTRY_DIR, timeoutMs = 60000, log = () => {} }) {
  const id = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const token = randomBytes(24).toString('hex');
  let info = {};
  let queue = Promise.resolve();

  const run = (command, args) => {
    const job = queue.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The device didn't answer "${command}" within ${timeoutMs / 1000} s`)), timeoutMs);
      Promise.resolve().then(() => forward(command, args)).then(resolve, reject).finally(() => clearTimeout(timer));
    }));
    queue = job.catch(() => {});
    return job;
  };

  const server = createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin) return send(403, { error: 'Requests from web pages are not accepted' });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'Missing or wrong token' });
    if (req.method === 'GET' && req.url === '/info') return send(200, { id, ...info });
    if (req.method !== 'POST' || req.url !== '/command') return send(404, { error: 'Use POST /command or GET /info' });
    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { send(413, { error: 'Request too large' }); req.destroy(); } else body += c;
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let msg;
      try { msg = JSON.parse(body); } catch { return send(400, { error: 'Body must be JSON: {"command": ..., "args": [...]}' }); }
      if (typeof msg?.command !== 'string') return send(400, { error: 'Missing "command"' });
      try {
        send(200, { result: await run(msg.command, Array.isArray(msg.args) ? msg.args : []) });
      } catch (e) {
        send(200, { error: String(e?.message ?? e) });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const file = join(dir, `${id}.json`);

  const write = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ id, port, token, pid: process.pid, ...info }, null, 1), { mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (e) { log('registry write failed', e?.stack ?? e); }
  };
  write();

  const close = () => {
    try { rmSync(file, { force: true }); } catch { /* exiting */ }
    server.close();
  };
  return {
    id, port, token, file, close,
    /** Update what the registry says about this device (track name, Remote on/off, ...). */
    setInfo(next) { info = { ...info, ...next }; write(); },
  };
}
