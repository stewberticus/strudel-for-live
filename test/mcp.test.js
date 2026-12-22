import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startControlServer } from '../m4l/node/control-server.mjs';

test('MCP server over stdio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel4live-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['dist/index.js'],
    env: { ...process.env, STRUDEL_PATTERNS_DIR: join(dir, 'patterns') }, stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion().version, JSON.parse(readFileSync('package.json', 'utf8')).version);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['device_assign', 'device_list', 'device_mute', 'device_render', 'device_set_code', 'device_status',
      'evaluate_pattern', 'export_midi', 'get_pattern', 'list_midi_ports', 'list_patterns',
      'play_pattern', 'player_status', 'save_pattern', 'set_transport', 'stop_pattern']);
    const text = (r) => r.content[0].text;

    const ev = JSON.parse(text(await client.callTool({ name: 'evaluate_pattern', arguments: { code: 's("bd*4").lpf(300)', cycles: 2 } })));
    assert.equal(ev.note_count, 8); assert.equal(ev.length_beats, 8);
    assert.match(ev.warnings[0], /cutoff/);

    const bad = await client.callTool({ name: 'save_pattern', arguments: { name: 'x', code: 'note("c3"' } });
    assert.equal(bad.isError, true);
    await client.callTool({ name: 'save_pattern', arguments: { name: 'bass', code: 'note("<c2 g1>(3,8)")' } });
    const list = JSON.parse(text(await client.callTool({ name: 'list_patterns', arguments: {} })));
    assert.deepEqual(list.patterns.map((p) => p.name), ['bass']);

    const out = join(dir, 'loop.mid');
    const ex = JSON.parse(text(await client.callTool({ name: 'export_midi', arguments: {
      path: out, bpm: 124, cycles: 2, parts: [{ name: 'bass', channel: 2 }, { code: 's("bd*4")', track_name: 'Kick', channel: 10 }],
    } })));
    assert.deepEqual(ex.tracks, [{ name: 'bass', notes: 6 }, { name: 'Kick', notes: 8 }]);
    assert.ok(existsSync(out)); assert.equal(readFileSync(out).toString('ascii', 0, 4), 'MThd');

    const lab = JSON.parse(text(await client.callTool({ name: 'export_midi', arguments: {
      path: join(dir, 'labels.mid'), cycles: 1, parts: [{ code: 'drums: s("bd*4")\nbass: note("c2 g1")' }],
    } })));
    assert.deepEqual(lab.tracks, [{ name: 'drums', notes: 4 }, { name: 'bass', notes: 2 }]);
    const one = JSON.parse(text(await client.callTool({ name: 'evaluate_pattern', arguments: { code: 'drums: s("bd*4")\nbass: note("c2 g1")', part: 'bass' } })));
    assert.deepEqual(one.parts, ['drums', 'bass']); assert.equal(one.note_count, 2);
  } finally {
    await client.close();
  }
});

test('MCP device tools talk to a Strudel device through its control server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strudel4live-'));
  const devices = join(dir, 'devices');
  const calls = [];
  // A stand-in for the device: answers like the real engine would.
  const device = await startControlServer({
    dir: devices,
    forward: async (command, args) => {
      calls.push([command, args]);
      if (command === 'assign' && args[0] !== 'bass') throw new Error(`No part called "${args[0]}" (parts: bass)`);
      if (command === 'code') return { ok: true, parts: [{ name: 'bass', channel: 1 }] };
      // Render runs in the background; its result shows up in the status.
      if (command === 'status') return { renderMode: 'append', render: { running: false, result: { message: '1 scene' }, startedAt: 0, finishedAt: 1500 } };
      return { ok: true };
    },
  });
  device.setInfo({ track: 'Drums', remote: true, parts: ['bass'] });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['dist/index.js'],
    env: { ...process.env, STRUDEL_PATTERNS_DIR: join(dir, 'patterns'), STRUDEL_DEVICES_DIR: devices }, stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  const text = (r) => r.content[0].text;
  try {
    const list = JSON.parse(text(await client.callTool({ name: 'device_list', arguments: {} })));
    assert.deepEqual(list.devices, [{ track: 'Drums', remote: true, parts: ['bass'] }]);

    await client.callTool({ name: 'save_pattern', arguments: { name: 'song', code: 'bass: note("c2")' } });
    const set = JSON.parse(text(await client.callTool({ name: 'device_set_code', arguments: { name: 'song' } })));
    assert.equal(set.device, 'Drums');
    assert.equal(calls[0][0], 'code');
    assert.equal(calls[0][1][0].trim(), 'bass: note("c2")', 'a saved pattern is sent as its code');

    const bad = await client.callTool({ name: 'device_assign', arguments: { part: 'lead', to: 'Keys' } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /No part called "lead"/, 'the device\'s error comes back to the caller');

    const rendered = JSON.parse(text(await client.callTool({ name: 'device_render', arguments: { target: 'arrangement' } })));
    assert.deepEqual(calls.slice(2), [['status', []], ['render', ['arrangement']], ['status', []]], 'verify safe append, start, wait');
    assert.deepEqual(rendered.result, { message: '1 scene', seconds: 1.5 });

    const other = await client.callTool({ name: 'device_status', arguments: { device: 'Bass' } });
    assert.equal(other.isError, true);
    assert.match(text(other), /No Strudel4Live device on a track called "Bass"/);
  } finally {
    await client.close();
    device.close();
  }
});
