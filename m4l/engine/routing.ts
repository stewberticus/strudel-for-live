// Temporary input routes for auditioning code. Keep the musician's previous input
// and only restore a route while the device still owns it.
import { destination } from './append.js';
declare const LiveAPI: any;
declare const post: (message: string) => void;

interface Input { display_name: string; identifier: string | number }
interface Route { type: Input; channel?: Input; monitor: number }
// Live's numeric routing identifiers can change as ports appear. Only keep
// labels for the last route this device successfully set, never a track ID.
export interface InputHint { port?: string; channel?: string; monitor: number }
export class InputChanged extends Error {
  constructor(reason = 'Input changed in Live.') {
    super(reason + ' Choose the track again in Parts to reconnect.');
  }
}

// The virtual port can be open in Node before Live lists it. Retain the
// original input so a delayed connection cannot override a manual change.
export class PortPending extends Error {
  constructor(port: string, readonly input: Route) {
    super(`"${port}" is not available in Live's MIDI inputs`);
  }
}

function dictionary(t: any, key: string) {
  const raw = t.get(key);
  const text = Array.isArray(raw) ? raw.join(' ') : String(raw);
  const at = text.indexOf('{');
  if (at < 0) throw new Error(`Can't read ${key} from Live`);
  const obj = JSON.parse(text.slice(at));
  return obj[key] ?? obj;
}

function read(t: any): Route {
  const type = dictionary(t, 'input_routing_type');
  const channel = dictionary(t, 'input_routing_channel');
  const monitor = Number(t.get('current_monitoring_state'));
  if (type.identifier == null || ![0, 1, 2].includes(monitor)) throw new Error('Cannot verify the current MIDI input');
  return { type, channel: channel.identifier == null ? undefined : channel, monitor };
}

const disconnected = (r: Route) => r.type.display_name === '' && r.type.identifier === 0;

function restore(t: any, previous: Route) {
  // After reopening, a vanished virtual port has an empty name and identifier
  // 0. Writing that dictionary back selects All Ins, potentially with Monitor In.
  if (disconnected(previous)) {
    const types: Input[] = dictionary(t, 'available_input_routing_types');
    const none = types.find(x => x.display_name === 'No Input');
    t.set('current_monitoring_state', none ? 1 : 2);
    if (none) t.set('input_routing_type', none);
    else throw new Error('Previous MIDI input unavailable. Monitoring is off. Choose an input in Live.');
    return;
  }
  t.set('current_monitoring_state', previous.monitor);
  t.set('input_routing_type', previous.type);
  if (previous.channel) t.set('input_routing_channel', previous.channel);
}

function matches(a: Route, b: Route) {
  return a.type.identifier === b.type.identifier && a.type.display_name === b.type.display_name
    && a.channel?.identifier === b.channel?.identifier && a.channel?.display_name === b.channel?.display_name
    && a.monitor === b.monitor;
}

const routes = new Map<number, { previous: Route; applied: Route }>();

export function ownedInput(id: number): InputHint | undefined {
  const applied = routes.get(id)?.applied;
  if (applied) return { port: applied.type.display_name, channel: applied.channel?.display_name, monitor: applied.monitor };
}

// Match the selection separately from availability. Live can still list
// the saved port long after its node.script process has exited.
function matchesSavedInput(old: Route, hint: InputHint, label: string) {
  if (old.monitor !== hint.monitor) return false;
  const channel = old.channel?.display_name;
  if (channel && channel !== (hint.channel ?? label)) return false;
  return disconnected(old) || (!!hint.port && old.type.display_name === hint.port);
}

/** Release a track when its part disappears or moves, or the port is turned off. */
export function releaseExcept(keep: Set<number>, port: string, blocked: Set<number>) {
  let failure: unknown;
  for (const [id, route] of routes) {
    if (keep.has(id)) continue;
    routes.delete(id);
    // A Node restart can leave a matching snapshot for a port we no longer own.
    if (blocked.has(id) || route.applied.type.display_name !== port) continue;
    try {
      const t = new LiveAPI(`id ${id}`);
      if (Number(t.id) !== id) continue;
      if (matches(read(t), route.applied)) restore(t, route.previous);
      else blocked.add(id);
    } catch (e) { failure ??= e; }
  }
  if (failure) throw failure;
}

/** Monitor In for code, Auto for clips. A manual routing change takes precedence over
 * automatic updates. An explicit assignment in Parts can take ownership again. */
export function routeTrack(id: number, port: string, channel: number, clips: boolean,
  { explicit, pending, reconnect, lastAttempt }: {
    explicit?: boolean; pending?: PortPending; reconnect?: InputHint; lastAttempt?: boolean;
  } = {}) {
  const t = new LiveAPI(`id ${id}`);
  if (destination(t).id !== id || Number(t.get('has_midi_input')) !== 1) throw new Error('MIDI track not found');
  const old = read(t);
  let route = routes.get(id);
  const monitor = clips ? 1 : 0;
  const label = `Ch. ${channel}`;
  const current = old.type.display_name === port && old.channel?.display_name === label && old.monitor === monitor;
  const unchanged = route && matches(old, route.applied);
  if (unchanged && current) return false;
  const types: Input[] = dictionary(t, 'available_input_routing_types');
  const type = types.find((x) => x.display_name === port);
  const changed = (route && !unchanged) || (pending && !matches(old, pending.input));
  const recovering = !explicit && reconnect && (!unchanged || old.type.display_name !== port);
  if (explicit && changed) route = undefined;
  else if (recovering) {
    const savedListed = !!reconnect.port && types.some(t => t.display_name === reconnect.port);
    // Live's MIDI log doesn't show the actual chooser read by Max. Record the
    // first and decisive snapshots locally, outside the transport loop.
    if (!pending || changed || lastAttempt || (type && !savedListed)) {
      post('[strudel] reconnect ' + JSON.stringify({ id, saved: reconnect, savedListed, selected: old,
        port, portListed: !!type }) + '\n');
    }
    if (old.type.display_name === port) {
      // A manual edit during verification can coincide with the mode or
      // channel now being requested. Compare against our last write too.
      const applied = route?.applied;
      if (!current || (applied?.type.display_name === port &&
          (old.monitor !== applied.monitor || old.channel?.display_name !== applied.channel?.display_name))) {
        throw new InputChanged();
      }
    } else if (matchesSavedInput(old, reconnect, label)) {
      // Live may list the previous process for over a second on reopen.
      // Wait without writing, even if both ports appear. A persistent
      // listing could belong to a different instance reusing the old PID.
      if (savedListed && reconnect.port !== port) {
        if (!lastAttempt) throw new PortPending(port, old);
        throw new InputChanged(`Live still lists "${reconnect.port}".`);
      }
    } else {
      // Before the Set has finished loading Live can still show the default
      // chooser or a stale label from a v4 Set. Wait for evidence, never write
      // over those choices if they remain selected.
      const stale = !reconnect.port && /^Strudel4Live [1-9]\d*$/.test(old.type.display_name)
        && !types.some(input => input.display_name === old.type.display_name);
      if (!lastAttempt && !route && !changed && (old.type.display_name === 'All Ins' || stale)) {
        throw new PortPending(port, old);
      }
      throw new InputChanged();
    }
  } else if (changed) throw new InputChanged();
  if (!type) throw new PortPending(port, old);
  // Never write an obsolete input ID back on release or mistake it for All Ins.
  const previous = recovering ? { type: { display_name: '', identifier: 0 }, monitor: 1 } : old;
  try {
    const switchType = old.type.identifier !== type.identifier || old.type.display_name !== port;
    if (switchType) t.set('input_routing_type', type);
    const channels: Input[] = dictionary(t, 'available_input_routing_channels');
    const ch = channels.find((x) => x.display_name === label);
    if (!ch) throw new Error(`No ${label} on "${port}"`);
    if (switchType || old.channel?.identifier !== ch.identifier || old.channel?.display_name !== label) t.set('input_routing_channel', ch);
    if (old.monitor !== monitor) t.set('current_monitoring_state', monitor);
    const applied = { type, channel: ch, monitor };
    if (!matches(read(t), applied)) throw new Error('Live did not apply the MIDI input');
    routes.set(id, { previous: route?.previous ?? previous, applied });
    return true;
  } catch (e) {
    restore(t, recovering && !current ? previous : old);
    throw e;
  }
}
