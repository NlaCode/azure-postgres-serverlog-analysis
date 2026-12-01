/*
 * dashboard.js — UI do PostgreSQL Log Analyzer.
 * Parsing e agregação ficam em js/pglog-core.js (testado em tests/); regras em recommendations.js.
 */
Chart.register(ChartDataLabels);
Chart.defaults.plugins.datalabels.display = false;

// ═══════════════════════════════════════
// State — Multi-Log
// ═══════════════════════════════════════
// As entries ficam no worker (por fileId); aqui só há metadados e resultados de análise.
var logFiles = Object.create(null);            // { filename: { id, meta: {format, prefix, ...} } }
var selectedLogs = [];
var logFilesInitialized = Object.create(null);
var nextFileId = 1;

var analysis = null;     // análise ativa (com ou sem ruído, conforme o toggle)
var analysisAll = null;  // análise de todas as entries (inclui ruído)
var viewCache = null;    // { all: view, clean: view|null, noise } — view = { analysis, dbCounts }
var hideNoise = true;
var errorPatternCount = function () { return 0; };   // botão "Ver no Top Erros" (respeita o toggle)
var ruleErrorCount = function () { return 0; };      // regras de recomendação (sempre sem ruído)
var charts = {};
var debounceTimer = null;
var maskOn = false;
var errorRowPatterns = [];   // padrões reais das linhas de Top Erros (não vão para atributos do DOM)

var CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB por pedaço

// ═══════════════════════════════════════
// Storage do navegador (pode falhar em modo privado / file://)
// ═══════════════════════════════════════
function storeGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function storeSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* ignora */ } }

// ═══════════════════════════════════════
// Dark Mode / Máscara
// ═══════════════════════════════════════
function toggleDark(on) {
  document.body.classList.toggle('dark', on);
  storeSet('pgtheme', on ? 'dark' : 'light');
  redrawCharts();
}
if (storeGet('pgtheme') === 'dark') {
  document.getElementById('dark-toggle').checked = true;
  document.body.classList.add('dark');
}
document.getElementById('dark-toggle').addEventListener('change', function () { toggleDark(this.checked); });

maskOn = storeGet('pgmask') === '1';
document.getElementById('mask-toggle').checked = maskOn;
document.getElementById('mask-toggle').addEventListener('change', function () {
  maskOn = this.checked;
  storeSet('pgmask', maskOn ? '1' : '0');
  if (analysis) renderAll();
});

var prefixInput = document.getElementById('prefixInput');
prefixInput.value = storeGet('pgprefix') || '';
prefixInput.addEventListener('change', function () { storeSet('pgprefix', this.value); });

// Pseudonimização (máscara ligada): identificador → user1, db1, app1, host1, obj1. Estável enquanto a página
// estiver aberta (mesma tabela para todas as abas, gráficos, CSVs e detalhes).
var PSEUDO_SAFE = { 'azuresu': 1, 'azure_sys': 1, 'azure_maintenance': 1, 'postgres': 1, 'template0': 1, 'template1': 1, '[unknown]': 1, '[local]': 1, '-': 1 };
var pseudoMaps = { user: Object.create(null), db: Object.create(null), app: Object.create(null), host: Object.create(null), obj: Object.create(null) };
var pseudoCounts = { user: 0, db: 0, app: 0, host: 0, obj: 0 };
function pseudo(kind, value) {
  if (value === null || value === undefined) return '';
  var v = String(value);
  if (!maskOn || v === '' || PSEUDO_SAFE[v]) return v;
  var map = pseudoMaps[kind];
  if (!map) return PgLogCore.maskText(v);
  if (!(v in map)) map[v] = kind + (++pseudoCounts[kind]);
  return map[v];
}

var RE_KV_SIMPLE = /\b(user|database|db|client|host)=("?)([^\s",;\]\)]+)/g;
var RE_KV_APP = /\b(application_name|app)=([^\r\n]*?)(?= SSL |,|$)/g;
var RE_REL_QUOTED = /\b(table|relation|index|sequence|view) "([^"]{1,200})"/g;
var KV_KIND = { user: 'user', database: 'db', db: 'db', client: 'host', host: 'host' };
function shown(s) {
  if (s === null || s === undefined) return '';
  if (!maskOn) return s;
  var t = String(s);
  if (t.length < 100000) {
    t = t.replace(RE_KV_SIMPLE, function (m, k, q, v) { return k + '=' + q + pseudo(KV_KIND[k], v); })
      .replace(RE_KV_APP, function (m, k, v) { return k + '=' + pseudo('app', v); })
      .replace(RE_REL_QUOTED, function (m, k, v) { return k + ' "' + pseudo('obj', v) + '"'; });
  }
  return PgLogCore.maskText(t);
}

hideNoise = storeGet('pgnoise') !== '0';
document.getElementById('noise-toggle').checked = hideNoise;
document.getElementById('noise-toggle').addEventListener('change', function () {
  hideNoise = this.checked;
  storeSet('pgnoise', hideNoise ? '1' : '0');
  if (viewCache) applyView();
});

function isDark() { return document.body.classList.contains('dark'); }
function themeColors() {
  var d = isDark();
  return { text: d ? '#f1f5f9' : '#1a202c', grid: d ? '#2d3f55' : '#e2e8f0', muted: d ? '#94a3b8' : '#718096' };
}

// ═══════════════════════════════════════
// Tabs
// ═══════════════════════════════════════
var currentTab = 'overview';
var tabDirty = {};   // abas cujo conteúdo depende da análise ativa e ainda não foi redesenhado
function renderTab(id) {
  tabDirty[id] = false;
  if (!analysis) return;
  if (id === 'overview') drawAllCharts(analysis.stats);
  else if (id === 'errors') renderErrorsTable();
  else if (id === 'connections') renderConnectionsTable();
  else if (id === 'performance') renderPerformance();
  else if (id === 'samples') renderSamples();
  else if (id === 'recommendations') renderRecommendations();
}

function switchTab(id) {
  currentTab = id;
  document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
  document.querySelectorAll('.tab-page').forEach(function (p) { p.classList.remove('active'); });
  document.getElementById('tab-btn-' + id).classList.add('active');
  document.getElementById('page-' + id).classList.add('active');
  if (tabDirty[id]) renderTab(id);
}

// ═══════════════════════════════════════
// Progresso
// ═══════════════════════════════════════
function showProgress(pct, label) {
  var wrap = document.getElementById('progressWrap');
  var bar = document.getElementById('progressBar');
  var txt = document.getElementById('progressText');
  var lbl = document.getElementById('loading-label');
  if (wrap) wrap.style.display = 'flex';
  if (bar) bar.style.width = pct + '%';
  if (txt) txt.textContent = pct + '%';
  if (lbl && label) lbl.textContent = label;
}

function hideProgress() {
  var wrap = document.getElementById('progressWrap');
  var bar = document.getElementById('progressBar');
  var lbl = document.getElementById('loading-label');
  if (wrap) wrap.style.display = 'none';
  if (bar) bar.style.width = '0%';
  if (lbl) lbl.textContent = 'Analisando Log...';
}

// ═══════════════════════════════════════
// Engine de logs (Web Worker persistente, com fallback na thread principal)
// ═══════════════════════════════════════
// As entries de cada arquivo ficam DENTRO do worker (por fileId) e nunca voltam para a thread principal:
// só metadados, análises (analyze) e resultados de busca limitados. O worker é montado a partir de um Blob
// com structured + core + createEngine, o que funciona mesmo abrindo o HTML direto do disco (file://).
//
// Protocolo (main → engine):  { cmd, reqId, ... }
//   load    {fileId, file, prefix, chunkSize}        → progress {pct}…, result {meta}
//   analyze {fileIds[], excludeNoise}                → result {all, clean, noise}   (all/clean = {analysis, dbCounts})
//   search  {fileIds[], text, level, noiseMode, limit, tail} → result {total, entries:[{raw, noise}]}
//   unload  {fileId}                                 → result {}
// (engine → main): {type:'ready'} | {type:'progress', reqId, pct} | {type:'result', reqId, ...} | {type:'error', reqId, message}
//
// ATENÇÃO: createEngine é serializada com toString() para o worker — deve ser autocontida (só usa Core e post).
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
        // core sem suporte a excludeNoise: filtra aqui no worker (a cópia vive só aqui)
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
    var matched = [];
    var total = 0;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (level === 'NOISE') { if (!e.noise) continue; }
      else {
        if (hide && e.noise) continue;
        if (level !== 'ALL') {
          var lv = e.level || '';
          if (level === 'FATAL') { if (lv !== 'FATAL' && lv !== 'PANIC') continue; }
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

var workerUrl = null;
function getWorkerUrl() {
  if (!workerUrl) {
    // Módulo estruturado (CSV/JSON) é opcional: se ausente ou sem factorySource, o worker lê só texto.
    var pre = '';
    if (typeof PgLogStructured !== 'undefined' && PgLogStructured && PgLogStructured.factorySource) {
      pre = 'var PgLogStructured = (' + PgLogStructured.factorySource + ')();\n';
    }
    var boot = '(function () { var eng = createEngine(PgLogCore, function (m) { self.postMessage(m); });' +
      ' self.onmessage = function (ev) { eng.handle(ev.data); }; self.postMessage({ type: "ready" }); })();';
    var src = pre + 'var PgLogCore = (' + PgLogCore.factorySource + ')();\n' + createEngine.toString() + '\n' + boot;
    workerUrl = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
  }
  return workerUrl;
}

var WORKER_READY_TIMEOUT_MS = 3000;
var transport = null;          // { send(msg), kind: 'worker'|'main' }
var transportPromise = null;
var pending = Object.create(null);   // reqId → { resolve, reject, onProgress }
var nextReqId = 1;

function onEngineMessage(d) {
  if (!d || d.type === 'ready') return;
  var p = pending[d.reqId];
  if (!p) return;
  if (d.type === 'progress') { if (p.onProgress) p.onProgress(d.pct); return; }
  delete pending[d.reqId];
  if (d.type === 'error') p.reject(new Error(d.message));
  else p.resolve(d);
}

function failAllPending(message) {
  var ids = Object.keys(pending);
  for (var i = 0; i < ids.length; i++) {
    var p = pending[ids[i]];
    delete pending[ids[i]];
    p.reject(new Error(message));
  }
}

function startMainThreadEngine() {
  // Fallback: mesma engine, na thread principal (usado quando workers de Blob são bloqueados em file://).
  var eng = createEngine(PgLogCore, function (m) { setTimeout(function () { onEngineMessage(m); }, 0); });
  transport = { kind: 'main', send: function (msg) { setTimeout(function () { eng.handle(msg); }, 0); } };
  return transport;
}

function getTransport() {
  if (transport) return Promise.resolve(transport);
  if (transportPromise) return transportPromise;
  transportPromise = new Promise(function (resolve) {
    if (typeof Worker === 'undefined') { resolve(startMainThreadEngine()); return; }
    var w, started = false, settled = false;
    try { w = new Worker(getWorkerUrl()); } catch (e) { resolve(startMainThreadEngine()); return; }
    function giveUp() {
      if (settled) return;
      settled = true;
      try { w.terminate(); } catch (e) { /* ignora */ }
      resolve(startMainThreadEngine());
    }
    // Alguns navegadores bloqueiam workers de Blob em file:// sem disparar onerror: sem o 'ready', cai no fallback.
    var watchdog = setTimeout(function () { if (!started) giveUp(); }, WORKER_READY_TIMEOUT_MS);
    w.onmessage = function (ev) {
      var d = ev.data;
      if (!started && d && d.type === 'ready') {
        started = true;
        clearTimeout(watchdog);
        if (!settled) {
          settled = true;
          transport = { kind: 'worker', send: function (msg) { w.postMessage(msg); } };
          resolve(transport);
        }
        return;
      }
      onEngineMessage(d);
    };
    w.onerror = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      clearTimeout(watchdog);
      if (!started) { giveUp(); return; }
      // worker morreu depois de pronto: as entries se perderam
      transport = null;
      transportPromise = null;
      failAllPending((ev && ev.message) || 'Falha no worker');
    };
  });
  return transportPromise;
}

function engineRequest(msg, onProgress) {
  return getTransport().then(function (t) {
    return new Promise(function (resolve, reject) {
      var id = nextReqId++;
      msg.reqId = id;
      pending[id] = { resolve: resolve, reject: reject, onProgress: onProgress };
      try { t.send(msg); } catch (e) { delete pending[id]; reject(e); }
    });
  });
}

function loadFileAsync(fileId, file, prefix, onProgress) {
  return engineRequest({ cmd: 'load', fileId: fileId, file: file, prefix: prefix, chunkSize: CHUNK_SIZE }, onProgress)
    .then(function (r) { return r.meta; });
}

document.getElementById('logFileInput').addEventListener('change', function (e) {
  var files = e.target.files;
  if (!files || files.length === 0) return;
  document.getElementById('loading').style.display = 'flex';

  var fileList = [];
  for (var i = 0; i < files.length; i++) fileList.push(files[i]);
  var prefix = prefixInput.value;
  var idx = 0;

  function finish() {
    showProgress(100, 'Analisando...');
    setTimeout(function () {
      updateLogSelector();
      rebuildAndRender().then(function () {
        document.getElementById('loading').style.display = 'none';
        hideProgress();
      });
    }, 50);
  }

  function processNextFile() {
    if (idx >= fileList.length) { finish(); return; }
    var file = fileList[idx];
    var sizeMB = Math.round(file.size / 1024 / 1024);
    var fileId = 'f' + (nextFileId++);
    showProgress(0, 'Lendo ' + file.name + ' (' + sizeMB + ' MB)...');
    loadFileAsync(fileId, file, prefix, function (pct) {
      showProgress(pct, 'Lendo ' + file.name + ' (' + sizeMB + ' MB)...');
    }).then(function (meta) {
      var old = logFiles[file.name];
      if (old) engineRequest({ cmd: 'unload', fileId: old.id });   // recarregar o mesmo nome substitui o anterior
      logFiles[file.name] = { id: fileId, meta: meta };
      idx++;
      processNextFile();
    }, function (err) {
      console.error('Erro lendo arquivo:', file.name, err);
      alert('Erro ao ler o arquivo "' + file.name + '": ' + (err && err.message ? err.message : 'erro desconhecido'));
      idx++;
      processNextFile();
    });
  }

  processNextFile();
  e.target.value = '';  // permite recarregar o mesmo arquivo
});

// ═══════════════════════════════════════
// Seletor de logs
// ═══════════════════════════════════════
function updateLogSelector() {
  var names = sortedLogNames(Object.keys(logFiles));
  var container = document.getElementById('logMultiSelect');
  var panel = document.getElementById('logDropdownPanel');
  var btn = document.getElementById('btnLogDropdown');

  if (names.length === 0) {
    container.style.display = 'none';
    return;
  }
  container.style.display = 'inline-block';
  panel.innerHTML = '';

  var activeCount = 0;
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    if (selectedLogs.indexOf(name) === -1 && !logFilesInitialized[name]) {
      selectedLogs.push(name);
      logFilesInitialized[name] = true;
    }
    var isChecked = selectedLogs.indexOf(name) !== -1;
    if (isChecked) activeCount++;

    var div = document.createElement('div');
    div.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:4px 0;gap:8px';

    var lbl = document.createElement('label');
    lbl.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;font-family:monospace;flex:1;overflow:hidden';

    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = name;
    cb.checked = isChecked;
    cb.onchange = function () {
      var v = this.value;
      if (this.checked) selectedLogs.push(v);
      else selectedLogs = selectedLogs.filter(function (n) { return n !== v; });
      updateLogSelector();
      rebuildAndRender();
    };

    lbl.appendChild(cb);
    var txt = document.createElement('span');
    txt.textContent = name;
    txt.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    lbl.appendChild(txt);

    var delBtn = document.createElement('button');
    delBtn.innerHTML = '&#10005;';
    delBtn.style.cssText = 'background:transparent;border:none;color:var(--red);cursor:pointer;padding:0 4px';
    delBtn.title = 'Remover arquivo da memória';
    delBtn.onclick = (function (n) {
      return function () {
        if (logFiles[n]) engineRequest({ cmd: 'unload', fileId: logFiles[n].id });
        delete logFiles[n];
        delete logFilesInitialized[n];
        selectedLogs = selectedLogs.filter(function (x) { return x !== n; });
        updateLogSelector();
        rebuildAndRender();
      };
    })(name);

    div.appendChild(lbl);
    div.appendChild(delBtn);
    panel.appendChild(div);
  }

  btn.innerHTML = 'Logs (' + activeCount + '/' + names.length + ') &#9662;';
}

function toggleLogDropdown() {
  var p = document.getElementById('logDropdownPanel');
  p.style.display = p.style.display === 'none' ? 'block' : 'none';
}

document.addEventListener('click', function (e) {
  var c = document.getElementById('logMultiSelect');
  if (c && !c.contains(e.target)) document.getElementById('logDropdownPanel').style.display = 'none';
});

// ═══════════════════════════════════════
// Rebuild
// ═══════════════════════════════════════
// Ordem dos arquivos: hora do nome (postgresql_YYYY_MM_DD_HH_00_00) → timestamp da 1ª entrada → nome.
var FILE_HOUR_RE = /(\d{4})_(\d{2})_(\d{2})_(\d{2})/;
function fileHourKey(name) {
  var m = FILE_HOUR_RE.exec(name);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) / 3600000;
}
function fileFirstTs(name) {
  var f = logFiles[name];
  return f && f.meta ? String(f.meta.first || '') : '';
}
// Ordem total e estável: (1) arquivos com hora no nome, pela hora; (2) os demais, pelo ts da 1ª entry; desempate por nome.
function sortedLogNames(names) {
  return names.slice().sort(function (a, b) {
    var ka = fileHourKey(a), kb = fileHourKey(b);
    if ((ka !== null) !== (kb !== null)) return ka !== null ? -1 : 1;
    if (ka !== null && ka !== kb) return ka - kb;
    var ta = fileFirstTs(a), tb = fileFirstTs(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a < b ? -1 : (a > b ? 1 : 0);
  });
}

// Horas ausentes entre o primeiro e o último arquivo selecionado (só para nomes no padrão horário do Azure).
function missingHours() {
  var keys = {};
  var min = Infinity, max = -Infinity;
  selectedLogs.forEach(function (n) {
    var k = fileHourKey(n);
    if (k === null) return;
    keys[k] = true;
    if (k < min) min = k;
    if (k > max) max = k;
  });
  var out = [];
  if (min === Infinity || max - min > 24 * 62) return out;
  for (var h = min; h <= max; h++) {
    if (!keys[h]) {
      var d = new Date(h * 3600000);
      out.push(d.toISOString().slice(0, 13).replace('T', ' ') + ':00');
    }
  }
  return out;
}

// Análise calculada no worker para o conjunto de arquivos selecionado: { all, clean|null, noise }.
// O toggle de ruído só alterna entre as duas views já recebidas (nenhum cálculo na thread principal).
var rebuildToken = 0;

function selectedFileIds() {
  var ordered = sortedLogNames(selectedLogs);
  var ids = [];
  for (var i = 0; i < ordered.length; i++) if (logFiles[ordered[i]]) ids.push(logFiles[ordered[i]].id);
  return ids;
}

function rebuildAndRender() {
  var token = ++rebuildToken;
  var ids = selectedFileIds();
  var loading = document.getElementById('loading');
  loading.style.display = 'flex';
  showProgress(100, 'Analisando...');
  return engineRequest({ cmd: 'analyze', fileIds: ids, excludeNoise: hideNoise }).then(function (r) {
    if (token !== rebuildToken) return;   // seleção mudou enquanto analisava
    viewCache = { all: r.all, clean: r.clean || null, noise: r.noise };
    analysisAll = r.all.analysis;
    connSortCol = 'default';
    connSortAsc = false;
    applyView();
  }, function (err) {
    console.error('Erro na análise:', err);
    alert('Erro ao analisar os logs: ' + (err && err.message ? err.message : 'erro desconhecido'));
  }).then(function () {
    if (token === rebuildToken) { loading.style.display = 'none'; hideProgress(); }
  });
}

// Troca entre a view com ruído e a sem ruído (ambas já calculadas pelo worker).
function applyView() {
  var all = viewCache.all;
  var noiseTotal = viewCache.noise.monitoring + viewCache.noise.platform;
  var view = (hideNoise && viewCache.clean) ? viewCache.clean : all;
  analysis = view.analysis;
  errorPatternCount = PgLogCore.makeErrorPatternCount(analysis.errorGroups, { includeNoise: !hideNoise });
  ruleErrorCount = PgLogCore.makeErrorPatternCount(analysisAll.errorGroups);   // default: sem ruído
  renderNoiseBar(viewCache.noise, noiseTotal);
  renderAll();
}

function renderNoiseBar(noise, total) {
  var bar = document.getElementById('noiseBar');
  bar.style.display = total > 0 ? 'flex' : 'none';
  document.getElementById('noise-count').textContent = total > 0
    ? 'Ruído detectado: ' + total.toLocaleString() + ' eventos (monitoramento: ' + noise.monitoring.toLocaleString() +
      ', plataforma: ' + noise.platform.toLocaleString() + ') — ' + (hideNoise ? 'ocultos' : 'exibidos')
    : '';
}

function viewDbCounts() {
  var v = (hideNoise && viewCache.clean) ? viewCache.clean : viewCache.all;
  return v.dbCounts || {};
}

function renderAll() {
  var stats = analysis.stats;
  setText('kpi-total', stats.total);
  setText('kpi-error', stats.error);
  setText('kpi-fatal', stats.fatal);
  setText('kpi-warning', stats.warning);
  setText('kpi-conn', stats.conn);
  setText('kpi-disconn', stats.disconn);
  setText('kpi-slow', stats.slow);
  setText('kpi-chk', stats.chk);

  renderParseInfo();
  // Só a aba visível é redesenhada; as demais ficam marcadas e são desenhadas ao abrir (toggle de ruído/máscara baratos).
  var ids = ['overview', 'errors', 'connections', 'performance', 'samples', 'recommendations'];
  for (var i = 0; i < ids.length; i++) tabDirty[ids[i]] = true;
  renderRecommendations();   // sempre: o contador de recomendações aparece na aba
  tabDirty.recommendations = false;
  if (currentTab !== 'recommendations') renderTab(currentTab);
}

function setText(id, n) { document.getElementById(id).textContent = Number(n).toLocaleString(); }

function renderParseInfo() {
  var bar = document.getElementById('parseInfo');
  var parts = [];
  var warn = false;
  var orderedLogs = sortedLogNames(selectedLogs);
  for (var i = 0; i < orderedLogs.length; i++) {
    var f = logFiles[orderedLogs[i]];
    if (!f) continue;
    var inf = f.meta;
    var s = '<b>' + escHtml(orderedLogs[i]) + '</b>: formato <code>' + escHtml(inf.format) + '</code>';
    if (inf.prefixDetected) s += ', log_line_prefix <code>' + escHtml(inf.prefix) + '</code>';
    else if (inf.format === 'text') { s += ', <b>prefixo não reconhecido</b> — informe o log_line_prefix em "Avançado" e recarregue'; warn = true; }
    else s += ', mensagens sem prefixo (campos estruturados)';
    s += ', ' + (inf.count || 0).toLocaleString() + ' eventos';
    if (inf.unparsed > 0) {
      s += ', ' + inf.unparsed.toLocaleString() + ' linhas não reconhecidas';
      if (inf.unparsed > (inf.count || 0) * 0.05) warn = true;
    }
    parts.push(s);
  }
  if (analysis && analysis.span.first) {
    parts.push('janela: <code>' + escHtml(analysis.span.first) + '</code> → <code>' + escHtml(analysis.span.last) + '</code> (' + analysis.span.hours.toFixed(1) + ' h)');
  }
  var miss = missingHours();
  if (miss.length) {
    warn = true;
    parts.push('<b>horas ausentes no intervalo:</b> ' + escHtml(miss.slice(0, 12).join(', ')) + (miss.length > 12 ? ' … (+' + (miss.length - 12) + ')' : '') +
      ' — carregue os arquivos horários faltantes para não ter lacunas na análise');
  }
  bar.innerHTML = parts.join(' &nbsp;·&nbsp; ');
  bar.style.display = parts.length ? 'block' : 'none';
  bar.classList.toggle('warn', warn);
}

// ═══════════════════════════════════════
// Tabela de Top Erros
// ═══════════════════════════════════════
var SYS_DBS = { 'azure_sys': 1, 'azure_maintenance': 2, 'postgres': 3, 'template1': 4 };

function sortedErrorGroups() {
  var groups = Object.keys(analysis.errorGroups).map(function (k) { return analysis.errorGroups[k]; });
  groups.sort(function (a, b) {
    var aIsSys = SYS_DBS[a.db] || 99;
    var bIsSys = SYS_DBS[b.db] || 99;
    if (aIsSys !== bIsSys) return aIsSys - bIsSys;
    if (a.db !== b.db) return String(a.db || '').localeCompare(String(b.db || ''));
    return b.count - a.count;
  });
  return groups;
}

var SAMPLE_FIELDS = [['detail', 'DETAIL'], ['hint', 'HINT'], ['statement', 'STATEMENT'], ['query', 'QUERY'], ['context', 'CONTEXT']];

function renderErrorsTable() {
  var tbody = document.getElementById('tbody-errors');
  tbody.innerHTML = '';
  var groups = sortedErrorGroups().slice(0, 50);
  errorRowPatterns = groups.map(function (g) { return g.pattern; });
  document.getElementById('error-group-count').textContent = groups.length;

  // Coluna SQLSTATE só aparece se algum grupo tiver valor (Azure normalmente não loga sqlstate no prefixo).
  var hasSqlstate = groups.some(function (g) { return !!g.sqlstate; });
  document.getElementById('th-sqlstate').style.display = hasSqlstate ? '' : 'none';
  var cols = hasSqlstate ? 6 : 5;

  if (groups.length === 0) {
    tbody.innerHTML = '<tr><td colspan="' + cols + '" class="empty-state">Nenhum erro detectado.</td></tr>';
    return;
  }

  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    var badgeCls = 'badge-fatal';
    if (g.level === 'ERROR') badgeCls = 'badge-error';
    else if (g.level === 'WARNING') badgeCls = 'badge-warn';
    else if (g.level === 'SSL_ERR' || g.level === 'LOG') badgeCls = 'badge-log';

    var tr = document.createElement('tr');
    tr.style.cursor = 'pointer';
    tr.setAttribute('data-idx', i);
    tr.className = 'err-row';
    tr.onclick = (function (idx, grp) { return function () { toggleDetail(idx, grp, cols); }; })(i, g);
    var noiseBadge = g.noise ? '<span class="badge-noise" title="Evento de ruído">' + escHtml(g.noise === 'platform' ? 'plataforma' : 'monitoramento') + '</span>' : '';
    tr.innerHTML = '<td><span class="badge ' + badgeCls + '">' + escHtml(g.level) + '</span></td>' +
      (hasSqlstate ? '<td class="mono">' + escHtml(g.sqlstate || '') + '</td>' : '') +
      '<td class="mono">' + escHtml(pseudo('db', g.db)) + '</td>' +
      '<td class="mono">' + escHtml(shown(g.pattern)) + noiseBadge + '</td>' +
      '<td style="text-align:right">' + g.count.toLocaleString() + '</td>' +
      '<td style="text-align:center"><button class="btn-sm">&#9660; Amostras</button></td>';
    tbody.appendChild(tr);

    var detailTr = document.createElement('tr');
    detailTr.className = 'detail-row';
    detailTr.id = 'detail-' + i;
    var detailTd = document.createElement('td');
    detailTd.colSpan = cols;
    detailTr.appendChild(detailTd);
    tbody.appendChild(detailTr);
  }
}

function toggleDetail(idx, group) {
  var row = document.getElementById('detail-' + idx);
  if (!row) return;
  if (row.classList.contains('open')) { row.classList.remove('open'); return; }
  document.querySelectorAll('.detail-row.open').forEach(function (r) { r.classList.remove('open'); });

  var td = row.querySelector('td');
  while (td.firstChild) td.removeChild(td.firstChild);
  var box = document.createElement('div');
  box.className = 'raw-log-container';
  var samples = group.samples || [];
  for (var i = 0; i < samples.length; i++) {
    var smp = samples[i];
    var line = document.createElement('div');
    line.className = 'raw-log-line';
    line.textContent = shown(smp.raw !== undefined ? smp.raw : (smp.message || ''));
    box.appendChild(line);

    var extra = document.createElement('div');
    extra.className = 'sample-fields';
    var meta = [];
    if (smp.user) meta.push('user=' + pseudo('user', smp.user));
    if (smp.db) meta.push('db=' + pseudo('db', smp.db));
    if (smp.app) meta.push('app=' + pseudo('app', smp.app));
    if (smp.client) meta.push('client=' + pseudo('host', smp.client));
    var parts = [];
    if (meta.length) parts.push(['SESSÃO', meta.join(' '), true]);
    for (var f = 0; f < SAMPLE_FIELDS.length; f++) {
      var v = smp[SAMPLE_FIELDS[f][0]];
      if (v) parts.push([SAMPLE_FIELDS[f][1], v]);
    }
    for (var p = 0; p < parts.length; p++) {
      var d = document.createElement('div');
      var b = document.createElement('b');
      b.textContent = parts[p][0] + ': ';
      d.appendChild(b);
      d.appendChild(document.createTextNode(parts[p][2] ? parts[p][1] : shown(parts[p][1])));
      extra.appendChild(d);
    }
    if (parts.length) box.appendChild(extra);
  }
  td.appendChild(box);
  row.classList.add('open');
}

function exportErrorsCsv() {
  if (!analysis) return;
  var rows = [['nivel', 'ruido', 'sqlstate', 'database', 'ocorrencias', 'padrao', 'hint', 'detail', 'statement', 'context', 'exemplo']];
  sortedErrorGroups().forEach(function (g) {
    var s0 = (g.samples && g.samples[0]) || {};
    rows.push([g.level, g.noise || '', g.sqlstate || '', pseudo('db', g.db), g.count, shown(g.pattern),
      shown(s0.hint || ''), shown(s0.detail || ''), shown(s0.statement || s0.query || ''), shown(s0.context || ''), shown(s0.raw || '')]);
  });
  downloadCsv('top-erros.csv', rows);
}

// ═══════════════════════════════════════
// Tabela de Conexões
// ═══════════════════════════════════════
var connSortCol = 'default';
var connSortAsc = false;

function sortConn(col) {
  if (connSortCol === col) connSortAsc = !connSortAsc;
  else { connSortCol = col; connSortAsc = false; }
  renderConnectionsTable();
}

function resetConnSort() {
  connSortCol = 'default';
  connSortAsc = false;
  renderConnectionsTable();
}

function renderConnectionsTable() {
  var tbody = document.getElementById('tbody-conn-users');
  tbody.innerHTML = '';
  var connStats = analysis.connStats || {};
  var items = Object.keys(connStats).map(function (k) { return connStats[k]; });
  items.sort(function (a, b) {
    if (connSortCol === 'default') {
      var aIsSys = SYS_DBS[a.db] || 99;
      var bIsSys = SYS_DBS[b.db] || 99;
      if (aIsSys !== bIsSys) return aIsSys - bIsSys;
      if (a.db !== b.db) return String(a.db).localeCompare(String(b.db));
      return (b.conn + b.disconn) - (a.conn + a.disconn);
    }
    var valA = a[connSortCol] || 0;
    var valB = b[connSortCol] || 0;
    if (valA === valB) return a.db !== b.db ? String(a.db).localeCompare(String(b.db)) : 0;
    return connSortAsc ? (valA - valB) : (valB - valA);
  });

  var arrow = function (col) { return connSortCol === col ? (connSortAsc ? ' ▲' : ' ▼') : ''; };
  document.getElementById('th-conn').textContent = 'Conexões' + arrow('conn');
  document.getElementById('th-disconn').textContent = 'Desconexões' + arrow('disconn');
  document.getElementById('th-sslerr').textContent = 'SSL Errors' + arrow('sslerr');
  document.getElementById('btn-reset-conn').style.display = (connSortCol === 'default') ? 'none' : 'inline-block';

  items = items.slice(0, 50);
  document.getElementById('conn-user-count').textContent = items.length;

  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Nenhuma conexão detectada.</td></tr>';
  } else {
    for (var i = 0; i < items.length; i++) {
      var c = items[i];
      var tr = document.createElement('tr');
      tr.innerHTML = '<td class="mono">' + escHtml(pseudo('db', c.db)) + '</td>' +
        '<td class="mono">' + escHtml(pseudo('app', c.app)) + '</td>' +
        '<td class="mono">' + escHtml(pseudo('user', c.user)) + '</td>' +
        '<td style="text-align:right">' + c.conn.toLocaleString() + '</td>' +
        '<td style="text-align:right">' + c.disconn.toLocaleString() + '</td>' +
        '<td style="text-align:right;color:' + (c.sslerr > 0 ? 'var(--red)' : 'var(--text3)') + '">' + c.sslerr.toLocaleString() + '</td>';
      tbody.appendChild(tr);
    }
  }
  renderSessions();
}

// Sessões (duração a partir de "disconnection: session time"); escondido se o core não devolver events.sessions.
function renderSessions() {
  var card = document.getElementById('card-sessions');
  var ss = analysis.events && analysis.events.sessions;
  if (!ss || !ss.count) { card.style.display = 'none'; return; }
  card.style.display = '';
  var rows = (ss.byKey || []).slice(0, 100);
  document.getElementById('sess-count').textContent = rows.length;
  var sum = ss.count.toLocaleString() + ' sessões encerradas (' + (ss.withDuration || 0).toLocaleString() + ' com duração), ' +
    (ss.shortCount || 0).toLocaleString() + ' curtas (<1s)';
  if (ss.openWithoutDisconnect) sum += ', ' + ss.openWithoutDisconnect.toLocaleString() + ' abertas sem desconexão no período';
  document.getElementById('sess-summary').textContent = sum;

  var tb = document.getElementById('tbody-sessions');
  tb.innerHTML = '';
  rows.forEach(function (r) {
    var tr = document.createElement('tr');
    tr.appendChild(cell(pseudo('db', r.db || '-'), 'mono'));
    tr.appendChild(cell(pseudo('app', r.app || '-'), 'mono'));
    tr.appendChild(cell(pseudo('user', r.user || '-'), 'mono'));
    tr.appendChild(cell(fmt(r.count), null, true));
    tr.appendChild(cell(fmt(r.avgS, 2), null, true));
    tr.appendChild(cell(fmt(r.maxS, 1), null, true));
    var sc = cell(fmt(r.shortCount), null, true);
    if (r.shortCount > 0 && r.count && r.shortCount / r.count > 0.5) sc.style.color = 'var(--orange)';
    tr.appendChild(sc);
    tb.appendChild(tr);
  });
}

// ═══════════════════════════════════════
// Performance
// ═══════════════════════════════════════
function fmt(n, dec) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: dec || 0, maximumFractionDigits: dec || 0 });
}

function emptyRow(tbody, cols, html) {
  tbody.innerHTML = '<tr><td colspan="' + cols + '" class="perf-empty">' + html + '</td></tr>';
}

function queryCell(q) {
  if (!q) return '<td class="mono" style="color:var(--text3)">—</td>';
  return '<td class="mono"><details><summary class="query-cell" style="max-width:600px">' + escHtml(shown(q.replace(/\s+/g, ' '))) + '</summary>' +
    '<div class="query-full">' + escHtml(shown(q)) + '</div></details></td>';
}

function renderPerformance() {
  var s = analysis.stats;
  var ev = analysis.events;
  setText('pkpi-slow', s.slow);
  setText('pkpi-chk', s.chk);
  setText('pkpi-av', s.autovac);
  setText('pkpi-temp', s.tempFiles);
  setText('pkpi-lock', s.lockWaits);
  setText('pkpi-life', ev.lifecycle.length);
  document.getElementById('pkpi-temp-sub').textContent = s.tempFiles ? fmt(s.tempBytes / 1048576, 0) + ' MB no total' : 'log_temp_files';
  if (ev.checkpointWarnings) document.getElementById('pkpi-chk-sub').textContent = ev.checkpointWarnings + ' aviso(s) "too frequently"';
  else document.getElementById('pkpi-chk-sub').textContent = 'log_checkpoints';

  // Queries lentas
  var tb = document.getElementById('tbody-slow');
  var groups = ev.slowGroupList.slice(0, 100);
  document.getElementById('slow-count').textContent = ev.slowGroupList.length;
  if (!groups.length) emptyRow(tb, 6, 'Nenhum evento <code>duration:</code>. Configure <code>log_min_duration_statement</code> (ex.: 1000) no portal do Azure.');
  else {
    tb.innerHTML = groups.map(function (g) {
      var avg = g.totalMs / g.count;
      var cls = g.maxMs >= 10000 ? 'duration-slow' : (g.maxMs >= 1000 ? 'duration-warn' : '');
      return '<tr><td style="text-align:right">' + fmt(g.count) + '</td>' +
        '<td style="text-align:right">' + fmt(g.totalMs / 1000, 1) + '</td>' +
        '<td style="text-align:right">' + fmt(avg, 1) + '</td>' +
        '<td style="text-align:right" class="' + cls + '">' + fmt(g.maxMs, 1) + '</td>' +
        '<td class="mono">' + escHtml(pseudo('db', g.db || '-')) + '</td>' + queryCell(g.sample || g.query) + '</tr>';
    }).join('');
  }

  // Checkpoints (mais recentes primeiro)
  tb = document.getElementById('tbody-chk');
  document.getElementById('chk-count').textContent = ev.checkpoints.length;
  if (!ev.checkpoints.length) emptyRow(tb, 7, 'Nenhum checkpoint registrado. Verifique <code>log_checkpoints = on</code>.');
  else {
    tb.innerHTML = ev.checkpoints.slice(-300).reverse().map(function (c) {
      var walReason = /\b(wal|xlog)\b/.test(c.reason);
      return '<tr><td class="mono">' + escHtml(c.ts) + '</td>' +
        '<td class="mono"' + (walReason ? ' style="color:var(--orange);font-weight:600"' : '') + '>' + escHtml(c.reason || '-') + '</td>' +
        '<td style="text-align:right">' + fmt(c.buffers) + (c.pct !== null ? ' <span style="color:var(--text3)">(' + fmt(c.pct, 1) + '%)</span>' : '') + '</td>' +
        '<td style="text-align:right">' + fmt(c.writeS, 1) + '</td>' +
        '<td style="text-align:right">' + fmt(c.syncS, 3) + '</td>' +
        '<td style="text-align:right">' + (c.distanceKB !== null ? fmt(c.distanceKB / 1024, 0) : '—') + '</td>' +
        '<td>' + (c.afterRecovery ? '<span class="badge badge-fatal" title="Checkpoint de fim de recovery após crash/restart">pós-recovery</span>' : '') + '</td></tr>';
    }).join('');
  }

  // Autovacuum
  tb = document.getElementById('tbody-av');
  document.getElementById('av-count').textContent = ev.autovacuum.length;
  if (!ev.autovacuum.length) emptyRow(tb, 5, 'Nenhum autovacuum registrado. Configure <code>log_autovacuum_min_duration</code> (ex.: 10s).');
  else {
    tb.innerHTML = ev.autovacuum.slice(0, 100).map(function (a) {
      var tipo = (a.wraparound ? 'anti-wraparound ' : '') + (a.aggressive ? 'agressivo ' : '') + a.op;
      return '<tr><td class="mono">' + escHtml(a.ts) + '</td><td class="mono">' + escHtml(pseudo('obj', a.table)) + '</td>' +
        '<td>' + escHtml(tipo) + '</td><td style="text-align:right">' + fmt(a.elapsedS, 1) + '</td>' +
        '<td style="text-align:right' + (a.deadNotRemovable > 0 ? ';color:var(--orange)' : '') + '">' + fmt(a.deadNotRemovable) + '</td></tr>';
    }).join('');
  }

  // Arquivos temporários
  tb = document.getElementById('tbody-temp');
  document.getElementById('temp-count').textContent = s.tempFiles;
  if (!ev.tempFiles.length) emptyRow(tb, 5, 'Nenhum arquivo temporário registrado. Configure <code>log_temp_files</code> (ex.: 10240 kB).');
  else {
    tb.innerHTML = ev.tempFiles.slice(0, 100).map(function (t) {
      return '<tr><td class="mono">' + escHtml(t.ts) + '</td><td style="text-align:right">' + fmt(t.size / 1048576, 1) + '</td>' +
        '<td class="mono">' + escHtml(pseudo('db', t.db || '-')) + '</td><td class="mono">' + escHtml(pseudo('user', t.user || '-')) + '</td>' + queryCell(t.query) + '</tr>';
    }).join('');
  }

  // Locks
  tb = document.getElementById('tbody-lock');
  document.getElementById('lock-count').textContent = s.lockWaits;
  if (!ev.lockWaits.length) emptyRow(tb, 6, 'Nenhuma espera de lock registrada. Configure <code>log_lock_waits = on</code>.');
  else {
    tb.innerHTML = ev.lockWaits.slice(0, 100).map(function (l) {
      return '<tr><td class="mono">' + escHtml(l.ts) + '</td><td style="text-align:right">' + fmt(l.waitMs, 0) + '</td>' +
        '<td class="mono">' + escHtml(l.mode) + '</td><td class="mono">' + escHtml(pseudo('obj', l.object)) + '</td>' +
        '<td class="mono" style="font-size:11px">' + escHtml(shown(l.detail)) + '</td>' + queryCell(l.query) + '</tr>';
    }).join('');
  }

  // Ciclo de vida
  tb = document.getElementById('tbody-life');
  var LIFE_MAX = 500;
  var lifeList = ev.lifecycle.length > LIFE_MAX ? ev.lifecycle.slice(-LIFE_MAX) : ev.lifecycle;
  document.getElementById('life-count').textContent = ev.lifecycle.length > LIFE_MAX ? LIFE_MAX + ' de ' + ev.lifecycle.length + ' (mais recentes)' : ev.lifecycle.length;
  var KIND_LABEL = { crash: 'crash', shutdown: 'shutdown', startup: 'startup', recovery: 'recovery', ready: 'pronto', other: '' };
  if (!ev.lifecycle.length) emptyRow(tb, 4, 'Nenhum restart, shutdown ou crash no período.');
  else {
    tb.innerHTML = lifeList.map(function (l) {
      var cls = l.level === 'PANIC' || l.kind === 'crash' || /terminated by signal|terminating any other/.test(l.message) ? 'badge-fatal' : 'badge-log';
      return '<tr><td class="mono">' + escHtml(l.ts) + '</td><td><span class="badge ' + cls + '">' + escHtml(l.level) + '</span></td>' +
        '<td class="mono">' + escHtml(KIND_LABEL[l.kind] || '') + '</td>' +
        '<td class="mono">' + escHtml(shown(l.message)) + '</td></tr>';
    }).join('');
  }

  renderEpisodes();
}

var CAUSE_LABEL = { oom: 'OOM killer (sinal 9)', signal: 'Sinal', panic: 'PANIC', shutdown: 'Shutdown/restart', unknown: 'Desconhecida' };

function fmtDowntime(s) {
  if (s === null || s === undefined || isNaN(s)) return '—';
  s = Math.round(s);
  if (s < 60) return s + ' s';
  return Math.floor(s / 60) + ' min ' + (s % 60) + ' s';
}

// Tabela de indisponibilidade; escondida se o core não devolver episódios. Todo texto via textContent.
function renderEpisodes() {
  var card = document.getElementById('card-episodes');
  var eps = (analysis.events && analysis.events.episodes) || [];
  if (!eps.length) { card.style.display = 'none'; return; }
  card.style.display = '';
  document.getElementById('ep-count').textContent = eps.length;
  var total = 0;
  eps.forEach(function (e) { total += e.downtimeS || 0; });
  document.getElementById('ep-summary').textContent = 'Downtime total estimado: ' + fmtDowntime(total) +
    ' (do primeiro evento de crash/shutdown até "ready to accept connections")';

  var tb = document.getElementById('tbody-episodes');
  tb.innerHTML = '';
  eps.forEach(function (e) {
    var tr = document.createElement('tr');
    tr.appendChild(cell(e.start || '-', 'mono'));
    tr.appendChild(cell(e.completed === false ? 'sem "ready" no log' : (e.end || '-'), 'mono'));
    tr.appendChild(cell(e.completed === false ? '≥ ' + fmtDowntime(e.downtimeS) : fmtDowntime(e.downtimeS), null, true));
    var cause = cell(CAUSE_LABEL[e.cause] || e.cause || '-');
    if (e.cause === 'oom' || e.cause === 'panic') { cause.style.color = 'var(--red)'; cause.style.fontWeight = '600'; }
    tr.appendChild(cause);
    // Todos os processos mortos no episódio (e.processes); cai nos campos do 1º se o core não os fornecer.
    var procs = (e.processes && e.processes.length) ? e.processes : [{ processType: e.processType, pid: e.pid, signal: e.signal, query: e.query }];
    var procTxt = procs.map(function (p) {
      return (p.processType || '-') + (p.pid ? ' (PID ' + p.pid + ')' : '') + (p.signal ? ', sinal ' + p.signal : '');
    }).join('\n');
    var procCell = cell(procTxt, 'mono');
    procCell.style.whiteSpace = 'pre-line';
    tr.appendChild(procCell);
    tr.appendChild(cell(fmt(e.fatalDuring || 0), null, true));
    var qs = [];
    procs.forEach(function (p) { if (p.query && qs.indexOf(p.query) === -1) qs.push(p.query); });
    tr.appendChild(queryCellDom(qs.length ? qs.join('\n\n— — —\n\n') : e.query));
    tb.appendChild(tr);
  });
}

function exportSlowCsv() {
  if (!analysis) return;
  var rows = [['execucoes', 'total_ms', 'media_ms', 'max_ms', 'database', 'usuario', 'query_normalizada', 'exemplo_mais_lento']];
  analysis.events.slowGroupList.forEach(function (g) {
    rows.push([g.count, g.totalMs.toFixed(1), (g.totalMs / g.count).toFixed(1), g.maxMs.toFixed(1), pseudo('db', g.db), pseudo('user', g.user), shown(g.query), shown(g.sample)]);
  });
  downloadCsv('queries-lentas.csv', rows);
}

// ═══════════════════════════════════════
// Log Finder
// ═══════════════════════════════════════
function debouncedRenderSamples() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(renderSamples, 250);
}

// A busca roda no worker (literal, case-insensitive, sem regex); aqui só chegam até 5000 linhas + o total de matches.
var SEARCH_LIMIT = 5000;
var TAIL_LIMIT = 200;
var searchToken = 0;

function renderSamples() {
  var container = document.getElementById('rawLogsContainer');
  var info = document.getElementById('sampleCountDisplay');
  var search = document.getElementById('searchInput').value;
  var levelF = document.getElementById('levelFilter').value;
  var token = ++searchToken;
  var ids = selectedFileIds();
  if (!ids.length) {
    container.innerHTML = '<div class="empty-state">Nenhuma linha corresponde ao filtro.</div>';
    info.textContent = 'Carregue um arquivo.';
    return Promise.resolve();
  }
  return engineRequest({
    cmd: 'search', fileIds: ids, text: search, level: levelF,
    noiseMode: hideNoise ? 'hide' : 'show', limit: search ? SEARCH_LIMIT : TAIL_LIMIT, tail: !search
  }).then(function (r) {
    if (token !== searchToken) return;   // resposta velha (digitação mais recente venceu)
    var toShow = r.entries;
    container.innerHTML = '';
    if (search) info.textContent = 'Encontrados ' + r.total.toLocaleString() + ' logs correspondentes à busca' + (r.total > toShow.length ? ' (mostrando os primeiros ' + toShow.length.toLocaleString() + ').' : '.');
    else info.textContent = 'Total de ' + r.total.toLocaleString() + ' logs. Mostrando as últimas ' + toShow.length + ' entradas (faça uma busca para ver todos).';

    if (toShow.length === 0) {
      container.innerHTML = '<div class="empty-state">Nenhuma linha corresponde ao filtro.</div>';
      return;
    }
    var frag = document.createDocumentFragment();
    for (var j = 0; j < toShow.length; j++) {
      var div = document.createElement('div');
      div.className = 'raw-log-line';
      div.textContent = shown(toShow[j].raw);
      if (toShow[j].noise) {
        var nb = document.createElement('span');
        nb.className = 'badge-noise';
        nb.textContent = toShow[j].noise === 'platform' ? 'plataforma' : 'monitoramento';
        div.appendChild(nb);
      }
      frag.appendChild(div);
    }
    container.appendChild(frag);
  }, function (err) {
    if (token === searchToken) info.textContent = 'Erro na busca: ' + (err && err.message ? err.message : 'desconhecido');
  });
}

document.getElementById('searchInput').addEventListener('input', debouncedRenderSamples);
document.getElementById('levelFilter').addEventListener('change', renderSamples);

// ═══════════════════════════════════════
// Recomendações + thresholds
// ═══════════════════════════════════════
function loadThresholds() {
  try { return JSON.parse(storeGet('pgThresholds') || '{}') || {}; } catch (e) { return {}; }
}

function renderThresholdsPanel() {
  var grid = document.getElementById('thresholdsGrid');
  var saved = loadThresholds();
  grid.innerHTML = '';
  Object.keys(RECOMMENDATION_THRESHOLDS).forEach(function (key) {
    var def = RECOMMENDATION_THRESHOLDS[key];
    var row = document.createElement('label');
    row.className = 'thr-item';
    var span = document.createElement('span');
    span.textContent = def.label;
    var input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.className = 'filter-input';
    input.value = key in saved ? saved[key] : def.value;
    input.addEventListener('change', function () {
      var cur = loadThresholds();
      var v = parseFloat(this.value);
      if (isNaN(v) || v === def.value) delete cur[key]; else cur[key] = v;
      storeSet('pgThresholds', JSON.stringify(cur));
      if (analysis) renderRecommendations();
    });
    row.appendChild(span);
    row.appendChild(input);
    grid.appendChild(row);
  });
}

function resetThresholds() {
  storeSet('pgThresholds', '{}');
  renderThresholdsPanel();
  if (analysis) renderRecommendations();
}

var SEVERITY_ORDER = { CRITICAL: 0, WARNING: 1, INFO: 2 };

function renderRecommendations() {
  var container = document.getElementById('recommendations-container');
  container.innerHTML = '';
  // Recomendações usam a análise completa (regras de monitoramento precisam ver o ruído); o toggle só afeta as visões.
  var fired = evaluateRecommendations(analysisAll || analysis, ruleErrorCount, loadThresholds());
  fired.sort(function (a, b) { return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]; });
  document.getElementById('rec-count').textContent = fired.length;

  if (fired.length === 0) {
    container.innerHTML = '<div class="empty-state" style="grid-column: 1 / -1; margin-top:20px;">Nenhuma anomalia grave detectada. O servidor parece saudável nos logs selecionados!</div>';
    return;
  }

  fired.forEach(function (rule) {
    var card = document.createElement('div');
    card.className = 'rec-card ' + rule.severity;
    card.innerHTML = '<div class="rec-header"><div class="rec-title">' + escHtml(rule.title) + '</div><div class="rec-badge ' + rule.severity + '">' + rule.severity + '</div></div>' +
      '<div class="rec-desc">' + escHtml(rule.description) + '</div>';

    // Evidências (string[]): dado de log, sempre via textContent e pela máscara.
    var evid = rule.evidence || [];
    if (evid.length) {
      var ul = document.createElement('ul');
      ul.className = 'rec-evidence';
      evid.forEach(function (item) {
        var li = document.createElement('li');
        li.textContent = shown(item);
        ul.appendChild(li);
      });
      card.appendChild(ul);
    }

    var actions = document.createElement('div');
    actions.className = 'rec-actions';
    var refs = rule.references || [];

    if (refs.length === 1) {
      var a = document.createElement('a');
      a.href = refs[0].url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.className = 'rec-link';
      a.innerHTML = 'Ver Documentação &#8594;';
      actions.appendChild(a);
    } else if (refs.length > 1) {
      var wrap = document.createElement('div');
      wrap.className = 'rec-docs-wrap';
      var popup = document.createElement('div');
      popup.className = 'rec-refs-popup';
      refs.forEach(function (ref) {
        var domain = '';
        try { domain = new URL(ref.url).hostname.replace('www.', ''); } catch (e) { /* ignora */ }
        var icon = domain.indexOf('postgresql.org') !== -1 ? '🐘' : (domain.indexOf('microsoft.com') !== -1 ? '☁️' : (domain.indexOf('datadoghq.com') !== -1 ? '🐶' : '📄'));
        var item = document.createElement('a');
        item.href = ref.url; item.target = '_blank'; item.rel = 'noopener noreferrer'; item.className = 'rec-ref-item';
        item.innerHTML = '<span class="rec-ref-icon">' + icon + '</span><span>' + escHtml(ref.title) + '<span class="rec-ref-domain">' + escHtml(domain) + '</span></span>';
        popup.appendChild(item);
      });
      var btn = document.createElement('button');
      btn.className = 'rec-docs-btn';
      btn.innerHTML = 'Ver Documentação (' + refs.length + ') &#8594;';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasOpen = popup.classList.contains('open');
        document.querySelectorAll('.rec-refs-popup.open').forEach(function (p) { p.classList.remove('open'); });
        if (!wasOpen) popup.classList.add('open');
      });
      wrap.appendChild(btn);
      wrap.appendChild(popup);
      actions.appendChild(wrap);
    }

    var patterns = rule.patterns || [];
    for (var p = 0; p < patterns.length; p++) {
      if (errorPatternCount(patterns[p]) > 0) {
        var go = document.createElement('button');
        go.className = 'rec-goto';
        go.innerHTML = '&#128270; Ver no Top Erros';
        go.addEventListener('click', (function (pat) { return function () { goToError(pat); }; })(patterns[p]));
        actions.appendChild(go);
        break;
      }
    }
    if (rule.goto === 'performance') {
      var gp = document.createElement('button');
      gp.className = 'rec-goto';
      gp.innerHTML = '&#9201; Ver em Performance';
      gp.addEventListener('click', function () { switchTab('performance'); window.scrollTo(0, 0); });
      actions.appendChild(gp);
    }

    card.appendChild(actions);
    container.appendChild(card);
  });
}

function goToError(searchText) {
  switchTab('errors');
  var t = searchText.toLowerCase();
  var rows = document.querySelectorAll('#tbody-errors tr.err-row');
  var first = null;
  for (var i = 0; i < rows.length; i++) {
    var pattern = String(errorRowPatterns[+rows[i].getAttribute('data-idx')] || '').toLowerCase();
    var level = rows[i].querySelector('.badge');
    if (pattern.indexOf(t) !== -1 || (level && level.textContent === searchText)) {
      rows[i].classList.remove('row-highlight');
      void rows[i].offsetWidth;
      rows[i].classList.add('row-highlight');
      if (!first) first = rows[i];
    }
  }
  if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

document.addEventListener('click', function (e) {
  if (!e.target.closest('.rec-docs-wrap')) {
    document.querySelectorAll('.rec-refs-popup.open').forEach(function (p) { p.classList.remove('open'); });
  }
});

renderThresholdsPanel();

// ═══════════════════════════════════════
// Gráficos
// ═══════════════════════════════════════
function drawAllCharts(stats) {
  drawTimelineChart();
  drawDbErrorsChart();
  drawSeverityChart(stats);
}

function redrawCharts() {
  if (analysis && viewCache && currentTab === 'overview') drawAllCharts(analysis.stats);
  else tabDirty.overview = true;
}

function destroyChart(name) {
  if (charts[name]) { charts[name].destroy(); charts[name] = null; }
}

// "YYYY-MM-DD HH:MM[:SS]" → minutos desde a época (UTC); null se não casar.
var MIN_TS_RE = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/;
function tsToMinute(ts) {
  var m = MIN_TS_RE.exec(String(ts || ''));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}
function minuteToLabel(min) {
  return new Date(min * 60000).toISOString().slice(0, 16).replace('T', ' ');
}

// Preenche buracos entre buckets e reagrega (passo >1 min) para no máximo ~1440 barras.
function buildTimelineSeries(tl) {
  var buckets = (tl && tl.buckets) || [];
  var pts = [];
  for (var i = 0; i < buckets.length; i++) {
    var m = tsToMinute(buckets[i].t);
    if (m !== null) pts.push({ m: m, b: buckets[i] });
  }
  if (!pts.length) return null;
  var min = Infinity, max = -Infinity;
  pts.forEach(function (p) { if (p.m < min) min = p.m; if (p.m > max) max = p.m; });
  var total = max - min + 1;
  var step = Math.max(1, Math.ceil(total / 1440));
  var n = Math.floor((max - min) / step) + 1;
  var s = { min: min, step: step, n: n, labels: [], error: [], fatal: [], conn: [] };
  for (var k = 0; k < n; k++) { s.labels.push(minuteToLabel(min + k * step)); s.error.push(0); s.fatal.push(0); s.conn.push(0); }
  pts.forEach(function (p) {
    var idx = Math.floor((p.m - min) / step);
    s.error[idx] += p.b.error || 0;
    s.fatal[idx] += p.b.fatal || 0;
    s.conn[idx] += p.b.conn || 0;
  });
  return s;
}

function drawTimelineChart() {
  destroyChart('timeline');
  var card = document.getElementById('card-timeline');
  var series = analysis._series || (analysis._series = buildTimelineSeries(analysis.timeline));
  if (!series) { card.style.display = 'none'; return; }
  card.style.display = '';
  var tc = themeColors();
  var episodes = (analysis.events && analysis.events.episodes) || [];

  // Faixas de indisponibilidade desenhadas sobre o eixo (sem plugin externo).
  var bands = {
    id: 'episodeBands',
    beforeDatasetsDraw: function (chart) {
      var x = chart.scales.x, area = chart.chartArea, ctx = chart.ctx;
      if (!x || !area) return;
      var w = area.width / series.n;
      ctx.save();
      ctx.fillStyle = 'rgba(248, 113, 113, 0.22)';
      episodes.forEach(function (ep) {
        var a = tsToMinute(ep.start);
        var b = tsToMinute(ep.end !== undefined && ep.end !== null && ep.end !== '' ? ep.end : ep.start);
        if (a === null) return;
        if (b === null || b < a) b = a;
        var i0 = Math.max(0, Math.floor((a - series.min) / series.step));
        var i1 = Math.min(series.n - 1, Math.floor((b - series.min) / series.step));
        if (i1 < 0 || i0 > series.n - 1) return;
        var left = x.getPixelForValue(i0) - w / 2;
        var right = x.getPixelForValue(i1) + w / 2;
        ctx.fillRect(left, area.top, Math.max(2, right - left), area.bottom - area.top);
      });
      ctx.restore();
    }
  };

  charts.timeline = new Chart(document.getElementById('chartTimeline').getContext('2d'), {
    type: 'bar',
    data: {
      labels: series.labels,
      datasets: [
        { type: 'bar', label: 'ERROR', data: series.error, backgroundColor: '#fb923c', stack: 's', yAxisID: 'y' },
        { type: 'bar', label: 'FATAL/PANIC', data: series.fatal, backgroundColor: '#f87171', stack: 's', yAxisID: 'y' },
        { type: 'line', label: 'Conexões', data: series.conn, borderColor: '#2dd4bf', backgroundColor: '#2dd4bf', borderWidth: 1.5, pointRadius: 0, tension: 0.2, yAxisID: 'y1' }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { color: tc.text } }, datalabels: { display: false } },
      scales: {
        x: { stacked: true, ticks: { color: tc.muted, maxTicksLimit: 12, maxRotation: 0 }, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, ticks: { color: tc.muted, precision: 0 }, grid: { color: tc.grid }, title: { display: true, text: 'erros/min', color: tc.muted } },
        y1: { position: 'right', beginAtZero: true, ticks: { color: tc.muted, precision: 0 }, grid: { display: false }, title: { display: true, text: 'conexões/min', color: tc.muted } }
      }
    },
    plugins: [bands]
  });
}

function drawDbErrorsChart() {
  destroyChart('dbErrors');
  var dbCounts = viewDbCounts();
  var keys = Object.keys(dbCounts);
  var note = document.getElementById('dbErrorsNote');
  var wrap = document.getElementById('dbErrorsWrap');
  // Sem db identificado (ex.: Azure sem db no prefixo e sessão sem "connection authorized" no arquivo): esconde o gráfico.
  var known = keys.filter(function (k) { return k !== '[unknown]'; });
  if (keys.length === 0 || known.length === 0) {
    wrap.style.display = 'none';
    note.style.display = '';
    note.textContent = keys.length === 0
      ? 'Nenhum ERROR/FATAL no período.'
      : 'Database não identificado nos erros deste log (o prefixo %t-%c- não traz database e as sessões não têm "connection authorized" no arquivo). Carregue também a hora anterior ou habilite log_connections.';
    return;
  }
  wrap.style.display = '';
  note.style.display = 'none';
  var sorted = keys.sort(function (a, b) { return dbCounts[b].total - dbCounts[a].total; }).slice(0, 10);
  var tc = themeColors();

  charts.dbErrors = new Chart(document.getElementById('chartDbErrors').getContext('2d'), {
    type: 'bar',
    data: {
      labels: sorted.map(function (d) { return pseudo('db', d); }),
      datasets: [
        { label: 'ERROR', data: sorted.map(function (d) { return dbCounts[d].error; }), backgroundColor: '#fb923c' },
        { label: 'FATAL/PANIC', data: sorted.map(function (d) { return dbCounts[d].fatal; }), backgroundColor: '#f87171' }
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: tc.text } },
        datalabels: {
          display: function (context) { return context.dataset.data[context.dataIndex] > 0; },
          color: '#fff',
          backgroundColor: 'rgba(0, 0, 0, 0.4)',
          borderRadius: 4,
          font: { size: 11, weight: 'bold' },
          padding: { top: 2, bottom: 2, left: 6, right: 6 }
        }
      },
      scales: {
        x: { stacked: true, display: false },
        y: { stacked: true, ticks: { color: tc.text, font: { size: 12 } }, grid: { display: false } }
      }
    }
  });
}

function drawSeverityChart(stats) {
  destroyChart('severity');
  if (!stats) return;
  var tc = themeColors();
  var labels = ['LOG', 'WARNING', 'ERROR', 'FATAL/PANIC'];
  var data = [stats.log || 0, stats.warning || 0, stats.error || 0, stats.fatal || 0];
  var colors = ['#60a5fa', '#fbbf24', '#fb923c', '#f87171'];

  charts.severity = new Chart(document.getElementById('chartSeverity').getContext('2d'), {
    type: 'doughnut',
    data: { labels: labels, datasets: [{ data: data, backgroundColor: colors, borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right', labels: { color: tc.text, font: { size: 12 } } } } }
  });
}

// ═══════════════════════════════════════
// ═══════════════════════════════════════
// Utilitários
// ═══════════════════════════════════════
function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Helpers de DOM: texto sempre via textContent (nunca HTML).
function cell(text, cls, right) {
  var td = document.createElement('td');
  td.textContent = text === null || text === undefined ? '' : String(text);
  if (cls) td.className = cls;
  if (right) td.style.textAlign = 'right';
  return td;
}

function queryCellDom(q) {
  var td = document.createElement('td');
  td.className = 'mono';
  if (!q) { td.textContent = '—'; td.style.color = 'var(--text3)'; return td; }
  var det = document.createElement('details');
  var sum = document.createElement('summary');
  sum.className = 'query-cell';
  sum.style.maxWidth = '600px';
  sum.textContent = shown(String(q).replace(/\s+/g, ' '));
  var full = document.createElement('div');
  full.className = 'query-full';
  full.textContent = shown(q);
  det.appendChild(sum);
  det.appendChild(full);
  td.appendChild(det);
  return td;
}

function csvCell(v) {
  var s = v === null || v === undefined ? '' : String(v);
  if (/^(?:[\t\r\n]|\s*[=+\-@])/.test(s)) s = "'" + s;   // evita injeção de fórmula (também com espaços/quebra de linha antes)
  return '"' + s.replace(/"/g, '""') + '"';
}

function downloadCsv(filename, rows) {
  var text = '﻿' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
  var url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  var a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

// ═══════════════════════════════════════
// Eventos (sem handlers inline: compatível com a CSP da página)
// ═══════════════════════════════════════
function wireUi() {
  var tabs = document.querySelectorAll('.tab-btn');
  for (var i = 0; i < tabs.length; i++) {
    tabs[i].addEventListener('click', (function (b) { return function () { switchTab(b.getAttribute('data-tab')); }; })(tabs[i]));
  }
  var sorts = document.querySelectorAll('[data-sort]');
  for (var j = 0; j < sorts.length; j++) {
    sorts[j].addEventListener('click', (function (t) { return function () { sortConn(t.getAttribute('data-sort')); }; })(sorts[j]));
  }
  var ACTIONS = {
    'toggle-log-dropdown': toggleLogDropdown,
    'pick-file': function () { document.getElementById('logFileInput').click(); },
    'export-errors': exportErrorsCsv,
    'export-slow': exportSlowCsv,
    'reset-conn-sort': resetConnSort,
    'reset-thresholds': resetThresholds
  };
  var acts = document.querySelectorAll('[data-action]');
  for (var k = 0; k < acts.length; k++) {
    var fn = ACTIONS[acts[k].getAttribute('data-action')];
    if (fn) acts[k].addEventListener('click', fn);
  }
}
wireUi();
