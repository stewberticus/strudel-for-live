#!/usr/bin/env node
import './quiet.js';
import { createRequire } from 'node:module';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { GM_DRUMS, render, init } from './engine.js';
import { deviceCommand, findDevice, listDevices, renderAndWait } from './device.js';
import { encodeMidi } from './midifile.js';
import { Player, listPorts } from './player.js';
import { listPatterns, loadPattern, patternsDir, savePattern } from './store.js';

const INSTRUCTIONS = `Turns Strudel pattern code (https://strudel.cc, the JavaScript port of TidalCycles) into MIDI.
Only Strudel's pattern language runs here: no audio engine. Sound and effect controls (s("sawtooth"), lpf, room, delay, bank) are ignored and reported; the DAW's instruments make the sound.

Mapping:
- One cycle = beats_per_cycle beats (default 4: one 4/4 bar). setcps/setcpm in code are ignored; tempo comes from the DAW or the player.
- Pitch: note("c4") is MIDI 60 (Ableton shows it as C3). note(60), n("0 2 4").scale("C4:minor"), chord("<Am7 Dm7>").voicing(), freq(440) all work.
- Drums: sound names with no pitch go to General MIDI drum notes (bd 36, sd 38, rim 37, cp 39, hh 42, oh 46, lt 41, mt 45, ht 48, cr 49, rd 51, cb 56, tb 54, sh 70). Pass drum_map to override.
- Velocity = 127 x velocity (default 0.9) x gain (default 1). Channel = .midichan(n) or the channel argument. Note length = event length x legato (default 1).
- Random functions (rand, degradeBy, sometimes) are seeded by time, so the same cycles give the same notes every time.
- REPL-style code works: labelled lines (\`drums: s("bd*4")\`, \`$: ...\`, muted with a leading or trailing _) play stacked, become one track each in export_midi, and can be picked with part. Visual and output methods (.pianoroll(), ._scope(), .midi()) and slider() are accepted and do nothing.
- Not supported: audio-only features (samples, synths, effects), and MIDI/OSC input (midin).

Typical flow: write code -> evaluate_pattern to check the notes -> save_pattern -> export_midi (.mid for any DAW) or pass evaluate_pattern's notes to a DAW tool that writes clip notes (e.g. Ableton MCP add_notes_to_clip) -> play_pattern for live MIDI into the DAW.
The code's last expression must be a pattern; combine parts with stack(...). Code is evaluated as JavaScript on this machine.

With the Strudel4Live device (Max for Live) in Live: enable Remote in Setup for the session, then device_list -> device_set_code -> device_assign -> device_render. Rendering appends new clips, preserving existing takes. Choose Play clips on the device to silence generated MIDI while auditioning the clips.`;

const server = new McpServer({ name: 'strudel4live', version: createRequire(import.meta.url)('../package.json').version }, { instructions: INSTRUCTIONS });
const player = new Player();

const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
/** Results with note lists: one note per line, so long renders don't flood the context. */
const notesJson = (data: Record<string, unknown> & { notes: unknown[] }) => {
  const { notes, ...rest } = data;
  const head = JSON.stringify(rest, null, 1).slice(0, -2);
  const lines = notes.map((n) => JSON.stringify(n)).join(',\n');
  return { content: [{ type: 'text' as const, text: `${head},\n "notes": [\n${lines}\n]}` }] };
};
const fail = (e: any) => ({ isError: true, content: [{ type: 'text' as const, text: String(e?.message ?? e) }] });

const source = {
  code: z.string().optional().describe('Strudel code. The last expression must be a pattern.'),
  name: z.string().optional().describe('Name of a saved pattern to use instead of code.'),
  part: z.string().optional().describe('Only this labelled part of the code (`drums: ...` -> "drums"; unnamed `$:` lines are part1, part2, ...).'),
};
const shape = {
  beats_per_cycle: z.number().positive().default(4).describe('Beats per Strudel cycle (4 = one 4/4 bar).'),
  transpose: z.number().int().default(0).describe('Semitones added to pitched notes (not drums).'),
  drum_map: z.record(z.string(), z.number().int().min(0).max(127)).optional()
    .describe('Sound name -> MIDI note, added to / overriding the General MIDI drum map.'),
};

async function codeOf(a: { code?: string; name?: string }): Promise<string> {
  if (a.code && a.name) throw new Error('Pass either code or name, not both.');
  if (a.code) return a.code;
  if (a.name) return loadPattern(a.name);
  throw new Error('Pass code (Strudel source) or name (a saved pattern).');
}

function notesSummary(r: Awaited<ReturnType<typeof render>>) {
  const warnings: string[] = [];
  if (r.ignored_controls.length) warnings.push(`Ignored controls with no MIDI meaning: ${r.ignored_controls.join(', ')}`);
  if (r.unmapped_sounds.length) warnings.push(`Skipped sounds with no pitch or drum mapping: ${r.unmapped_sounds.join(', ')} (add them to drum_map or give them a note)`);
  if (!r.notes.length) warnings.push('The pattern produced no notes in this window.');
  return warnings;
}

server.registerTool('evaluate_pattern', {
  title: 'Evaluate a Strudel pattern',
  description: 'Run Strudel code and return its MIDI notes for a number of cycles. Notes use beats from the clip start: {pitch, start_time, duration, velocity, channel, mute}, the shape DAW clip tools such as Ableton MCP add_notes_to_clip take. Use it to check a pattern and to get notes for a clip.',
  inputSchema: {
    ...source,
    cycles: z.number().positive().max(4096).default(1).describe('How many cycles to render (clip length = cycles x beats_per_cycle).'),
    start: z.number().min(0).default(0).describe('First cycle (use it to render later variations of <> patterns).'),
    channel: z.number().int().min(1).max(16).default(1).describe('MIDI channel for events without .midichan().'),
    ...shape,
  },
}, async (a) => {
  try {
    const r = await render(await codeOf(a), {
      cycles: a.cycles, start: a.start, beatsPerCycle: a.beats_per_cycle,
      transpose: a.transpose, drumMap: a.drum_map, channel: a.channel, part: a.part,
    });
    return notesJson({ length_beats: r.length_beats, note_count: r.notes.length, parts: r.parts, warnings: notesSummary(r), notes: r.notes });
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('export_midi', {
  title: 'Export a .mid file',
  description: 'Render one or more Strudel patterns to a Standard MIDI File (type 1) with tempo: one MIDI track per entry in parts, and code with labelled lines (`drums: ...`) splits into one track per label. Drag the file into any DAW, e.g. onto Ableton tracks or clip slots.',
  inputSchema: {
    path: z.string().describe('Output .mid path. Relative paths resolve against the server\'s working directory; prefer absolute.'),
    parts: z.array(z.object({
      ...source,
      track_name: z.string().optional().describe('MIDI track name (defaults to the pattern name or "Part N").'),
      channel: z.number().int().min(1).max(16).default(1),
      transpose: z.number().int().default(0),
    })).min(1).describe('Patterns to render, one MIDI track each.'),
    cycles: z.number().positive().max(4096).default(4),
    start: z.number().min(0).default(0),
    bpm: z.number().positive().default(120).describe('Tempo written into the file.'),
    beats_per_cycle: shape.beats_per_cycle,
    drum_map: shape.drum_map,
  },
}, async (a) => {
  try {
    const tracks = [];
    const warnings: string[] = [];
    for (const [i, p] of a.parts.entries()) {
      const r = await render(await codeOf(p), {
        cycles: a.cycles, start: a.start, beatsPerCycle: a.beats_per_cycle,
        transpose: p.transpose, drumMap: a.drum_map, channel: p.channel, part: p.part,
      });
      const base = p.track_name ?? p.name ?? `Part ${i + 1}`;
      warnings.push(...notesSummary(r).map((w) => `${base}: ${w}`));
      if (r.parts.length > 1 && p.part === undefined) {
        // Labelled code: one track per label.
        for (const label of r.parts) {
          tracks.push({ name: p.track_name ? `${p.track_name} ${label}` : label, notes: r.notes.filter((n) => n.part === label) });
        }
      } else {
        tracks.push({ name: p.track_name ?? p.part ?? base, notes: r.notes });
      }
    }
    const length = a.cycles * a.beats_per_cycle;
    const file = resolve(a.path.endsWith('.mid') || a.path.endsWith('.midi') ? a.path : `${a.path}.mid`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, encodeMidi(tracks, a.bpm, length, Number.isInteger(a.beats_per_cycle) ? a.beats_per_cycle : 4));
    return json({
      path: file, bpm: a.bpm, length_beats: length,
      tracks: tracks.map((t) => ({ name: t.name, notes: t.notes.length })), warnings,
    });
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('save_pattern', {
  title: 'Save a pattern',
  description: `Save Strudel code under a name (as <name>.strudel in ${patternsDir}). The code is checked first; nothing is saved if it doesn't evaluate. Overwrites a pattern with the same name.`,
  inputSchema: { name: z.string(), code: z.string() },
}, async (a) => {
  try {
    await render(a.code, { cycles: 1 });
    return json({ saved: await savePattern(a.name, a.code) });
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('get_pattern', {
  title: 'Read a saved pattern',
  description: 'Return the code of a saved pattern.',
  inputSchema: { name: z.string() },
}, async (a) => {
  try {
    return { content: [{ type: 'text' as const, text: await loadPattern(a.name) }] };
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('list_patterns', {
  title: 'List saved patterns',
  description: 'List saved patterns with their file paths.',
  inputSchema: {},
}, async () => json({ folder: patternsDir, patterns: await listPatterns() }));

server.registerTool('list_midi_ports', {
  title: 'List MIDI ports',
  description: 'List the MIDI output and input ports on this machine (for play_pattern / set_transport).',
  inputSchema: {},
}, async () => {
  try {
    return json(await listPorts());
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('set_transport', {
  title: 'Configure live playback',
  description: 'Set tempo and sync for live playback. sync "internal" plays on its own clock at bpm. sync "clock" follows MIDI clock (start, stop, song position, tempo) from the DAW: in Ableton, enable Sync on the "Strudel4Live Clock" MIDI output port in Preferences > Link, Tempo & MIDI, and patterns start with Live\'s transport. offset_ms shifts all notes later (+) or earlier (-) to line up with the DAW.',
  inputSchema: {
    bpm: z.number().positive().optional(),
    beats_per_cycle: z.number().positive().optional(),
    sync: z.enum(['internal', 'clock']).optional(),
    output: z.string().optional().describe('MIDI output port name (substring). If none matches, a virtual port with this name is created (macOS/Linux). Default "Strudel4Live MIDI".'),
    clock_input: z.string().optional().describe('MIDI input to read clock from (substring), or a virtual port to create. Default "Strudel4Live Clock".'),
    offset_ms: z.number().optional(),
  },
}, async (a) => {
  try {
    await player.configure({ bpm: a.bpm, beatsPerCycle: a.beats_per_cycle, sync: a.sync, output: a.output, clockInput: a.clock_input, offsetMs: a.offset_ms });
    return json(player.status());
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('play_pattern', {
  title: 'Play a pattern live',
  description: 'Play Strudel code as live MIDI in a named slot, replacing what that slot was playing without stopping the others. Each slot can use its own MIDI channel, so in Ableton one track per channel can take "MIDI From: Strudel4Live MIDI" with that channel and its own instrument. Starts playback if it is stopped. With sync "clock", notes only sound while the DAW transport runs.',
  inputSchema: {
    ...source,
    slot: z.string().default('main').describe('Slot name, e.g. "drums", "bass".'),
    channel: z.number().int().min(1).max(16).optional().describe('MIDI channel for this slot (overrides .midichan()).'),
    transpose: shape.transpose,
    drum_map: shape.drum_map,
  },
}, async (a) => {
  try {
    await player.setSlot(a.slot, await codeOf(a), { channel: a.channel, transpose: a.transpose, drumMap: a.drum_map, part: a.part });
    await player.start();
    return json(player.status());
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('stop_pattern', {
  title: 'Stop live playback',
  description: 'Stop one slot, or everything when slot is omitted (sends note-offs).',
  inputSchema: { slot: z.string().optional() },
}, async (a) => {
  if (a.slot) player.removeSlot(a.slot);
  else {
    player.stop();
    player.slots.clear();
  }
  return json(player.status());
});

server.registerTool('player_status', {
  title: 'Live playback status',
  description: 'What is playing: slots, tempo, sync mode, ports, current cycle and warnings.',
  inputSchema: {},
}, async () => json(player.status()));

// ---- The Strudel Max for Live device ----

const deviceArg = {
  device: z.string().optional().describe('Name of the track the Strudel4Live device is on. Omit when there is only one device.'),
};
/** Run a command in a device and return its answer as the tool result. */
const onDevice = async (track: string | undefined, command: string, args: unknown[] = []) => {
  try {
    const d = await findDevice(track);
    return json({ device: d.track, result: await deviceCommand(d, command, args) });
  } catch (e) {
    return fail(e);
  }
};

server.registerTool('device_list', {
  title: 'List Strudel4Live devices in Live',
  description: 'List devices with Remote enabled in Setup. Remote is off by default each time the device loads.',
  inputSchema: {},
}, async () => {
  const devices = await listDevices();
  return json({ devices: devices.map((d) => ({ track: d.track, remote: d.remote, parts: d.parts })) });
});

server.registerTool('device_status', {
  title: 'Strudel4Live device status',
  description: 'A Strudel4Live device\'s state: playing, tempo, parts and their MIDI channels, which track each part plays on, muted parts, the song length in bars when the code uses arrange(), and any code error.',
  inputSchema: { ...deviceArg },
}, async (a) => onDevice(a.device, 'status'));

server.registerTool('device_set_code', {
  title: 'Play code in a Strudel4Live device',
  description: 'Send Strudel code (or a saved pattern) to a Strudel4Live device in Live. It plays in time with Live\'s transport; while playing, the new code takes over at the next bar. Labelled parts get MIDI channels 1, 2, 3, ... in order. Returns the parts, or the evaluation error.',
  inputSchema: { code: source.code, name: source.name, ...deviceArg },
}, async (a) => {
  try {
    return await onDevice(a.device, 'code', [await codeOf(a)]);
  } catch (e) {
    return fail(e);
  }
});

server.registerTool('device_assign', {
  title: 'Send a part to a track',
  description: 'Play one part of the device\'s code on another MIDI track: the device sets that track\'s MIDI From to its port on the part\'s channel, monitoring In. `to` is a track name, "here" (the device\'s own track), "port" (only the MIDI port) or "new" (a new MIDI track named after the part).',
  inputSchema: { part: z.string(), to: z.string(), ...deviceArg },
}, async (a) => onDevice(a.device, 'assign', [a.part, a.to]));

server.registerTool('device_mute', {
  title: 'Mute a part',
  description: 'Mute or unmute one part of the device\'s code.',
  inputSchema: { part: z.string(), muted: z.boolean().default(true), ...deviceArg },
}, async (a) => onDevice(a.device, 'mute', [a.part, a.muted ? 1 : 0]));

server.registerTool('device_render', {
  title: 'Render a Strudel4Live device to clips',
  description: 'Append a new take on the assigned tracks. Session adds one scene per distinct section with short loops. Arrangement starts on a shared clear bar after the latest destination clip. Existing clips are preserved. The result includes the song order and Arrangement start. This waits up to four minutes. Choose Play clips on the device to audition the clips.',
  inputSchema: { ...deviceArg, target: z.enum(['both', 'session', 'arrangement']).default('both') },
}, async (a) => {
  try {
    const d = await findDevice(a.device);
    return json({ device: d.track, result: await renderAndWait(d, a.target) });
  } catch (e) {
    return fail(e);
  }
});

server.registerResource('drum-map', 'strudel4live://drum-map', {
  title: 'Default drum map', description: 'Sound name -> General MIDI note used for drums.', mimeType: 'application/json',
}, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(GM_DRUMS, null, 2) }] }));

const shutdown = () => {
  player.shutdown();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('close', shutdown);

await init();
await server.connect(new StdioServerTransport());
console.error(`Strudel4Live MCP ready (patterns: ${patternsDir})`);
