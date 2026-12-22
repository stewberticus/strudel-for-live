import assert from 'node:assert/strict';

/** Check the serialized .amxd, including the two directions of each Max connection. */
export function assertSliderPatch(main) {
  const boxes = main.boxes.map(({ box }) => box);
  const connected = (src, outlet, dst) => main.lines.some(({ patchline: { source, destination } }) =>
    source[0] === src.id && source[1] === outlet && destination[0] === dst.id && destination[1] === 0);
  const v8 = boxes.find(b => b.text === 'v8 strudel-device.js');
  const route = boxes.find(b => b.text === 'route s1 s2 s3 s4 s5 s6 s7 s8');
  const strip = boxes.find(b => b.maxclass === 'jweb');
  assert.ok(connected(v8, 3, route));
  const dials = boxes.filter(b => b.maxclass === 'live.dial');
  assert.equal(dials.length, 8);
  for (let i = 0; i < dials.length; i++) {
    const slot = i + 1;
    const dial = dials.find(b => b.varname === 'slider' + slot);
    const settings = dial.saved_attribute_attributes.valueof;
    assert.equal(dial.parameter_enable, 1);
    assert.equal(dial.parameter_mappable, 1);
    assert.equal(settings.parameter_invisible, 0, 'dial must be automatable in Live');
    assert.equal(settings.parameter_type, 0, 'float');
    assert.deepEqual([settings.parameter_mmin, settings.parameter_mmax, settings.parameter_steps], [0, 1, 0]);
    const names = ['Slider ' + slot, 'S' + slot];
    assert.deepEqual([settings.parameter_longname, settings.parameter_shortname], names);
    assert.deepEqual(main.parameters[dial.id], [...names, 0]);
    assert.equal(dial.presentation, 1);
    const [x, y, w, h] = dial.presentation_rect;
    assert.ok(x >= strip.presentation_rect[0] + strip.presentation_rect[2]);
    assert.ok(x + w <= main.devicewidth && y >= 0 && y + h <= main.openrect[3]);
    const prepend = boxes.find(b => b.text === 'prepend s4ldial ' + slot);
    assert.ok(connected(route, i, dial));
    assert.ok(connected(dial, 1, prepend));
    assert.ok(connected(prepend, 0, v8));
  }
}
