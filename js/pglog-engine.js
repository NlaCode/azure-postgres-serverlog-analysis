/*
 * pglog-engine.js — engine de arquivos carregados (load / analyze / search / unload).
 *
 * As entries de cada arquivo ficam DENTRO da engine (por fileId) e nunca voltam para a UI:
 * só metadados, análises prontas e resultados de busca limitados.
 *
 * Ambientes:
 *  - navegador:  window.PgLogEngine (a UI monta o worker com factorySource num Blob)
 *  - Web Worker: factory serializada por toString() — DEVE ser autocontida (só usa Core e post)
 *  - Node:       module.exports (tests/engine.test.js)
 *
 * Protocolo (UI → engine):  { cmd, reqId, ... }
 *   load    {fileId, file, prefix, chunkSize}                → progress {pct}…, result {meta}
 *   analyze {fileIds[]}                                      → result {all, clean, noise}   (all/clean = {analysis, dbCounts})
 *   search  {fileIds[], text, level, noiseMode, limit, tail, from?, to?} → result {total, entries:[{raw, noise}]}
 *           level: ALL | ERRORS (ERROR+FATAL+PANIC) | ERROR | FATAL | WARNING | LOG | ... | NOISE
 *           from/to: janela [from, to) em 'YYYY-MM-DD HH:MM' (fuso do log)
 *   unload  {fileId}                                         → result {}
 * (engine → UI): {type:'ready'} | {type:'progress', reqId, pct} | {type:'result', reqId, ...} | {type:'error', reqId, message}
 */
(function (root, factory) {
  var api = factory();
  api.factorySource = factory.toString();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PgLogEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function createEngine(Core, post) {
    var files = Object.create(null);   // fileId → { entries, meta }

    function entriesOf(fileIds) {
      var out = [];
      for (var i = 0; i < fileIds.length; i++) {
        var f = files[fileIds[i]];
        if (!f) continue;
        var arr = f.entries;
        if (fileIds.length === 1) return arr;
        for (var k = 0; k < arr.length; k++) out.push(arr[k]);
      }
      return out;
    }

    function dbCountsOf(entries, skipNoise) {
      var dbCounts = {};
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e.level !== 'ERROR' && e.level !== 'FATAL' && e.level !== 'PANIC') continue;
        if (skipNoise && e.noise) continue;
        var db = e.db || '[unknown]';
        var c = dbCounts[db] || (dbCounts[db] = { error: 0, fatal: 0, total: 0 });
        if (e.level === 'ERROR') c.error++; else c.fatal++;
        c.total++;
      }
      return dbCounts;
    }

    function doLoad(m) {
      return Core.parseFile(m.file, { prefix: m.prefix, chunkSize: m.chunkSize }, function (pct) {
        post({ type: 'progress', reqId: m.reqId, pct: pct });
      }).then(function (res) {
        var entries = res.entries;
        delete res.entries;
        res.count = entries.length;
        res.first = entries.length ? String(entries[0].ts || '') : '';
        res.last = entries.length ? String(entries[entries.length - 1].ts || '') : '';
        files[m.fileId] = { entries: entries, meta: res };
        return { meta: res };
      });
    }

    function doAnalyze(m) {
      var entries = entriesOf(m.fileIds);
      var all = Core.analyze(entries);   // enriquece sessões e classifica e.noise em cada entry
      var noise = { monitoring: 0, platform: 0 };
      for (var i = 0; i < entries.length; i++) {
        var n = entries[i].noise;
        if (n === 'monitoring') noise.monitoring++; else if (n === 'platform') noise.platform++;
      }
      var out = { all: { analysis: all, dbCounts: dbCountsOf(entries, false) }, clean: null, noise: noise };
      if (noise.monitoring + noise.platform > 0) {
        var clean = Core.analyze(entries, { excludeNoise: true });
        if (clean.stats.total >= all.stats.total) {
          // core sem suporte a excludeNoise: filtra aqui (a cópia vive só na engine)
          var kept = [];
          for (var j = 0; j < entries.length; j++) if (!entries[j].noise) kept.push(entries[j]);
          clean = Core.analyze(kept);
        }
        out.clean = { analysis: clean, dbCounts: dbCountsOf(entries, true) };
      }
      return out;
    }

    function doSearch(m) {
      var entries = entriesOf(m.fileIds);
      var text = m.text ? String(m.text).toLowerCase() : '';
      var level = m.level || 'ALL';
      var hide = m.noiseMode === 'hide';
      var limit = m.limit || 5000;
      // Janela [from, to) em chaves de minuto 'YYYY-MM-DD HH:MM' no fuso do próprio log (as da linha do tempo).
      var from = m.from || '', to = m.to || '';
      var matched = [];
      var total = 0;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (from || to) {
          var mk = (e.ts || '').substring(0, 16);
          if (!mk || (from && mk < from) || (to && mk >= to)) continue;
        }
        if (level === 'NOISE') { if (!e.noise) continue; }
        else {
          if (hide && e.noise) continue;
          if (level !== 'ALL') {
            var lv = e.level || '';
            if (level === 'ERRORS') { if (lv !== 'ERROR' && lv !== 'FATAL' && lv !== 'PANIC') continue; }
            else if (level === 'FATAL') { if (lv !== 'FATAL' && lv !== 'PANIC') continue; }
            else if (level === 'DEBUG') { if (lv.indexOf('DEBUG') !== 0) continue; }
            else if (lv !== level) continue;
          }
        }
        if (text && (e.raw || '').toLowerCase().indexOf(text) === -1) continue;
        total++;
        if (m.tail) { matched.push(e); if (matched.length > limit) matched.shift(); }
        else if (matched.length < limit) matched.push(e);
      }
      var out = [];
      for (var k = 0; k < matched.length; k++) out.push({ raw: matched[k].raw || '', noise: matched[k].noise || '' });
      return { total: total, entries: out };
    }

    function handle(m) {
      var p;
      try {
        if (m.cmd === 'load') p = doLoad(m);
        else if (m.cmd === 'analyze') p = Promise.resolve(doAnalyze(m));
        else if (m.cmd === 'search') p = Promise.resolve(doSearch(m));
        else if (m.cmd === 'unload') { delete files[m.fileId]; p = Promise.resolve({}); }
        else p = Promise.reject(new Error('comando desconhecido: ' + m.cmd));
      } catch (err) { p = Promise.reject(err); }
      p.then(function (res) {
        res.type = 'result';
        res.reqId = m.reqId;
        post(res);
      }, function (err) {
        post({ type: 'error', reqId: m.reqId, message: String((err && err.message) || err) });
      });
    }

    return { handle: handle };
  }

  return { createEngine: createEngine };
});
