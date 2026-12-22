// Remote control of the Max for Live device: the control server (runs in the device's
// node.script) and the client the MCP server uses. No Live or Max needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { remoteSwitch, startControlServer } from '../m4l/node/control-server.mjs';
import { deviceCommand, findDevice, listDevices, renderAndWait } from '../dist/device.js';

test('control server: registry entry, commands, errors, and auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel-reg-'));
  const seen = [];
  const server = await startControlServer({
    dir,
    forward: async (command, args) => {
      seen.push([command, args]);
      if (command === 'assign') throw new Error('No part called "x"');
      return { echo: args };
    },
  });
  try {
    server.setInfo({ track: 'Drums', remote: true, parts: ['drums'] });
    const entry = JSON.parse(readFileSync(server.file, 'utf8'));
    assert.equal(entry.port, server.port);
    assert.equal(entry.track, 'Drums');
    assert.equal(statSync(server.file).mode & 0o777, 0o600, 'only this user can read the token');

    const [d] = await listDevices(dir);
    assert.equal(d.track, 'Drums');
    assert.equal((await findDevice('drums', dir)).id, d.id, 'track names match case-insensitively');
    await assert.rejects(findDevice('Bass', dir), /No Strudel4Live device on a track called "Bass"/);

    // A long argument (a whole song) goes through in one request.
    const song = 'x'.repeat(200000);
    assert.deepEqual(await deviceCommand(d, 'code', [song]), { echo: [song] });
    await assert.rejects(deviceCommand(d, 'assign', ['x', 'Bass']), /No part called "x"/);
    assert.deepEqual(seen.map((s) => s[0]), ['code', 'assign']);

    const url = `http://127.0.0.1:${server.port}/command`;
    const body = JSON.stringify({ command: 'status' });
    const noToken = await fetch(url, { method: 'POST', body });
    assert.equal(noToken.status, 401);
    const fromPage = await fetch(url, { method: 'POST', body, headers: { authorization: `Bearer ${d.token}`, origin: 'https://example.com' } });
    assert.equal(fromPage.status, 403, 'requests from web pages are refused');
    assert.equal(seen.length, 2, 'refused requests never reach the device');
  } finally {
    server.close();
  }
  assert.ok(!existsSync(server.file), 'the entry is removed when the server stops');
});

test('client: stale registry entries are dropped, and several devices need a track name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel-reg-'));
  writeFileSync(join(dir, 'dead.json'), JSON.stringify({ id: 'dead', port: 1, token: 't', pid: 2 ** 30, track: 'Old' }));
  const a = await startControlServer({ dir, forward: async () => 'a' });
  const b = await startControlServer({ dir, forward: async () => 'b' });
  try {
    a.setInfo({ track: 'Drums' });
    b.setInfo({ track: 'Keys' });
    assert.deepEqual((await listDevices(dir)).map((d) => d.track), ['Drums', 'Keys']);
    assert.ok(!existsSync(join(dir, 'dead.json')), 'entry of a process that is gone was removed');
    await assert.rejects(findDevice(undefined, dir), /There are 2 Strudel4Live devices/);
    assert.equal(await deviceCommand(await findDevice('Keys', dir), 'status'), 'b');
  } finally {
    a.close();
    b.close();
  }
  await assert.rejects(findDevice(undefined, dir), /No Strudel4Live device is running/);
});

test('Remote has no listener entry until enabled, closes on opt-out, and handles rapid toggles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel-reg-'));
  const set = remoteSwitch({ dir, forward: async () => 'ok' });
  try {
    await set({ remote: false });
    assert.deepEqual(await listDevices(dir), []);
    const starting = set({ remote: true, track: 'First' });
    await set({ remote: false });
    await starting;
    assert.deepEqual(await listDevices(dir), []);
    await set({ remote: true, track: 'First' });
    await set({ remote: true, track: 'Renamed' });
    const [d] = await listDevices(dir);
    assert.equal(d.track, 'Renamed');
    assert.equal(await deviceCommand(d, 'status'), 'ok');
    await set({ remote: false });
    assert.deepEqual(await listDevices(dir), []);
    await assert.rejects(deviceCommand(d, 'status'));
  } finally { await set({ remote: false }); }
});

test('updated clients refuse to render using a device with destructive legacy behavior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel-reg-'));
  const commands = [];
  const server = await startControlServer({ dir, forward: async (name) => { commands.push(name); return { render: {} }; } });
  try {
    await assert.rejects(renderAndWait(await findDevice(undefined, dir)), /safe append/);
    assert.deepEqual(commands, ['status']);
  } finally { server.close(); }
});
