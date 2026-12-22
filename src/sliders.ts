/** A numbered Live parameter is always continuous. Only its musical value is stepped. */
export interface Slider {
  slot: number;
  name: string;
  min: number;
  max: number;
  step?: number;
  initial: number;
  normalized: number;
  value: number;
}

const SLOT_COUNT = 8;
const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));

function validRange({ min, max, step }: Pick<Slider, 'min' | 'max' | 'step'>): boolean {
  return Number.isFinite(min) && Number.isFinite(max) && max > min && Number.isFinite(max - min)
    && (step === undefined || (Number.isFinite(step) && step > 0 && Number.isFinite((max - min) / step)));
}

function atPosition(binding: Omit<Slider, 'value' | 'normalized'>, normalized: number): Slider {
  const { min, max, step } = binding;
  let value = min + (max - min) * normalized;
  if (step !== undefined) {
    // Correct floating-point ties such as 0.15 / 0.1 reporting just under 1.5.
    const steps = Number(((value - min) / step).toPrecision(15));
    value = min + Math.round(steps) * step;
  }
  // Keep familiar decimal steps such as 0.1 readable in the editor.
  value = clamp(Number(value.toPrecision(15)), min, max);
  return { ...binding, normalized, value };
}

/** Rebuild derived values from untrusted set data. Ignore malformed or duplicate bindings. */
export function restoreSliders(raw: unknown): Slider[] {
  if (!Array.isArray(raw) || raw.length > SLOT_COUNT) return [];
  const sliders: Slider[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { slot, name, min, max, step, initial, normalized } = item;
    if (!Number.isInteger(slot) || slot < 1 || slot > SLOT_COUNT || sliders.some(s => s.slot === slot)) continue;
    if (typeof name !== 'string' || !/^(?:[\w$]{1,64}|Slider [1-8])$/.test(name)) continue;
    if (!validRange({ min, max, step }) || !Number.isFinite(initial) || initial < min || initial > max) continue;
    if (!Number.isFinite(normalized) || normalized < 0 || normalized > 1) continue;
    sliders.push(atPosition({ slot, name, min, max, step, initial }, normalized));
  }
  return sliders.sort((a, b) => a.slot - b.slot);
}

/** Return a new snapshot for a dial movement. Invalid or redundant messages are no-ops. */
export function moveSlider(sliders: Slider[], slot: number, normalized: number): Slider[] {
  const current = sliders.find(s => s.slot === slot);
  if (!current || !Number.isFinite(normalized)) return sliders;
  const position = clamp(normalized, 0, 1);
  if (current.normalized === position) return sliders;
  return sliders.map(s => s === current ? atPosition(s, position) : s);
}

function sameBinding(a: Slider, b: Omit<Slider, 'normalized' | 'value'>): boolean {
  return a.slot === b.slot && a.name === b.name && a.min === b.min && a.max === b.max
    && a.step === b.step && a.initial === b.initial;
}

/** Dial events can arrive while Apply is evaluating. Carry them over only for
 * the same controls, never into a different parameter that reused a slot. */
export function rebaseSliders(bindings: Slider[], pending: Slider[] | null): Slider[] | null {
  if (!pending) return null;
  const next = bindings.map(s => pending.find(p => sameBinding(s, p)) ?? s);
  return next.some((s, i) => s.normalized !== bindings[i].normalized) ? next : null;
}

/** Outlet 3 feeds route s1 ... s8. Max's set message updates the dial without an output loop. */
export function syncSliders(sliders: readonly Slider[], previous: readonly Slider[],
  send: (route: string, message: string, value: number) => void): void {
  for (let slot = 1; slot <= SLOT_COUNT; slot++) {
    const current = sliders.find(s => s.slot === slot);
    const old = previous.find(s => s.slot === slot);
    if (!!current !== !!old) send('s' + slot, 'active', current ? 1 : 0);
    if (current?.normalized !== old?.normalized) send('s' + slot, 'set', current?.normalized ?? 0);
  }
}

/** Strudel rewrites slider(...) to sliderWithID('slider_<first argument offset>', ...).
 * Use these offsets for source order, and evaluated arguments for signed or computed ranges. */
export function bindSliders(code: string, widgets: { type: string; from: number }[], previous: readonly Slider[]) {
  const controls = widgets.filter(w => w.type === 'slider').sort((a, b) => a.from - b.from);
  if (controls.length > SLOT_COUNT) throw new Error('Use at most 8 slider() controls per device.');
  const bindings = new Map<number, Slider>();
  function resolve(id: string, initial: number, min = 0, max = 1, step?: number): number {
    const slot = controls.findIndex(w => id === 'slider_' + w.from) + 1;
    if (!slot) return initial;
    const existing = bindings.get(slot);
    if (existing) return existing.value;
    if (!Number.isFinite(initial) || !validRange({ min, max, step })) {
      throw new Error(`Slider ${slot} needs a finite value, increasing range and positive step.`);
    }
    // Prefer a variable name or the surrounding control, e.g. .velocity(slider(...)).
    const from = controls[slot - 1].from;
    const prefix = code.slice(Math.max(0, from - 128), from);
    const name = /([\w$]{1,64})\s*[=(]\s*slider\s*\(\s*$/.exec(prefix)?.[1] ?? 'Slider ' + slot;
    const binding = { slot, name, min, max, step, initial: clamp(initial, min, max) };
    const old = previous.find(s => sameBinding(s, binding));
    const slider = atPosition(binding, old?.normalized ?? (binding.initial - min) / (max - min));
    bindings.set(slot, slider);
    return slider.value;
  }
  function snapshot() {
    // Some callbacks run only at query time. Don't run user code early or silently
    // shift the remaining calls into different automation lanes.
    const missing = controls.map((_, i) => i + 1).filter(slot => !bindings.has(slot));
    const sliderWarning = missing.length
      ? `${missing.map(slot => 'S' + slot).join(', ')} did not run on Apply. Declare slider() in a top-level const to automate it.`
      : undefined;
    const sliders = [...bindings.values()].sort((a, b) => a.slot - b.slot).map(s => ({ ...s }));
    return { sliders, sliderWarning };
  }
  return { resolve, snapshot };
}
