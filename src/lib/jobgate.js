"use strict";
// jobgate.js — Heavy-job RAM/CPU coordinator for single-container deployments.
//
// Coordinates the handful of memory- and CPU-heavy background/admin jobs (blackbox model training,
// heap snapshots, Congress scanned-PDF OCR, 13F SQLite finalization, SQLite VACUUM backups) so they
// never pile on top of each other and OOM-kill the container.
//
// Fast-path user features (Oracle/MCP, AI reports, indicators, live alerts, Partner API v1, charts)
// do NOT go through this gate.
//
// Design:
//   - Memory-budgeted admission control using live process RSS + in-flight reserved MB against the
//     detected Linux cgroup memory limit (or JOBGATE_BUDGET_MB). When no container limit is detected
//     (local dev / CI), exclusivity, concurrency, priority, and timeouts still apply without false
//     memory-pressure deferrals.
//   - Priority queue: operator on-demand (heapsnap) > OCR > 13F > VACUUM > blackbox batch training.
//   - Exclusive mode for the biggest spikes (blackbox, heapsnap): waits for other heavy jobs to drain
//     and holds new heavy jobs until done.
//   - Coalescing by optional coalesceKey: duplicate queued triggers share one execution.
//   - Watchdog lease timeout: a wedged worker can never deadlock the queue.
//   - Zero dependencies; JOBGATE_DISABLED=1 passes straight through.

const fs = require("fs");

const MB = 1024 * 1024;
const MAX_RECENT = 12;

const PROFILES = Object.freeze({
  heapsnap: Object.freeze({ estMb: 500, priority: 90, exclusive: true,  timeoutMs: 5 * 60e3,  maxWaitMs: 5 * 60e3 }),
  ocr:      Object.freeze({ estMb: 250, priority: 60, exclusive: false, timeoutMs: 12 * 60e3, maxWaitMs: 20 * 60e3 }),
  t13f:     Object.freeze({ estMb: 200, priority: 50, exclusive: false, timeoutMs: 8 * 60e3,  maxWaitMs: 15 * 60e3 }),
  vacuum:   Object.freeze({ estMb: 180, priority: 40, exclusive: false, timeoutMs: 10 * 60e3, maxWaitMs: 20 * 60e3 }),
  blackbox: Object.freeze({ estMb: 700, priority: 30, exclusive: true,  timeoutMs: 30 * 60e3, maxWaitMs: 45 * 60e3 }),
});

function readCgroupLimitMb() {
  // cgroup v2
  try {
    const raw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    if (raw && raw !== "max") {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 64 * MB && n < 64 * 1024 * MB) return Math.round(n / MB);
    }
  } catch (_) {}
  // cgroup v1
  try {
    const raw = fs.readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8").trim();
    const n = Number(raw);
    if (Number.isFinite(n) && n > 64 * MB && n < 64 * 1024 * MB) return Math.round(n / MB);
  } catch (_) {}
  return null;
}

function defaultRssMb() {
  try { return Math.round(process.memoryUsage().rss / MB); } catch (_) { return 0; }
}

function createJobGate(opts) {
  opts = opts || {};
  const nowFn = opts.now || Date.now;
  const rssMbFn = opts.rssMb || defaultRssMb;
  const logFn = typeof opts.log === "function" ? opts.log : () => {};

  const maxConcurrent = Math.max(1, Number(opts.maxConcurrent) || 2);
  const recheckMs = Math.max(50, Number(opts.recheckMs) || 15e3);
  const highWaterPct = Math.min(0.98, Math.max(0.5, Number(opts.highWaterPct) || 0.85));
  const unrefTimers = opts.unrefTimers !== false;

  // Container limit detection (explicit opt -> env -> cgroup -> null on unconstrained dev hosts)
  let containerLimitMb = null;
  let limitSource = "none";
  if (Number.isFinite(opts.containerLimitMb) && opts.containerLimitMb > 0) {
    containerLimitMb = Math.round(opts.containerLimitMb);
    limitSource = "option";
  } else if (process.env.JOBGATE_BUDGET_MB && Number(process.env.JOBGATE_BUDGET_MB) > 0) {
    containerLimitMb = Math.round(Number(process.env.JOBGATE_BUDGET_MB));
    limitSource = "env";
  } else {
    const cg = opts.readCgroup === false ? null : readCgroupLimitMb();
    if (cg) { containerLimitMb = cg; limitSource = "cgroup"; }
  }

  const reserveMb = Number.isFinite(opts.reserveMb)
    ? Math.max(0, Math.round(opts.reserveMb))
    : (containerLimitMb ? Math.min(256, Math.round(containerLimitMb * 0.12)) : 0);
  const budgetMb = containerLimitMb ? Math.max(128, containerLimitMb - reserveMb) : null;

  let seq = 0;
  const inFlight = new Map(); // id -> lease record
  const queue = [];           // pending entries sorted by priority desc, enqueuedAt asc
  const recent = [];          // last MAX_RECENT finished runs
  let recheckTimer = null;

  const stats = {
    admitted: 0,
    completed: 0,
    failed: 0,
    coalesced: 0,
    deferred: 0,
    timedOut: 0,
    peakReservedMb: 0,
  };

  function reservedMb() {
    let sum = 0;
    for (const l of inFlight.values()) sum += l.estMb;
    return sum;
  }

  function hasExclusiveInFlight() {
    for (const l of inFlight.values()) if (l.exclusive) return true;
    return false;
  }

  function clearRecheck() {
    if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null; }
  }

  function scheduleRecheck(delayMs) {
    const ms = Math.max(10, Number.isFinite(delayMs) ? delayMs : recheckMs);
    if (recheckTimer || !queue.length) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      drain();
    }, ms);
    if (unrefTimers && recheckTimer && typeof recheckTimer.unref === "function") recheckTimer.unref();
  }

  function pushRecent(rec) {
    recent.unshift(rec);
    if (recent.length > MAX_RECENT) recent.length = MAX_RECENT;
  }

  function canAdmit(entry) {
    const liveRss = rssMbFn();
    const res = reservedMb();

    if (inFlight.size > 0) {
      if (entry.exclusive || hasExclusiveInFlight()) return { ok: false, reason: "exclusive" };
      if (inFlight.size >= maxConcurrent) return { ok: false, reason: "concurrency" };
      if (budgetMb != null && liveRss + res + entry.estMb > budgetMb) return { ok: false, reason: "budget" };
      return { ok: true };
    }

    // Nothing in flight: operator-priority jobs (>= 80) always proceed; background jobs defer if
    // process RSS is already above the container high-water mark.
    if (containerLimitMb != null && entry.priority < 80) {
      const highWaterMb = Math.round(containerLimitMb * highWaterPct);
      if (liveRss >= highWaterMb) return { ok: false, reason: "rss_pressure" };
    }
    return { ok: true };
  }

  function sortQueue() {
    queue.sort((a, b) => (b.priority - a.priority) || (a.enqueuedAt - b.enqueuedAt) || (a.id - b.id));
  }

  function expireWaiters() {
    const t = nowFn();
    for (let i = queue.length - 1; i >= 0; i--) {
      const entry = queue[i];
      if (entry.maxWaitMs > 0 && t - entry.enqueuedAt >= entry.maxWaitMs) {
        queue.splice(i, 1);
        stats.timedOut++;
        const err = new Error("jobgate: " + entry.kind + " waited " + Math.round((t - entry.enqueuedAt) / 1000) + "s in queue (limit " + Math.round(entry.maxWaitMs / 1000) + "s)");
        err.code = "JOBGATE_QUEUE_TIMEOUT";
        pushRecent({
          kind: entry.kind, label: entry.label, waitMs: t - entry.enqueuedAt, runMs: 0,
          estMb: entry.estMb, ok: false, error: err.message, at: t,
        });
        entry.reject(err);
      }
    }
  }

  function startEntry(entry) {
    const startedAt = nowFn();
    const waitMs = Math.max(0, startedAt - entry.enqueuedAt);
    const lease = {
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      estMb: entry.estMb,
      priority: entry.priority,
      exclusive: entry.exclusive,
      enqueuedAt: entry.enqueuedAt,
      startedAt,
      waitMs,
      released: false,
      timedOut: false,
      timer: null,
    };

    inFlight.set(lease.id, lease);
    stats.admitted++;
    const curRes = reservedMb();
    if (curRes > stats.peakReservedMb) stats.peakReservedMb = curRes;

    const release = (ok, err) => {
      if (lease.released) return;
      lease.released = true;
      if (lease.timer) { clearTimeout(lease.timer); lease.timer = null; }
      inFlight.delete(lease.id);
      const endAt = nowFn();
      const runMs = Math.max(0, endAt - lease.startedAt);
      if (ok) stats.completed++; else stats.failed++;
      pushRecent({
        kind: lease.kind,
        label: lease.label,
        waitMs: lease.waitMs,
        runMs,
        estMb: lease.estMb,
        rssMb: rssMbFn(),
        ok: !!ok,
        error: err ? String((err && err.message) || err).slice(0, 180) : null,
        at: endAt,
      });
      drain();
    };

    const ac = new AbortController();
    let settled = false;
    const settleResolve = (val) => { if (settled) return; settled = true; entry.resolve(val); };
    const settleReject = (err) => { if (settled) return; settled = true; entry.reject(err); };

    if (entry.timeoutMs > 0) {
      lease.timer = setTimeout(() => {
        if (lease.released) return;
        lease.timedOut = true;
        stats.timedOut++;
        const err = new Error("lease watchdog timeout (" + Math.round(entry.timeoutMs / 1000) + "s)");
        err.code = "JOBGATE_LEASE_TIMEOUT";
        logFn("jobgate: lease watchdog released " + lease.kind + " (" + lease.label + ") after " + Math.round(entry.timeoutMs / 1000) + "s");
        try { ac.abort(err); } catch (_) {}
        release(false, err);
        settleReject(err);
      }, entry.timeoutMs);
      if (unrefTimers && lease.timer && typeof lease.timer.unref === "function") lease.timer.unref();
    }

    Promise.resolve()
      .then(() => entry.fn({
        id: lease.id,
        kind: lease.kind,
        waitMs: lease.waitMs,
        estMb: lease.estMb,
        isTimedOut: () => lease.timedOut,
        signal: ac.signal,
      }))
      .then(
        (val) => { release(true, null); settleResolve(val); },
        (err) => { release(false, err); settleReject(err); },
      );
  }

  function drain() {
    expireWaiters();
    if (!queue.length) { clearRecheck(); return; }
    sortQueue();

    let deferredAny = false;
    let i = 0;
    while (i < queue.length) {
      const entry = queue[i];
      const check = canAdmit(entry);
      if (check.ok) {
        queue.splice(i, 1);
        startEntry(entry);
        // Re-evaluate from head after admitting in case remaining jobs can also fit or must wait
        i = 0;
        continue;
      }
      if (check.reason === "rss_pressure" || check.reason === "budget") {
        if (!entry._deferredCounted) {
          entry._deferredCounted = true;
          stats.deferred++;
          logFn("jobgate: deferring " + entry.kind + " (" + check.reason + ", rss=" + rssMbFn() + "MB, reserved=" + reservedMb() + "MB, budget=" + (budgetMb == null ? "none" : budgetMb + "MB") + ")");
        }
        deferredAny = true;
      }
      // If the highest-priority waiting job is exclusive, don't let lower-priority jobs starve it
      if (entry.exclusive) break;
      i++;
    }

    clearRecheck();
    if (queue.length) {
      const t = nowFn();
      let soonest = Infinity;
      for (const e of queue) {
        if (e.maxWaitMs > 0) soonest = Math.min(soonest, Math.max(10, e.enqueuedAt + e.maxWaitMs - t));
      }
      if (deferredAny || inFlight.size === 0) {
        scheduleRecheck(Math.min(recheckMs, soonest));
      } else if (Number.isFinite(soonest)) {
        scheduleRecheck(soonest);
      }
    }
  }

  function run(jobOpts, fn) {
    if (typeof jobOpts === "string") jobOpts = { kind: jobOpts };
    const o = jobOpts || {};
    if (process.env.JOBGATE_DISABLED === "1" || o.bypass) {
      return Promise.resolve().then(() => fn({ id: 0, kind: o.kind || "custom", waitMs: 0, estMb: 0, isTimedOut: () => false, signal: new AbortController().signal }));
    }

    const kind = String(o.kind || "custom");
    const prof = PROFILES[kind] || {};
    const estMb = Number.isFinite(o.estMb) ? Math.max(0, Math.round(o.estMb)) : (prof.estMb || 150);
    const priority = Number.isFinite(o.priority) ? o.priority : (prof.priority != null ? prof.priority : 50);
    const exclusive = typeof o.exclusive === "boolean" ? o.exclusive : !!prof.exclusive;
    const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : (prof.timeoutMs != null ? prof.timeoutMs : 10 * 60e3);
    const maxWaitMs = Number.isFinite(o.maxWaitMs) ? o.maxWaitMs : (prof.maxWaitMs != null ? prof.maxWaitMs : 15 * 60e3);
    const label = String(o.label || kind).slice(0, 80);
    const coalesceKey = o.coalesceKey ? String(o.coalesceKey) : null;

    if (coalesceKey) {
      const existing = queue.find((e) => e.coalesceKey === coalesceKey);
      if (existing) {
        stats.coalesced++;
        return existing.promise;
      }
    }

    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const entry = {
      id: ++seq,
      kind,
      label,
      estMb,
      priority,
      exclusive,
      timeoutMs,
      maxWaitMs,
      coalesceKey,
      enqueuedAt: nowFn(),
      fn,
      promise,
      resolve,
      reject,
      _deferredCounted: false,
    };

    queue.push(entry);
    drain();
    return promise;
  }

  function status() {
    const t = nowFn();
    const liveRss = rssMbFn();
    return {
      disabled: process.env.JOBGATE_DISABLED === "1",
      rssMb: liveRss,
      containerLimitMb,
      limitSource,
      reserveMb,
      budgetMb,
      maxConcurrent,
      reservedMb: reservedMb(),
      active: [...inFlight.values()].map((l) => ({
        id: l.id,
        kind: l.kind,
        label: l.label,
        estMb: l.estMb,
        priority: l.priority,
        exclusive: l.exclusive,
        waitMs: l.waitMs,
        elapsedMs: Math.max(0, t - l.startedAt),
      })),
      queued: queue.map((e) => ({
        id: e.id,
        kind: e.kind,
        label: e.label,
        estMb: e.estMb,
        priority: e.priority,
        exclusive: e.exclusive,
        waitMs: Math.max(0, t - e.enqueuedAt),
      })),
      stats: Object.assign({}, stats),
      recent: recent.slice(),
    };
  }

  function reset() {
    clearRecheck();
    for (const l of inFlight.values()) {
      if (l.timer) clearTimeout(l.timer);
    }
    inFlight.clear();
    queue.length = 0;
    recent.length = 0;
    stats.admitted = 0;
    stats.completed = 0;
    stats.failed = 0;
    stats.coalesced = 0;
    stats.deferred = 0;
    stats.timedOut = 0;
    stats.peakReservedMb = 0;
  }

  return { run, status, reset, PROFILES };
}

const defaultGate = createJobGate();

module.exports = {
  createJobGate,
  defaultGate,
  PROFILES,
  run: (opts, fn) => defaultGate.run(opts, fn),
  status: () => defaultGate.status(),
  reset: () => defaultGate.reset(),
};
