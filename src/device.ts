// Talk to Strudel Max for Live devices running in Live. Each device's node.script runs a small
// HTTP server on 127.0.0.1 (m4l/node/control-server.mjs) and lists itself, with its port and a
// token, in REGISTRY_DIR. Every command gets the device's answer or a clear error.
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Same folder as control-server.mjs writes to (STRUDEL_DEVICES_DIR overrides it, for tests). */
export const REGISTRY_DIR = process.env.STRUDEL_DEVICES_DIR
  || join(homedir(), 'Library/Application Support/Strudel4Live/devices');

export interface DeviceInfo {
  id: string;
  port: number;
  token: string;
  pid: number;
  /** Name of the track the device is on. */
  track?: string;
  trackPath?: string;
  /** The device's Remote switch: commands are refused while it's off. */
  remote?: boolean;
  parts?: string[];
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Devices in the registry whose process is still running (stale entries are removed). */
export async function listDevices(dir = REGISTRY_DIR): Promise<DeviceInfo[]> {
  let files: string[];
  try { files = (await readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out: DeviceInfo[] = [];
  for (const f of files) {
    try {
      const d = JSON.parse(await readFile(join(dir, f), 'utf8')) as DeviceInfo;
      if (!d.port || !d.token) continue;
      if (d.pid && !alive(d.pid)) { await rm(join(dir, f), { force: true }); continue; }
      out.push(d);
    } catch { /* being written, or not ours */ }
  }
  return out.sort((a, b) => String(a.track ?? '').localeCompare(String(b.track ?? '')));
}

const describe = (d: DeviceInfo) => `"${d.track ?? '?'}"${d.remote === false ? ' (Remote off)' : ''}`;

/** The device on track `track` (case-insensitive), or the only one when `track` is omitted. */
export async function findDevice(track?: string, dir = REGISTRY_DIR): Promise<DeviceInfo> {
  const all = await listDevices(dir);
  if (!all.length) {
    throw new Error('No Strudel4Live device is running with Remote enabled. Add the device to a MIDI track and turn on Remote in Setup.');
  }
  if (track) {
    const d = all.find((x) => String(x.track ?? '').toLowerCase() === track.trim().toLowerCase());
    if (!d) throw new Error(`No Strudel4Live device on a track called "${track}". Devices are on: ${all.map(describe).join(', ')}`);
    return d;
  }
  if (all.length > 1) throw new Error(`There are ${all.length} Strudel4Live devices; say which track: ${all.map(describe).join(', ')}`);
  return all[0];
}

/** Run a command in a device and return its result; throws the device's error message. */
export async function deviceCommand(d: DeviceInfo, command: string, args: unknown[] = [], timeoutMs = 90000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${d.port}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ command, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e: any) {
    throw new Error(`Couldn't reach the Strudel4Live device on ${describe(d)}: ${e?.cause?.code ?? e?.message ?? e}`);
  }
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.result;
}

/**
 * Render the whole song and wait for it. The device renders in the background (so Live keeps
 * running) and reports progress in its status; this polls until it's done or `waitMs` passes,
 * then returns the result, or where the render has got to.
 */
export async function renderAndWait(d: DeviceInfo, target: 'session' | 'arrangement' | 'both' = 'both', waitMs = 240000, pollMs = 1000): Promise<any> {
  // Older devices treat "render" as a destructive replace, regardless of arguments.
  const status = await deviceCommand(d, 'status');
  if (status.renderMode !== 'append') throw new Error('This device does not support safe append. Update the Max for Live device before rendering.');
  await deviceCommand(d, 'render', [target]);
  const until = Date.now() + waitMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    const r = (await deviceCommand(d, 'status')).render;
    if (!r) throw new Error('This device build renders in one go: reload the Strudel4Live device to get the new one');
    if (!r.running) {
      if (r.error) throw new Error(`Render failed: ${r.error}`);
      return { ...r.result, seconds: (r.finishedAt - r.startedAt) / 1000 };
    }
    if (Date.now() > until) {
      return { stillRendering: true, phase: r.phase, done: r.done, total: r.total, note: 'device_status shows when it finishes' };
    }
  }
}
