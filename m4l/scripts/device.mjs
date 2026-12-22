// Control Strudel4Live devices in Live from the terminal, through their remote-control server
// (the same client the MCP server uses; build first with `npm run build`):
//   node m4l/scripts/device.mjs list
//   node m4l/scripts/device.mjs [--device <track>] status
//   node m4l/scripts/device.mjs [--device <track>] code @song.strudel        (or: code 'note("c4")')
//   node m4l/scripts/device.mjs [--device <track>] assign <part> <track | here | port | new>
//   node m4l/scripts/device.mjs [--device <track>] mute <part> [0|1]
//   node m4l/scripts/device.mjs [--device <track>] render [both | session | arrangement]  (append only)
import { readFileSync } from 'node:fs';
import { deviceCommand, findDevice, listDevices, renderAndWait } from '../../dist/device.js';

const argv = process.argv.slice(2);
let track;
const at = argv.indexOf('--device');
if (at >= 0) { track = argv[at + 1]; argv.splice(at, 2); }
const [cmd = 'list', ...rest] = argv;

const commands = {
  status: () => ['status', []],
  code: () => {
    const src = rest.join(' ');
    return ['code', [src.startsWith('@') ? readFileSync(src.slice(1), 'utf8') : src]];
  },
  assign: () => ['assign', [rest[0], rest.slice(1).join(' ')]],
  mute: () => ['mute', [rest[0], rest[1] === undefined ? 1 : Number(rest[1])]],
  render: () => ['render', []],
};

try {
  if (cmd === 'list') {
    console.log(JSON.stringify((await listDevices()).map(({ track: t, remote, parts }) => ({ track: t, remote, parts })), null, 2));
  } else if (commands[cmd]) {
    const [command, args] = commands[cmd]();
    const d = await findDevice(track);
    if (command === 'render' && rest.length && (rest.length > 1 || !['both', 'session', 'arrangement'].includes(rest[0]))) {
      throw new Error('Use render [both | session | arrangement]');
    }
    const result = command === 'render' ? await renderAndWait(d, rest[0]) : await deviceCommand(d, command, args);
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error(`unknown command "${cmd}" (list, status, code, assign, mute, render)`);
    process.exit(2);
  }
} catch (e) {
  console.error(String(e?.message ?? e));
  process.exit(1);
}
