"use strict";

// Dedicated worker_thread runner for tesseract.js OCR so CPU-heavy page recognition never
// blocks the Fastify HTTP event loop or SEC EDGAR polling ticks. Strictly concurrency = 1.

const path = require("node:path");
const os = require("node:os");
const { isMainThread, parentPort, workerData, Worker } = require("node:worker_threads");

if (!isMainThread && workerData && workerData.__macroOcrWorker) {
  (async () => {
    let worker = null;
    try {
      const { createWorker } = require("tesseract.js");
      const langPath =
        workerData.langPath ||
        path.join(process.cwd(), "node_modules/@tesseract.js-data/eng/4.0.0_best_int");
      worker = await createWorker("eng", 1, {
        langPath,
        gzip: true,
        cachePath: os.tmpdir(),
        logger: () => {},
      });
      const pages = Array.isArray(workerData.pages) ? workerData.pages : [];
      let text = "";
      let recognized = 0;
      for (const raw of pages) {
        if (!raw || !raw.length) continue;
        try {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          const r = await worker.recognize(buf);
          text += "\n" + String((r && r.data && r.data.text) || "");
          recognized++;
        } catch (_) {
          // One unreadable page must not drop the rest of the filing
        }
      }
      parentPort.postMessage({ ok: true, text, pages: recognized });
    } catch (e) {
      parentPort.postMessage({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
    } finally {
      try {
        if (worker) await worker.terminate();
      } catch (_) {}
    }
  })();
} else {
  let active = Promise.resolve();

  // Serialize all OCR worker executions (concurrency = 1) to protect RAM and CPU.
  function runOcrPages(pages, opts) {
    const o = opts || {};
    const task = () =>
      new Promise((resolve) => {
        const sig = o.signal;
        if (sig && sig.aborted) {
          return resolve({ ok: false, error: "OCR aborted" });
        }
        const timeoutMs = Math.max(5000, +o.timeoutMs || 180 * 1000);
        let settled = false;
        let w = null;
        let timer = null;

        const finish = (res) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (sig) sig.removeEventListener("abort", onAbort);
          resolve(res);
        };

        const onAbort = () => {
          try {
            if (w) w.terminate();
          } catch (_) {}
          finish({ ok: false, error: "OCR aborted" });
        };

        try {
          w = new Worker(o.workerFile || __filename, {
            workerData: {
              __macroOcrWorker: 1,
              pages: (pages || []).map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))),
              langPath: o.langPath || null,
            },
          });
        } catch (e) {
          return finish({ ok: false, error: "could not start OCR worker: " + (e && e.message) });
        }

        if (sig) sig.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          try {
            if (w) w.terminate();
          } catch (_) {}
          finish({ ok: false, error: "OCR worker timed out" });
        }, timeoutMs);
        if (timer && typeof timer.unref === "function") timer.unref();

        w.on("message", (msg) => {
          finish(msg && typeof msg === "object" ? msg : { ok: false, error: "invalid OCR worker response" });
        });
        w.on("error", (err) => {
          finish({ ok: false, error: String((err && err.message) || err).slice(0, 200) });
        });
        w.on("exit", (code) => {
          if (!settled) finish({ ok: false, error: "OCR worker exited unexpectedly (code " + code + ")" });
        });
      });

    const p = active.then(task, task);
    active = p.then(
      () => {},
      () => {}
    );
    return p;
  }

  module.exports = { runOcrPages };
}
