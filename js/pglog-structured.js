/*
 * pglog-structured.js — leitura de exportações estruturadas (CSV do Log Analytics,
 * JSON, NDJSON) para o pglog-core.js. Formato "Avançado": o caminho principal do
 * dashboard é o arquivo .txt/.log baixado do Azure.
 *
 * Sem dependências. Mesmos ambientes do core (navegador, Web Worker, Node).
 * A factory é autocontida e expõe factorySource, para o dashboard embuti-la no
 * Blob do worker (importScripts de arquivo relativo pode ser bloqueado em file://).
 *
 * API:
 *   PgLogStructured.detectFormat(probe)            -> 'csv' | 'json' | null
 *   PgLogStructured.createReader(format, probe, onUnit)
 *       reader.push(texto)  — qualquer tamanho de pedaço (o 1º push deve ser o probe)
 *       reader.end()
 *       reader.counters     — { records, unparsed }
 *   onUnit({ msg, meta }) é chamado por registro; meta = { time, level, pid, sqlstate, db, user, app, client }.
 */
(function (root, factory) {
  var api = factory();
  api.factorySource = factory.toString();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PgLogStructured = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var COLUMN_ALIASES = {
    message: ['message', 'msg', 'properties.message', 'properties_message', 'message_s'],
    time: ['timegenerated', 'time', 'timestamp', 'eventtime', 'time_generated', 'log_time'],
    level: ['errorlevel', 'errorlevel_s', 'properties.errorlevel', 'error_severity', 'severity', 'level'],
    pid: ['processid', 'processid_d', 'properties.processid', 'process_id', 'pid'],
    sqlstate: ['sqlerrcode', 'sqlerrcode_s', 'properties.sqlerrcode', 'sql_state_code', 'sqlstate'],
    db: ['databasename', 'databasename_s', 'database_name', 'datname', 'database', 'db'],
    user: ['username', 'username_s', 'user_name', 'usename', 'user'],
    app: ['applicationname', 'application_name', 'application_name_s', 'appname'],
    client: ['clientip', 'clientip_s', 'client_addr', 'connection_from', 'remote_host']
  };

  function normColName(n) {
    return String(n).replace(/\[[^\]]*\]/g, '').replace(/"/g, '').trim().toLowerCase();
  }

  function pickMeta(lookup) {
    // lookup: { nomeNormalizado: valor }
    var meta = {};
    for (var key in COLUMN_ALIASES) {
      var aliases = COLUMN_ALIASES[key];
      for (var i = 0; i < aliases.length; i++) {
        var v = lookup[aliases[i]];
        if (v !== undefined && v !== null && v !== '') { meta[key] = v; break; }
      }
    }
    return meta;
  }

  function flattenJson(obj) {
    var out = {};
    var props = obj.properties;
    if (typeof props === 'string' && props.charAt(0) === '{') {
      try { props = JSON.parse(props); } catch (e) { props = null; }
    }
    if (props && typeof props === 'object') {
      for (var k in props) {
        out[k.toLowerCase()] = props[k];
        out['properties.' + k.toLowerCase()] = props[k];
      }
    }
    for (var k2 in obj) {
      if (k2 === 'properties') continue;
      var lk = k2.toLowerCase();
      if (!(lk in out)) out[lk] = obj[k2];
    }
    return out;
  }

  function detectFormat(probe) {
    var c = probe.charAt(0);
    if (c === '[' || c === '{') return 'json';
    var nl = probe.indexOf('\n');
    var firstLine = nl === -1 ? probe : probe.substring(0, nl);
    if (!/^\d/.test(firstLine) && /(^|[,;\t])\s*"?(message|msg)"?\s*([,;\t]|$)/i.test(firstLine) && /[,;\t]/.test(firstLine)) return 'csv';
    return null;
  }

  function detectDelimiter(firstLine) {
    var counts = { ',': 0, ';': 0, '\t': 0 };
    var inQ = false;
    for (var i = 0; i < firstLine.length; i++) {
      var ch = firstLine.charAt(i);
      if (ch === '"') inQ = !inQ;
      else if (!inQ && ch in counts) counts[ch]++;
    }
    var best = ',';
    for (var d in counts) if (counts[d] > counts[best]) best = d;
    return best;
  }

  function createReader(format, probe, onUnit) {
    var counters = { records: 0, unparsed: 0 };
    var leftover = '';
    var csv = null;
    var jsonMode = null;   // 'ndjson' | 'whole'
    var jsonParts = null;

    function addStructured(lookup) {
      counters.records++;
      var meta = pickMeta(lookup);
      if (meta.message === undefined || meta.message === null || meta.message === '') return;
      var msg = String(meta.message).replace(/\r/g, '');
      if (!msg.trim()) return;
      onUnit({ msg: msg, meta: meta });
    }

    // ── CSV (RFC 4180, campos com aspas e quebras de linha) ──
    function emitCsvRow(row) {
      if (!csv.header) {
        csv.header = row.map(normColName);
        return;
      }
      var empty = true;
      for (var i = 0; i < row.length; i++) if (row[i] !== '') { empty = false; break; }
      if (empty) return;
      var lookup = {};
      for (var c = 0; c < csv.header.length && c < row.length; c++) lookup[csv.header[c]] = row[c];
      addStructured(lookup);
    }

    function pushCsv(data, final) {
      var d = csv.delim;
      for (var i = 0; i < data.length; i++) {
        var ch = data.charAt(i);
        if (csv.inQ) {
          if (csv.quotePending) {
            csv.quotePending = false;
            if (ch === '"') { csv.field += '"'; continue; }
            csv.inQ = false;   // aspas de fechamento: cai no tratamento sem aspas abaixo
          } else if (ch === '"') {
            csv.quotePending = true; continue;
          } else {
            var q = data.indexOf('"', i);
            if (q === -1) { csv.field += data.substring(i); i = data.length; continue; }
            csv.field += data.substring(i, q);
            i = q - 1;
            continue;
          }
        }
        if (ch === '"' && csv.field === '') { csv.inQ = true; continue; }
        if (ch === d) { csv.row.push(csv.field); csv.field = ''; continue; }
        if (ch === '\n') { csv.row.push(csv.field); csv.field = ''; emitCsvRow(csv.row); csv.row = []; continue; }
        if (ch === '\r') continue;
        csv.field += ch;
      }
      if (final) {
        csv.quotePending = false; csv.inQ = false;
        if (csv.field !== '' || csv.row.length) { csv.row.push(csv.field); emitCsvRow(csv.row); }
        csv.field = ''; csv.row = [];
      }
    }

    // ── JSON (array, {"records":[...]} ou NDJSON) ──
    function handleJsonValue(v) {
      if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) handleJsonValue(v[i]); return; }
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v.records)) { handleJsonValue(v.records); return; }
      addStructured(flattenJson(v));
    }

    function pushJson(data) {
      if (jsonMode === 'whole') { jsonParts.push(data); return; }
      var lines = data.split('\n');
      leftover = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        var l = lines[i].trim();
        if (!l) continue;
        try { handleJsonValue(JSON.parse(l)); } catch (e) { counters.unparsed++; }
      }
    }

    // inicialização
    if (format === 'csv') {
      var nl = probe.indexOf('\n');
      csv = { delim: detectDelimiter(nl === -1 ? probe : probe.substring(0, nl)), header: null, row: [], field: '', inQ: false, quotePending: false };
    } else {
      var firstLine = probe.split('\n')[0].trim();
      jsonMode = 'whole';
      if (firstLine.charAt(0) === '{') {
        try { JSON.parse(firstLine); jsonMode = 'ndjson'; } catch (e) { /* JSON formatado → whole */ }
      }
      if (jsonMode === 'whole') jsonParts = [];
    }

    return {
      counters: counters,
      push: function (text) {
        if (!text) return;
        if (format === 'csv') pushCsv(text, false);
        else pushJson(leftover + text);
        // pushJson reatribui leftover; no modo whole ele fica vazio
        if (format === 'csv') leftover = '';
      },
      end: function () {
        if (format === 'csv') {
          pushCsv('', true);
        } else if (jsonMode === 'whole') {
          var all = jsonParts.join('');
          jsonParts = [];
          try { handleJsonValue(JSON.parse(all)); } catch (e) { counters.unparsed++; }
        } else if (leftover.trim()) {
          try { handleJsonValue(JSON.parse(leftover)); } catch (e) { counters.unparsed++; }
          leftover = '';
        }
      }
    };
  }

  return { detectFormat: detectFormat, createReader: createReader, COLUMN_ALIASES: COLUMN_ALIASES };
});
