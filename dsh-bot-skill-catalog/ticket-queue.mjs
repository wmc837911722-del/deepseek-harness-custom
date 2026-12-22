import { rustCall, withRust } from './rust-core.mjs';

const fits = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
export function canAcquire(used, max, human) {
  if (!fits(used) || !fits(max) || !max || typeof human !== 'boolean') {
    return rustCall('bots.queue.acquire', { used, max, human });
  }
  return Boolean(withRust(wasm => wasm.queue_acquire(used, max, +human)));
}

// Project a snapshot before borrowing Wasm memory. Never invoke a getter
// while the buffer is in use; only copy back one decision byte per row.
export function planQueue(queue, max, used) {
  if (!fits(used) || !fits(max) || !max) {
    return rustCall('bots.queue.plan', { queue, max, used });
  }
  const seen = new Set();
  const flags = new Uint8Array(queue.length);
  for (let i = 0; i < queue.length; i++) {
    const t = queue[i];
    const invalid = typeof t.id !== 'string' || !t.id || seen.has(t.id);
    seen.add(t.id);
    flags[i] = (invalid || t.busy || t.attempted || t.ended ? 1 : 0)
      | (t.started ? 2 : 0) | (t.available === true ? 4 : 0) | (t.held ? 8 : 0)
      | (t.human.length ? 16 : 0) | (t.human.some(Boolean) ? 32 : 0);
  }
  withRust(wasm => {
    const ptr = wasm.reserve_input(flags.length) >>> 0;
    const bytes = new Uint8Array(wasm.memory.buffer, ptr, flags.length);
    bytes.set(flags);
    wasm.queue_plan(used, max);
    flags.set(bytes);
  });
  const plan = [];
  for (let index = 0; index < flags.length; index++) {
    const result = flags[index];
    if (result === 1) plan.push({ index, action: 'stop' });
    else if (result) plan.push({ index, human: Boolean(result & 32), action: (result & 3) === 2 ? 'launch' : 'deliver' });
  }
  return plan;
}

// Native calls can synchronously publish more events. Reserve the entire Rust
// plan and publish per-ticket promises before invoking any controller methods.
// A blocked Session then holds only its own slot, never the whole queue.
export function createTicketQueue({ tickets, store, slots, parkedOf, enabled, stop, launch, deliverParked, warn }) {
  const active = new Map();

  async function run(id, entry, action, held) {
    const t = tickets.get(id);
    if (!t || t.ended) {
      if (!held && action !== 'stop') slots.release(id);
      return;
    }
    if (action === 'stop') {
      if (!store.get(t.botId)) stop(t);
      return;
    }
    if (action === 'launch') {
      if (!await launch(t)) return;
      held = true;
    }
    // An arrival during the last async hand-off must not be lost before
    // this promise settles. Only explicit new input requests another pass.
    while (entry.dirty) {
      entry.dirty = false;
      const current = tickets.get(id);
      if (!current || current.ended || !slots.holds(id) || !parkedOf(current).length) break;
      await deliverParked(current, held);
      held = slots.holds(id);
    }
  }

  // Filling a slot released during this pass may discover another failed
  // delivery. Share the same attempted set until this pass is exhausted.
  // Only the next external wake may retry an unsuccessful delivery.
  function admit(attempted) {
    const started = [];
    if (!enabled()) return started;
    // store.get() checks the roster file's mtime on every call. Take one
    // snapshot per admission, never across awaits or a subsequent wake.
    let roster;
    const queue = [];
    for (const t of tickets.open()) {
      if (active.has(t.id) || attempted.has(t.id)) continue;
      const started = Boolean(t.startedAt);
      if (!started && !roster && store.list) roster = new Set(store.list().map(bot => bot.id));
      queue.push({
        id: t.id, started, ended: Boolean(t.ended), held: slots.holds(t.id),
        available: !started && (roster ? roster.has(t.botId) : Boolean(store.get(t.botId))),
        human: parkedOf(t).map(message => Boolean(message.human)),
      });
    }
    if (queue.length) {
      const plan = planQueue(queue, slots.max(), slots.count());
      for (const { index, action, human } of plan) {
        const { id, held } = queue[index];
        if (action !== 'stop' && !slots.acquire(id, { human })) continue;
        const entry = { dirty: action === 'deliver' };
        attempted.add(id);
        active.set(id, entry);
        let refill = [];
        entry.done = Promise.resolve().then(() => run(id, entry, action, held)).finally(() => {
          active.delete(id);
          // A failed launch or retained parked wake may release its slot
          // without the usual end callback. Join only fresh admissions to
          // avoid cycles when two independent workers finish together.
          if (entry.dirty) void pump(id).catch(warn);
          if (action !== 'stop' && !slots.holds(id)) refill = admit(attempted);
        });
        // A targeted caller observes this ticket only. A full recovery pass
        // also observes its refills, even when the initiator has gone away.
        entry.pass = entry.done.then(() => Promise.all(refill));
        void entry.pass.catch(warn);
        started.push(entry.pass);
      }
    }
    return started;
  }

  async function pump(waitFor) {
    admit(new Set());
    // A caller opening a specific ticket waits for just that delivery.
    // Recovery callers still wait for the full pass.
    if (waitFor) await active.get(waitFor)?.done;
    else await Promise.all([...active.values()].map(entry => entry.pass));
  }

  async function scheduleParked(t) {
    const running = active.get(t.id);
    if (running) running.dirty = true;
    else void pump(t.id).catch(warn);
    await active.get(t.id)?.done;
  }
  return { pump, scheduleParked };
}
