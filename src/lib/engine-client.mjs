// Cliente da engine (js/pglog-engine.js): Web Worker persistente montado num Blob, com fallback na thread principal.
// O Blob recebe structured + core + engine via factorySource, o que funciona abrindo o HTML direto do disco (file://).
// Alguns navegadores bloqueiam workers de Blob em file:// sem disparar onerror: sem o 'ready' em 3 s, cai no fallback.

const WORKER_READY_TIMEOUT_MS = 3000;

export function createEngineClient({ Core, Structured, Engine }) {
  let transport = null;          // { send(msg), kind: 'worker' | 'main' }
  let transportPromise = null;
  const pending = new Map();     // reqId → { resolve, reject, onProgress }
  let nextReqId = 1;
  let workerUrl = null;

  function getWorkerUrl() {
    if (!workerUrl) {
      // Módulo estruturado (CSV/JSON) é opcional: sem ele, o worker lê só texto.
      const pre = Structured && Structured.factorySource
        ? 'var PgLogStructured = (' + Structured.factorySource + ')();\n'
        : '';
      const boot = '(function () { var eng = PgLogEngine.createEngine(PgLogCore, function (m) { self.postMessage(m); });' +
        ' self.onmessage = function (ev) { eng.handle(ev.data); }; self.postMessage({ type: "ready" }); })();';
      const src = pre +
        'var PgLogCore = (' + Core.factorySource + ')();\n' +
        'var PgLogEngine = (' + Engine.factorySource + ')();\n' + boot;
      workerUrl = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
    }
    return workerUrl;
  }

  function onMessage(d) {
    if (!d || d.type === 'ready') return;
    const p = pending.get(d.reqId);
    if (!p) return;
    if (d.type === 'progress') { if (p.onProgress) p.onProgress(d.pct); return; }
    pending.delete(d.reqId);
    if (d.type === 'error') p.reject(new Error(d.message));
    else p.resolve(d);
  }

  function failAll(message) {
    pending.forEach((p) => p.reject(new Error(message)));
    pending.clear();
  }

  function startMainThread() {
    const eng = Engine.createEngine(Core, (m) => setTimeout(() => onMessage(m), 0));
    transport = { kind: 'main', send: (msg) => setTimeout(() => eng.handle(msg), 0) };
    return transport;
  }

  function getTransport() {
    if (transport) return Promise.resolve(transport);
    if (transportPromise) return transportPromise;
    transportPromise = new Promise((resolve) => {
      if (typeof Worker === 'undefined') { resolve(startMainThread()); return; }
      let w;
      let started = false;
      let settled = false;
      try { w = new Worker(getWorkerUrl()); } catch (e) { resolve(startMainThread()); return; }
      const giveUp = () => {
        if (settled) return;
        settled = true;
        try { w.terminate(); } catch (e) { /* ignora */ }
        resolve(startMainThread());
      };
      const watchdog = setTimeout(() => { if (!started) giveUp(); }, WORKER_READY_TIMEOUT_MS);
      w.onmessage = (ev) => {
        const d = ev.data;
        if (!started && d && d.type === 'ready') {
          started = true;
          clearTimeout(watchdog);
          if (!settled) {
            settled = true;
            transport = { kind: 'worker', send: (msg) => w.postMessage(msg) };
            resolve(transport);
          }
          return;
        }
        onMessage(d);
      };
      w.onerror = (ev) => {
        if (ev && ev.preventDefault) ev.preventDefault();
        clearTimeout(watchdog);
        if (!started) { giveUp(); return; }
        // worker morreu depois de pronto: as entries se perderam
        transport = null;
        transportPromise = null;
        failAll((ev && ev.message) || 'Falha no worker');
      };
    });
    return transportPromise;
  }

  function request(msg, onProgress) {
    return getTransport().then((t) => new Promise((resolve, reject) => {
      const id = nextReqId++;
      const m = Object.assign({}, msg, { reqId: id });
      pending.set(id, { resolve, reject, onProgress });
      try { t.send(m); } catch (e) { pending.delete(id); reject(e); }
    }));
  }

  return { request, kind: () => (transport ? transport.kind : null) };
}
