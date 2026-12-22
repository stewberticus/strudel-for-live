// Optional smoke test against an installed Chromium browser. Runs only on
// request with a throwaway profile and the same isolated production build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deviceDir } from './fixtures/build.mjs';

const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dir = dirname(deviceDir);
const html = readFileSync(join(deviceDir, 'ui.html'), 'utf8');

function smoke() {
  const requests = [], inlets = {};
  window.max = {
    bindInlet: (name, callback) => { inlets[name] = callback; },
    outlet: (...args) => requests.push(args),
  };
  function finish(result) {
    document.body.replaceChildren();
    document.body.textContent = result;
  }
  window.addEventListener('error', e => finish('Error ' + e.message));
  window.addEventListener('load', async () => {
    const check = (condition, problem) => { if (!condition) throw new Error(problem); };
    const find = s => document.querySelector(s);
    const fits = el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight;
    const state = {
      track: 'Drift', code: 'bass: note(38)', error: '', tempo: 120, playing: true,
      parts: [{ name: 'bass', channel: 1 }], targets: { bass: 11 }, tracks: [{ name: 'Wavetable', id: 11 }],
      muted: [], portOn: true, midiPort: 'Strudel4Live 14554', clips: true, armed: [11],
    };
    const reply = () => inlets.state(encodeURIComponent(JSON.stringify(state)));
    try {
      reply();
      check(fits(find('header')), 'Header overflow');
      if (location.search.includes('editor')) {
        check(find('.cm-content').textContent === state.code, 'Draft');
        check(fits(find('.editor-tools')), 'Editor toolbar overflow');
        check(find('#editor-copy').offsetWidth && find('#editor-paste').offsetWidth, 'Clipboard buttons');
        const data = new DataTransfer();
        data.setData('text/plain', '// a\r\n// b\r\n');
        find('.cm-content').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
        check([...document.querySelectorAll('.cm-line')].map(x => x.textContent).join('\n') === '// a\n// b\n' + state.code, 'Line breaks');
        check(!requests.some(r => r[1] === 'code'), 'Paste applied code');
      } else {
        find('[data-tab=parts]').click();
        check(find('.part strong').textContent === 'Armed', 'Arm flag');
        check(fits(find('#part-hint')), 'Parts guidance overflow');
        requests.length = 0;
        find('.pick').click();
        check(requests.some(r => r[1] === 'tracks'), 'No refresh requested');
        check(!find('[data-v="23"]'), 'Unexpected new track');
        await Promise.resolve();
        state.tracks.push({ id: 23, name: 'New <MIDI>' });
        reply();
        check(find('#menu').offsetWidth && find('[data-v="23"]').textContent === 'New <MIDI>', 'First-open refresh');
        find('[data-v="23"]').click();
        check(requests.some(r => r[1] === 'assign' && r[2] === 'bass' && r[3] === 23), 'Wrong assignment');
        state.armed = [];
        state.routeIssues = { 11: 'Waiting for Live input' };
        reply();
        check(find('.part strong').textContent === 'Waiting' && find('#part-hint').textContent.includes('Waiting'), 'Premature reconnect');
        find('.pick').click();
        check(find('[data-v="11"]').textContent.includes('Waiting'), 'Waiting picker');
        state.routeIssues = {};
        reply();
        check(!find('.part strong').textContent && find('[data-v="11"].cur'), 'Stale waiting flag after repair');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        state.routeIssues = { 11: 'Input changed' };
        reply();
        check(!find('#menu').offsetWidth, 'Stale reply reopened menu');
        check(find('.part strong').textContent === 'Reconnect', 'Route flag');
        find('.pick').click();
        check(!find('.item.cur') && find('[data-v="11"]').textContent.includes('Reconnect'), 'Misleading check mark');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        reply();
        check(!find('#menu').offsetWidth, 'Escape failed');
        find('[data-tab=setup]').click();
        check(fits(find('#setup')) && find('#build').offsetWidth, 'Setup');
      }
      finish('PASS');
    } catch (error) { finish(error.message); }
  });
}

const page = join(dir, 'smoke.html');
writeFileSync(page, html.replace('<head>', () => '<head><script>(' + smoke + ')()</script>'));
for (const [mode, size] of [['strip', '540,169'], ['editor', '900,640']]) {
  test('production UI in Chromium · ' + mode, () => {
    const dom = execFileSync(chrome, [
      '--headless', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + join(dir, 'profile-' + mode),
      '--window-size=' + size, '--dump-dom', pathToFileURL(page).href + '?mode=' + mode,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, maxBuffer: 3 * 1024 * 1024 });
    assert.equal(dom.match(/<body[^>]*>([\s\S]*?)<\/body>/)?.[1].slice(0, 500), 'PASS');
  });
}
