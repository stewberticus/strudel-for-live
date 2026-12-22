// Browser/Node globals that Max's v8 object doesn't have but Strudel touches.
// Imported first by every v8 entry point.
declare const Task: any;
declare const post: (...args: unknown[]) => void;

const g = globalThis as any;

if (typeof g.performance === 'undefined') {
  const t0 = Date.now();
  g.performance = { now: () => Date.now() - t0, timeOrigin: t0 };
}

if (typeof g.queueMicrotask === 'undefined') {
  g.queueMicrotask = (fn: () => void) => { Promise.resolve().then(fn); };
}

// Max has no setTimeout; Task runs a function after a delay on Max's scheduler.
if (typeof g.setTimeout === 'undefined') {
  let next = 1;
  const tasks = new Map<number, any>();
  g.setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = next++;
    const t = new Task(() => { tasks.delete(id); fn(...args); });
    tasks.set(id, t);
    t.schedule(Math.max(0, Number(ms) || 0));
    return id;
  };
  g.clearTimeout = (id: number) => { tasks.get(id)?.cancel(); tasks.delete(id); };
  g.setInterval = (fn: () => void, ms = 0) => {
    const id = next++;
    const t = new Task(fn);
    t.interval = Math.max(1, Number(ms) || 1);
    tasks.set(id, t);
    t.repeat();
    return id;
  };
  g.clearInterval = g.clearTimeout;
}

if (typeof g.console === 'undefined' || typeof g.console.log !== 'function') {
  const out = (...a: unknown[]) => post(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n');
  g.console = { log: out, info: out, warn: out, error: out, debug: () => {} };
}

export {};
