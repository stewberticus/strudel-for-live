# Strudel4Live

[Strudel](https://strudel.cc) pattern code as MIDI in Ableton Live, two ways:

- **The Strudel4Live device** (`m4l/`, Max for Live): Strudel runs inside Live as a MIDI effect device. Write code in Live, audition it with your instruments, and append editable MIDI clips to Session or Arrangement.
- **The MCP server** (below): an AI assistant writes patterns and puts them into your DAW as clips, `.mid` files or live MIDI.

## The Strudel4Live device

**v0.2.0-alpha.1 · macOS test build.** Use a disposable 4/4 Set in Live 12 Suite or Standard with Max for Live. Check the version above the dials and the full build ID in **Setup** and **Edit code**. Keep the device folder separate from earlier builds.

Testing on the preceding preview included Live 12.4.16 Suite with Max 9.1.5, stock Drift and Wavetable, MIDI capture, saving and reopening, and repeated renders. That testing exposed port reconnection, clipboard and monitoring issues. The changes in this build still need a fresh [Live regression pass](m4l/QUICKSTART.md).

**From a ZIP** — Download the macOS ZIP from [Releases](https://github.com/stewberticus/strudel-for-live/releases). Extract the archive and keep the entire **Strudel4Live** directory together. Drag its `Strudel4Live.amxd` onto a MIDI track. No separate Node installation is required. See the [quick start and test checklist](m4l/QUICKSTART.md).

**From source** — With Node 20 or later, build a local copy with the following commands.

```bash
git clone https://github.com/stewberticus/strudel-for-live.git
cd strudel-for-live
npm ci
npm run build:m4l
```

Drag `Strudel4Live.amxd` from the folder printed by the build. The optional `npm run install:m4l` also copies the device to `User Library/Presets/MIDI Effects/Max MIDI Effect/Strudel4Live/`. Close Sets using that copy before updating its scripts.

**Strudel4Live** goes on a MIDI track, before an instrument (or with no instrument, if the track only drives others).
- **Edit code** opens the editor window. Shift+Enter (or **Apply**) applies the code, and the change lands on the next bar. Cmd/Ctrl+Enter are taken by Live before the editor sees them. Bad code shows an error and the old pattern keeps playing.
- Playback follows Live's transport: Play, Stop and tempo. Notes are computed about 200 ms ahead and timed in Max's high-priority scheduler against Live's own tick count.
- Each labelled part gets its own MIDI channel, in order: `bass:` is 1, `chords:` is 2, and so on. `.midichan(n)` overrides that.
- The device strip has three tabs. **Roll** shows the pianoroll, **Parts** shows where each part plays, and **Setup** holds the MIDI port and Remote switches.
- The Set saves the last successful code, recent versions, dial values, mutes, port preference, playback mode and track assignments. Remote is always off on load.

### Writing and revisiting patterns

Type `note`, `s` or a dot after a pattern to see suggestions. **Complete** or Ctrl+Space opens the list. Enter accepts a suggestion and Tab moves through its arguments. The editor checks JavaScript and common mini-notation strings as you type without running the draft. Click a diagnostic to jump to its location when available. Apply runs the program and checks the four bars around the playhead. Later bars may still fail during playback or rendering.

**Copy and Paste** work on plain text in the draft. Try Cmd+C and Cmd+V with the cursor in the code. If Live takes the keys, use Ctrl+C and Ctrl+V, the toolbar buttons or the context menu. A selection copies exactly what you highlighted. With no selection, Copy includes the current line and a newline. Paste normalizes CRLF and CR to LF and preserves blank lines. Include the trailing newline when selecting a whole comment to paste above another line.

The macOS keys and buttons use Node for Max and the system `pbcopy` and `pbpaste` utilities on request, with a 256 KiB plain-text limit. There is no clipboard command in Remote. The context menu uses the browser clipboard event. Check the pasted draft before **Apply**. If the clipboard is unavailable, **Open file…** reads a local `.strudel`, `.js`, `.mjs` or `.txt` file. **Load example** opens Afterimage. **Restore draft** brings back unsent edits.

**History** lists the latest working source and up to 12 distinct earlier versions per device, subject to a 32 KiB encoded history budget. Each row points to a changed line. Choosing a version loads a draft. The history stores code only. Dial movements, failed edits and unsent drafts stay out of history.

### Automating a pattern

The eight native Live dials **S1–S8** follow the order of `slider(initial, min, max, step)` calls in the code. Min and max default to 0 and 1. Omit the step for a continuous control. Try this on an instrument track.

```js
const rate = slider(2, 1, 8, 1)
const level = slider(.65, .1, 1)
lead: note("d4 f4 a4 c5").fast(rate).velocity(level)
```

- Automate **Slider 1** in Live for rate and **Slider 2** for velocity. The dials use 0–1 positions. The editor shows the active name and mapped value, with the range on hover.
- Keep declarations in top-level constants. A slider inside a delayed callback may be unavailable when the code is applied. The device warns about skipped calls. More than eight calls fails Apply.
- Automation stays with the numbered slot. Reordering calls can change what an existing envelope controls. A binding keeps its position across edits when its slot, name, range, step and starting value match.
- A changed musical value reruns the program at most about 20 times a second. Use trusted, lightweight code without side effects. Changes affect upcoming notes after the scheduler's lookahead. Render captures the applied values at preview time. It does not sample a future automation envelope.

**Steps on the downbeat.** A note sent to Max's timing queue keeps its original velocity. A step at a bar line can therefore affect the following notes first. In a capture on the earlier preview, S1 moved between levels 0.21732 and 0.90597. The bass kept velocity 28 at 38.1 and 115 at 39.1 before switching to 115 and 28 respectively. The simulated scheduler reproduces this when the downbeat is already queued. The precise timing of the automation and capture in Live is unknown. For a change on the first note, try moving the step earlier than the roughly 200 ms lookahead plus the control update time, then check a recording.

### Assigning tracks and listening

In **Parts**, choose *This track*, another MIDI track, *Port only*, or *+ New track*. **M** mutes a part. The menu updates when Live returns the track list. Each device opens its own virtual MIDI port. Its number in **Setup** comes from the Node process and can change on reopening a Set or if the process restarts while Live stays open.

- **Play code** sends generated notes. Each assigned track listens to its part's channel on the device port with Monitor In. Use one part per external track for live preview. The device track can play multiple parts.
- **Play clips** clears scheduled notes, stops generation, and switches those assigned tracks to Monitor Auto. Launch a scene or play the Arrangement in Live. The device leaves the transport and the device track's input alone. Stop any clips playing through the device before switching back to code, since incoming MIDI passes through.
- **If a clip is silent**, check that the clip is running and that Session playback isn't overriding the Arrangement. In an earlier Wavetable test, manually disarming the track restored playback. The device flags armed Auto destinations when you switch modes or refresh Parts. It never disarms them. If safe for your recording, try disarming in Live. An armed track alone does not establish the cause of silence. See [Live's monitoring guide](https://www.ableton.com/en/live-manual/12/routing-and-i-o/#monitoring).
- Switching off the port in **Setup** lets you assign tracks for rendering without changing their inputs. Turning the port off or releasing an assignment restores the previous routing captured during the current session if you haven't changed it manually. After reopening a Set saved with the port off, reselect render-only tracks in Parts to enable preview. An armed or monitored track set to *All Ins* can hear all port channels.
- **Waiting** can appear for about three seconds after reopening. Live may still list the old port after the new one opens. The device looks up the track by unique name and waits for the old port to disappear and the new one to appear. It can repair the saved port or Live’s blank disconnected input if the monitor and any visible channel still match. It checks again briefly in case Live finishes restoring the Set late.
- If both ports stay listed, the old name could belong to another device. The engine leaves the input alone. A changed port, channel or monitor also stops recovery. A blank input alone cannot identify an unplugged source. If a manual source might be offline when you reopen, release the Parts assignment or switch off the MIDI port before saving. Earlier preview Sets without a saved port label may need manual reconnection.
- **Reconnect** means the render destination is still assigned but the preview input needs attention. Check **MIDI From** first. To let Strudel4Live take over that input again, choose the track in **Parts**. Keep an intentional manual route by leaving it alone. Missing or ambiguous tracks, including old Sets with only numeric track IDs, require reassignment before rendering.
- If the previous input was a disconnected port when the Set opened, releasing that assignment selects **No Input**. If Live doesn't offer that choice, the device switches monitoring off and asks you to choose an input.

### Rendering a new take

Click **Render…** to preview the applied pattern. Choose **Session**, **Arrangement**, or **Both** to see the destination tracks, scene numbers, bar ranges and clip count. A dash marks a silent slot. In **Both**, each cell shows the Session loop length and the column heading gives its full Arrangement span. Review additional sections with the arrow buttons.

**Cancel** or Escape closes the preview without writing. **Append** writes one take. Switching destinations keeps the captured MIDI, even while a dial moves. **Refresh** samples the current values again. Applying code, changing assignments or muting a part invalidates the preview. The engine checks destinations again on confirmation. Existing scenes, clips, previous takes and manual edits stay in place. Muted and port-only parts are skipped.

- **Session** adds scenes at the bottom. Repeated sections share a scene. Each track gets its shortest repeating loop.
- **Arrangement** puts all parts on a common timeline starting at the next full 4/4 bar after the last clip on any destination track. Empty destination tracks start together at bar 1 if all are empty. The completion message shows the new bar range.
- **Both** appends to both views. Scene names reflect the new Arrangement positions. Session-only names count from bar 1.

The renderer reads `arrange()` sections from the code. Without them, it looks for a shared repeat and renders up to 64 bars. Each song uses a snapshot of the applied parts and routes. The device checks for occupied slots and Arrangement collisions before writes. If a write fails, previously appended material can remain. Inspect the partial take before retrying.

**Example** — [Afterimage](examples/afterimage.strudel) is an original 16-bar song for drums, bass and keys. Choose **Edit code → Load example → Apply**. At 108 BPM, assign three tracks and preview **Both**. Expect six Session loops across two scenes and nine Arrangement clips across 16 bars. Change S1 (bass) or S2 (keys), refresh and append another take to compare. The local preview package only includes this example.

[Kids](examples/kids.strudel) is a 149-bar fan transcription of the MGMT song, in six parts at 123 BPM. It's in the repository but not in the preview ZIP. Its header lists the sources and which parts are approximate. It is [not covered by the project licence](#licence).

### Optional remote control

Only enable **Setup → Remote** for tools you trust. Code runs with Live's permissions, including code restored with a set. Enabling Remote starts a token-protected listener on `127.0.0.1` and writes a user-only registry file under `~/Library/Application Support/Strudel4Live/devices/`. Switching it off closes the listener and removes the entry. Remote access is never saved with the set.

The MCP server's `device_render` accepts an optional `target` of `session`, `arrangement` or `both` (default). The CLI and MCP append directly without an interactive preview. Both check for append support and refuse to render through a legacy device. Run `npm run build` before using the CLI.

```bash
node m4l/scripts/device.mjs list
node m4l/scripts/device.mjs code @examples/afterimage.strudel
node m4l/scripts/device.mjs assign bass Bass
node m4l/scripts/device.mjs render arrangement
node m4l/scripts/device.mjs --device Drums status
```

**Developing:**
- `npm run build:m4l` builds into `m4l/dist/Strudel4Live-v<version>-<fingerprint>/Strudel4Live/`. The eight hex digits identify source and configuration inputs, including both TypeScript configs, package metadata, lockfile and Afterimage. Compare archive bytes separately with SHA-256.
- `npm run package:m4l` uses the system `zip` command and a fresh staging folder. The versioned macOS ZIP includes the device, notices, project source, tests, published Strudel package sources and Afterimage. See `BUILD.txt`, `LICENSE` and `NOTICES.txt` beside the device.
- `npm test` runs TypeScript checks, engine and MIDI tests, and an isolated production device build against a simulated Live Set. It uses localhost and temporary MIDI loopback ports.
- `node --test test/ui.smoke.mjs` checks the strip and editor in an installed headless Chrome with a temporary profile, synthetic paste and simulated Live messages. Set `CHROME_BIN` to override the macOS path. The Live checklist covers host keyboard handling and actual instruments.
- `npm run dev:m4l` builds with auto-reload, so Max reloads the scripts when they change. A reload resets the device's state, so send the code again. Dev builds also take a `debug` command: `patch` lists the device's objects and connections, `pattrget` reads the saved state, `testnote` plays a note on the device's track, and `nodecmd` sends a message to the port script.
- The Max console is mirrored to `~/Library/Application Support/Cycling '74/Max 9/Logs/MaxPlugLib.log`, and the port script logs to `~/Library/Logs/strudel4live-port.log`.

**Limits:**
- One cycle is one 4/4 bar.
- The earlier preview showed Drift and Wavetable meter activity on both sides of a four-bar loop wrap and decay after Stop. Exact note-off timing and jumps during playback still need checking in Live.
- A Live clip can't hold two overlapping notes of the same pitch, so rendering several parts into one clip can merge such notes. Render to separate tracks to avoid it.
- A Max for Live MIDI effect's output can't be recorded on its own track, and "MIDI From → that track / Post FX" didn't carry it in testing. Use Render, or record a track fed by the Strudel4Live port.

## MCP server

An MCP server that turns Strudel pattern code into MIDI, so an AI assistant can write patterns and put them into your DAW:

- **Notes for clips:** evaluate a pattern and get its notes (pitch, start, length, velocity, channel), ready for a DAW tool such as the Ableton MCP's `add_notes_to_clip`.
- **`.mid` files:** render one or more patterns to a type-1 MIDI file, one track per part, to drag into any DAW.
- **Live MIDI:** play patterns in real time to a MIDI port, in named slots on separate channels, either on its own clock or locked to your DAW's MIDI clock.

Only Strudel's pattern language runs here (`@strudel/core`, `@strudel/mini`, `@strudel/tonal`). There's no audio engine and no browser: your DAW's instruments make the sound.

## Install

Needs Node 20+. Once it's published to npm:

```bash
claude mcp add strudel4live -- npx -y strudel4live
```

From a checkout (works now):

```bash
npm install && npm run build
claude mcp add strudel4live -- node /path/to/strudel-for-live/dist/index.js
```

Any MCP client works; the server speaks stdio. Saved patterns go in `~/Documents/strudel-patterns` (set `STRUDEL_PATTERNS_DIR` to change it).

## Tools

| Tool | What it does |
|---|---|
| `evaluate_pattern` | Notes for N cycles of a pattern, plus warnings for anything that couldn't become MIDI |
| `export_midi` | Write a `.mid` file with one track per pattern |
| `save_pattern` / `get_pattern` / `list_patterns` | Keep patterns as `.strudel` files (checked before saving) |
| `play_pattern` | Play a pattern live in a named slot; replaces that slot's pattern without stopping the others |
| `stop_pattern` | Stop one slot or everything |
| `set_transport` | Tempo, sync mode (`internal` or MIDI `clock`), ports, timing offset |
| `player_status` / `list_midi_ports` | What's playing, which ports exist |

## How patterns become MIDI

- **Time:** one cycle = `beats_per_cycle` beats (default 4, one 4/4 bar). `setcps`/`setcpm` in the code are ignored; tempo comes from the DAW or `set_transport`.
- **Pitch:** `note("c4")` = MIDI 60 (Ableton shows it as C3). `note(60)`, `n("0 2 4").scale("C4:minor")`, `chord("<Am7 Dm7>").voicing()` and `freq(440)` all work.
- **Drums:** sound names with no pitch use General MIDI drum notes: `bd` 36, `rim` 37, `sd` 38, `cp` 39, `hh` 42, `oh` 46, `lt` 41, `mt` 45, `ht` 48, `cr` 49, `rd` 51, `tb` 54, `cb` 56, `sh` 70. Override or add names with `drum_map`.
- **Velocity** = 127 × `velocity` (default 0.9) × `gain` (default 1).
- **Channel** = `.midichan(n)`, or the tool's `channel` argument.
- **Length** = event length × `.legato()` / `.clip()` (default 1). Clip and file renders cut notes at the end of the window.
- **Randomness:** `rand`, `degradeBy`, `sometimes` and friends are seeded by time, so the same cycles always give the same notes.
- **REPL-style code works.** Labelled lines (`drums: s("bd*4")`, `$: ...`) play stacked, as in the REPL. A leading or trailing `_` mutes a line. In `export_midi` each label becomes its own track, and `part` picks one label in any tool; unnamed `$:` lines are `part1`, `part2`, .... `.pianoroll()`, `._scope()`, `.midi()` and `samples(...)` are accepted and do nothing. Standalone MIDI tools use each `slider()` starting value. Native controls are available in the device.
- **Sound and effect controls** (`s("sawtooth")`, `.bank()`, `lpf`, `room`, `delay`, ...) have no MIDI meaning. They're ignored and listed in the warnings.

## Live MIDI into Ableton Live

On macOS and Linux the server creates a virtual MIDI port called **Strudel4Live MIDI** the first time `play_pattern` runs, and a **Strudel4Live Clock** input when `set_transport(sync="clock")` is called. Virtual ports exist only while the server runs: they vanish when it exits and come back with the next call. On Windows, create a port with [loopMIDI](https://www.tobias-erichsen.de/software/loopmidi.html) and pass its name to `set_transport` as `output`.

1. In Live, give each part its own MIDI track: **MIDI From: Strudel4Live MIDI**, pick the channel (e.g. Drums on 10, Bass on 2), set **Monitor: In**, and load an instrument.
2. Play each part in its own slot on that channel: `play_pattern(slot="bass", channel=2, code=...)`.
3. To lock playback to Live's transport, call `set_transport(sync="clock")`. Then, in Live's Preferences > Link, Tempo & MIDI, turn on **Sync** in the row **Out: Strudel4Live Clock** (not In: Strudel4Live MIDI, which carries the notes and should stay un-synced). If the server restarts, check that the Out row is still on. Press Play in Live from a stopped transport, so it sends Start or Song Position: until then the player doesn't know where the bar is (`player_status` says so). After that, patterns follow Live's tempo and position, start on its grid whenever you call `play_pattern`, and stop with it.
4. If notes land early or late, adjust `offset_ms`. In testing with Live 12.4 at 174 BPM, notes recorded about 10 ms late with about 1.5 ms of jitter; `offset_ms: -10` cancels that. Live's own MIDI Clock Sync Delay for the port does the same job.
5. To keep a take, arm the tracks and record: the clips come out as ordinary MIDI.

With `sync="internal"` the player runs at its own `bpm`. Set it to Live's tempo, but expect slow drift and no shared downbeat.

## Notes

- Pattern code is evaluated as JavaScript with the same access as the server process, like the Strudel REPL. Only run code you'd run yourself.
- Strudel is pinned to 1.2.5: the 1.2.6 npm release fails to import in Node.
- Tested on macOS with Ableton Live 12.4: the ports show up in Live, MIDI From routing works (checked on channel 1), and clock sync follows Live's tempo, bar position and Stop. Not yet tested on Linux, on Windows with loopMIDI, or in other DAWs.
- Tests: `npm test`. They include live playback through virtual MIDI ports, which are skipped where those ports can't be created.

## Licence

Copyright (C) 2026 Alexander Stuart.

AGPL-3.0-or-later, because the project is built on Strudel, which is AGPL-3.0. See [LICENSE](LICENSE).

**Exception:** [examples/kids.strudel](examples/kids.strudel) is not covered by this licence. It is a fan transcription of "Kids" by MGMT, written by Andrew VanWyngarden and Ben Goldwasser. The song belongs to its rights holders, and this project is not affiliated with or endorsed by MGMT.
