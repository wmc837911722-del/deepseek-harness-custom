// Run with node benchmark-queue.mjs path/to/previous/package path/to/new/package.
// Each sample opens a fresh Bot store, queues four tickets, then times the
// package's real apply().pump() path, including WebAssembly if present.
// Session lookup uses synthetic local I/O. No model, network or real profile.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const packages = process.argv.slice(2).map(p => resolve(p));
if (packages.length !== 2) throw new Error('Supply previous and new unpacked Bot package directories');
const samples = 30, warmups = 3, tickets = 4;
const metrics = values => {
  const sorted = [...values].sort((a,b) => a - b);
  const at = fraction => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(3));
  return { p50: at(0.50), p95: at(0.95) };
};

async function sample(apply, latency) {
  const home = mkdtempSync(join(tmpdir(), 'bots-queue-bench-'));
  process.env.DSH_HOME = home;
  try {
    const cache = join(home, 'cache/bots');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'seeded'), '');
    const received = [];
    let firstStart, lastStart, lastDone, maxWait = 0;
    let active = 0, peak = 0;
    const agents = new Map();
    const services = {
      agents: { get: id => agents.get(id), list: () => [...agents.values()] },
      sessionController: {
        async resolveAgent(id) {
          peak = Math.max(peak, ++active);
          const begin = performance.now();
          firstStart ??= begin;
          lastStart = begin;
          if (latency) await wait(latency);
          lastDone = performance.now();
          maxWait = Math.max(maxWait, lastDone - begin);
          active--;
          const instance = { session: { id, snapshotEvents: () => [] }, ctx: { get() {} },
            status: 'idle', pending: [], steer(message) { received.push([id, message.id]); } };
          agents.set(id, instance);
          return { agent: instance };
        },
      },
    };
    const ctx = { get: key => services[key], effect() {}, on() {} };
    const api = apply(ctx, {}, { prices: false, home, env: {}, setTimeout: () => 0, clearTimeout() {} });
    api.slots.setMax(tickets);
    const work = Array.from({ length: tickets }, (_,n) => {
      const worker = api.store.save({ handle: 'bot-' + n, name: 'worker-' + n, sessionId: 'home-' + n });
      return api.tickets.create({ title: 'Queue sample', text: 'Synthetic task', botId: worker.id, requester: { kind: 'user' } });
    });
    const cpu = process.cpuUsage();
    const start = performance.now();
    await Promise.all([api.pump(), api.pump()]);
    const elapsed = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    assert.equal(api.slots.count(), tickets);
    assert.deepEqual(received.sort(), work.map(t => ['ticket-' + t.id, 'bots:assign:' + t.id]).sort());
    assert.ok(firstStart >= start && lastDone >= lastStart);
    return { elapsed, lookupSpanMs: lastDone - firstStart, launchSpreadMs: lastStart - firstStart,
      maxWaitMs: maxWait, frontMs: firstStart - start, tailMs: elapsed - (lastDone - start),
      cpuMs: (user + system) / 1000, peak };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const root = mkdtempSync(join(tmpdir(), 'bots-queue-boot-'));
try {
  process.env.DSH_HOME = root;
  const builds = await Promise.all(packages.map(async pkg => ({
    apply: (await import(pathToFileURL(join(pkg, 'index.js')))).apply,
    version: JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version,
  })));
  const report = { node: process.version, platform: process.platform, arch: process.arch, samples, warmups, tickets, scenarios: [] };
  for (const lookupMs of [0, 6]) {
    const times = [[], []];
    for (let i = -warmups; i < samples; i++) {
      for (const b of i % 2 ? [1, 0] : [0, 1]) {
        const stats = await sample(builds[b].apply, lookupMs);
        if (i >= 0) times[b].push(stats);
      }
    }
    report.scenarios.push({
      syntheticLookupMs: lookupMs, results: times.map((rows, i) => ({
        version: builds[i].version, assignmentsVerified: rows.length * tickets,
        wallMs: metrics(rows.map(r => r.elapsed)), cpuMs: metrics(rows.map(r => r.cpuMs)),
        ...Object.fromEntries(['lookupSpanMs', 'launchSpreadMs', 'maxWaitMs', 'frontMs', 'tailMs']
          .map(key => [key, metrics(rows.map(row => row[key]))])),
        peakLookups: Math.max(...rows.map(r => r.peak)),
      })),
    });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
