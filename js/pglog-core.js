/*
 * pglog-core.js — parsing e agregação de logs do PostgreSQL
 * (foco: Azure Database for PostgreSQL Flexible Server).
 *
 * Sem dependências. Roda em três ambientes:
 *  - navegador:  window.PgLogCore
 *  - Web Worker: o dashboard serializa a factory (factorySource) num Blob,
 *                o que funciona inclusive abrindo o HTML via file://
 *  - Node:       module.exports (testes em tests/)
 *
 * IMPORTANTE: a factory não pode referenciar nada fora dela — ela é
 * serializada com Function.prototype.toString() para montar o worker.
 */
(function (root, factory) {
  // Módulo opcional de exportações estruturadas (CSV/JSON). No Node é carregado aqui e exposto como
  // global para a factory (que, no worker, o recebe via importScripts/Blob e o enxerga do mesmo jeito).
  if (typeof module === 'object' && module.exports && typeof PgLogStructured === 'undefined') {
    try { globalThis.PgLogStructured = require('./pglog-structured.js'); } catch (e) { /* sem suporte estruturado */ }
  }
  var api = factory();
  api.factorySource = factory.toString();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PgLogCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ═══════════════════════════════════════
  // Severidades
  // ═══════════════════════════════════════
  var LEVEL_ALT = 'DEBUG[1-5]?|INFO|NOTICE|WARNING|ERROR|LOG|FATAL|PANIC|DETAIL|HINT|CONTEXT|STATEMENT|QUERY|LOCATION';
  var LEVEL_ONLY_RE = new RegExp('^(' + LEVEL_ALT + '):\\s*([\\s\\S]*)$');
  var LEVEL_EXACT_RE = new RegExp('^(' + LEVEL_ALT + ')$');
  // Linhas auxiliares: anexadas ao evento principal anterior da mesma sessão.
  var ATTACH_FIELDS = { DETAIL: 'detail', HINT: 'hint', CONTEXT: 'context', STATEMENT: 'statement', QUERY: 'query', LOCATION: 'location' };

  // ═══════════════════════════════════════
  // log_line_prefix → RegExp
  // ═══════════════════════════════════════
  // Prefixos conhecidos testados na auto-detecção (ordem = desempate).
  var KNOWN_PREFIXES = [
    '%t-%c-',                                              // padrão do Azure Flexible Server
    '%t [%p]: db=%d,user=%u,app=%a,client=%h ',
    '%m [%p]: db=%d,user=%u,app=%a,client=%h ',
    '%t:%r:%u@%d:[%p]:[%x]:',
    '%m:%r:%u@%d:[%p]:[%x]:',
    '%t [%p]: [%l-1] user=%u,db=%d,app=%a,client=%h ',     // recomendado pelo pgBadger
    '%m [%p]: [%l-1] user=%u,db=%d,app=%a,client=%h ',
    '%m [%p] ',                                            // padrão do PostgreSQL community
    '%t [%p] '
  ];

  var TS = '\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}';
  // Fuso: abreviação (UTC, BRT) ou offset numérico (-03, +0530). Nunca engole '-'/'+' depois de letras,
  // para não conflitar com separadores como em '%t-%c-'.
  var TZ = '(?: ([A-Za-z][A-Za-z0-9_/]*|[+-]\\d{2}(?::?\\d{2})?))?';

  // O regex de prefixo só enxerga os primeiros PREFIX_SCAN caracteres da linha (o resto é concatenado à mensagem).
  var PREFIX_SCAN = 2000;

  function lazy(field) { return { re: '(.*?)', fields: [field] }; }

  var TOKENS = {
    t: { re: '(' + TS + ')' + TZ, fields: ['ts', 'tz'] },
    m: { re: '(' + TS + '\\.\\d{3})' + TZ, fields: ['ts', 'tz'] },
    n: { re: '(\\d+\\.\\d{3})', fields: ['epoch'] },
    s: { re: '(' + TS + ')' + TZ, fields: [null, null] },
    p: { re: '(\\d+)', fields: ['pid'] },
    P: { re: '(\\d*)', fields: [null] },
    c: { re: '([0-9a-fA-F]+\\.[0-9a-fA-F]+)', fields: ['session'] },
    l: { re: '(\\d+)', fields: [null] },
    x: { re: '(-?\\d*)', fields: ['txid'] },
    v: { re: '(\\S*?)', fields: [null] },
    e: { re: '([0-9A-Z]{5})', fields: ['sqlstate'] },
    Q: { re: '(-?\\d+)', fields: ['queryId'] },
    u: lazy('user'),
    d: lazy('db'),
    a: lazy('app'),
    h: lazy('client'),
    r: lazy('client'),
    L: lazy(null),
    b: lazy('backendType'),
    i: lazy('commandTag')
  };

  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function compilePrefix(prefix) {
    var src = '^';
    var fields = [];
    var optionalOpen = false;
    for (var i = 0; i < prefix.length; i++) {
      var ch = prefix.charAt(i);
      if (ch === '%' && i + 1 < prefix.length) {
        var k = prefix.charAt(++i);
        // padding (%-10u, %10p): ignora a largura
        while ((k === '-' || (k >= '0' && k <= '9')) && i + 1 < prefix.length) k = prefix.charAt(++i);
        if (k === '%') { src += '%'; continue; }
        if (k === 'q') { src += '(?:'; optionalOpen = true; continue; }
        var tok = TOKENS[k];
        if (!tok) { src += escapeRe('%' + k); continue; }
        // Tokens preguiçosos seguidos de um delimitador improvável nos valores viram classes delimitadas
        // (evita backtracking polinomial em linhas hostis).
        var nx = prefix.charAt(i + 1);
        if ((k === 'u' || k === 'd') && (nx === ',' || nx === '@' || nx === ':')) src += '([^' + nx + ']*)';
        else if (k === 'h' && nx === ' ') src += '([^ ]*)';
        else src += tok.re;
        fields = fields.concat(tok.fields);
      } else {
        src += escapeRe(ch);
      }
    }
    if (optionalOpen) src += ')?';
    src += '\\s*(' + LEVEL_ALT + '):\\s*(.*)$';
    fields.push('level', 'message');
    return { prefix: prefix, re: new RegExp(src), fields: fields };
  }

  function detectPrefix(lines) {
    var best = null, bestCount = 0;
    for (var i = 0; i < KNOWN_PREFIXES.length; i++) {
      var c = compilePrefix(KNOWN_PREFIXES[i]);
      var n = 0;
      for (var j = 0; j < lines.length; j++) {
        var ln = lines[j], c0 = ln.charCodeAt(0);
        if (c0 < 48 || c0 > 57) continue;   // todo prefixo conhecido começa com timestamp
        if (c.re.test(ln.length > PREFIX_SCAN ? ln.substring(0, PREFIX_SCAN) : ln)) n++;
      }
      if (n > bestCount) { best = c; bestCount = n; }
    }
    return best;
  }

  // ═══════════════════════════════════════
  // Construção do registro
  // ═══════════════════════════════════════
  function cleanValue(v) {
    if (!v) return '';
    v = String(v).trim();
    if (v === '[unknown]' || v === '[local]' || v === '-') return '';
    return v;
  }

  function isoToTs(iso) {
    // 2024-01-02T03:04:05.678Z → 2024-01-02 03:04:05.678
    return iso.replace('T', ' ').replace(/Z$/, '').replace(/(\.\d{3})\d+/, '$1');
  }

  function normalizeTime(v) {
    if (v === null || v === undefined || v === '') return { ts: '', tz: '' };
    var s = String(v).trim();
    var m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/.exec(s);
    if (m) return { ts: isoToTs(m[1] + ' ' + m[2]), tz: m[3] === 'Z' ? 'UTC' : (m[3] || '') };
    var t = Date.parse(s);
    if (!isNaN(t)) return { ts: isoToTs(new Date(t).toISOString()), tz: 'UTC' };
    return { ts: '', tz: '' };
  }

  function newRecord() {
    // Campos opcionais (detail, hint, context, statement, query, location, schemaName, tableName, columnName) só existem quando há valor.
    return { ts: '', tz: '', hour: '', pid: '', session: '', txid: '', db: '', user: '', app: '', client: '', sqlstate: '', level: '', message: '', raw: '', noise: '' };
  }

  // Internação de strings curtas e repetidas (nível, fuso, user/db/app/client, hora) para economizar memória.
  var internMap = Object.create(null), internCount = 0, lastHour = '';
  function intern(v) {
    if (v.length > 64) return v;
    var h = internMap[v];
    if (h !== undefined) return h;
    if (++internCount > 5000) { internMap = Object.create(null); internCount = 1; }
    internMap[v] = v;
    return v;
  }

  function buildRecord(m, compiled, tail) {
    var rec = newRecord();
    for (var g = 0; g < compiled.fields.length; g++) {
      var f = compiled.fields[g];
      if (f && m[g + 1] !== undefined) rec[f] = m[g + 1];
    }
    if (rec.epoch) {
      rec.ts = isoToTs(new Date(Math.round(parseFloat(rec.epoch) * 1000)).toISOString());
      rec.tz = 'UTC';
      delete rec.epoch;
    }
    if (rec.user) rec.user = intern(cleanValue(rec.user));
    if (rec.db) rec.db = intern(cleanValue(rec.db));
    if (rec.app) rec.app = intern(cleanValue(rec.app));
    if (rec.client) rec.client = intern(cleanValue(rec.client).replace(/\(\d+\)$/, ''));
    rec.level = intern(rec.level.toUpperCase());
    if (rec.tz) rec.tz = intern(rec.tz);
    rec.message = ((rec.message || '') + (tail || '')).trim();
    var ts = rec.ts;
    if (lastHour !== '' && ts.lastIndexOf(lastHour, 0) === 0) rec.hour = lastHour;
    else rec.hour = lastHour = ts.substring(0, 13);
    return rec;
  }

  // ═══════════════════════════════════════
  // Fragmentos JSON embutidos (Azure) e módulo estruturado
  // ═══════════════════════════════════════
  // CSV/JSON/NDJSON vivem em pglog-structured.js (global PgLogStructured, se carregado).
  function structured() { return typeof PgLogStructured !== 'undefined' ? PgLogStructured : null; }

  function detectFormat(probe) {
    var S = structured();
    return (S && S.detectFormat(probe)) || 'text';
  }

  // No Azure o DETAIL/HINT/... vem na mesma linha, como fragmentos JSON escapados:
  //   msg","hint": "...","statement": "..."   (a última aspa pode faltar se a linha foi truncada)
  var FRAG_FIELDS = { statement: 'statement', hint: 'hint', context: 'context', query: 'query', detail: 'detail', location: 'location', schema_name: 'schemaName', table_name: 'tableName', column_name: 'columnName' };
  var HAS_OWN = Object.prototype.hasOwnProperty;
  // Sufixo truncado de um marcador de fragmento: ","  ","sta  ","key"  ","key":  ","key": (cortado no meio da chave)
  var PARTIAL_MARK_RE = /^","(?:[a-z][a-z0-9_]*(?:"(?::(?: "?)?)?)?)?$/;
  var MAX_KEY_LEN = 40;

  function unescapeJson(s) {
    var i = s.indexOf('\\');
    if (i === -1) return s;
    var n = s.length, out = [], st = 0, c, cc, k, hex;
    while (i !== -1 && i + 1 < n) {
      out.push(s.substring(st, i));
      c = s.charAt(i + 1);
      if (c === 'u' && i + 6 <= n) {
        hex = 0;
        for (k = i + 2; k < i + 6; k++) {
          cc = s.charCodeAt(k);
          if (cc >= 48 && cc <= 57) hex = hex * 16 + cc - 48;
          else if (cc >= 97 && cc <= 102) hex = hex * 16 + cc - 87;
          else if (cc >= 65 && cc <= 70) hex = hex * 16 + cc - 55;
          else { hex = -1; break; }
        }
        if (hex >= 0) { out.push(String.fromCharCode(hex)); st = i + 6; i = s.indexOf('\\', st); continue; }
      }
      switch (c) {
        case 'n': out.push('\n'); break;
        case 't': out.push('\t'); break;
        case 'r': out.push('\r'); break;
        case 'b': out.push('\b'); break;
        case 'f': out.push('\f'); break;
        default: out.push(c);
      }
      st = i + 2;
      i = s.indexOf('\\', st);
    }
    out.push(s.substring(st));
    return out.join('');
  }

  function isEscaped(s, pos) {
    var n = 0;
    while (pos - 1 - n >= 0 && s.charCodeAt(pos - 1 - n) === 92) n++;
    return (n & 1) === 1;
  }

  /** Se há um marcador de fragmento completo em msg[p..] (","chave": "), devolve o índice do início do valor; senão -1. */
  function markAt(msg, p) {
    var q = p + 3, c = msg.charCodeAt(q), lim = q + MAX_KEY_LEN;
    if (!(c >= 97 && c <= 122)) return -1;
    q++;
    while (q < lim) {
      c = msg.charCodeAt(q);
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) q++;
      else break;
    }
    if (msg.charCodeAt(q) === 34 && msg.charCodeAt(q + 1) === 58 && msg.charCodeAt(q + 2) === 32 && msg.charCodeAt(q + 3) === 34) return q + 4;
    return -1;
  }

  /** Remove um sufixo truncado (marcador cortado no meio da chave ou aspa final solta) de um trecho de mensagem. */
  function stripTruncated(s) {
    var p = s.lastIndexOf('","');
    if (p !== -1 && s.length - p <= MAX_KEY_LEN + 8 && !isEscaped(s, p) && PARTIAL_MARK_RE.test(s.substring(p))) return s.substring(0, p);
    var n = s.length;
    if (n > 0 && s.charCodeAt(n - 1) === 44 && s.charCodeAt(n - 2) === 34 && !isEscaped(s, n - 2)) return s.substring(0, n - 2);   // ",
    if (n > 0 && s.charCodeAt(n - 1) === 34 && !isEscaped(s, n - 1)) {
      // aspa final solta: só se houver número ímpar de aspas não escapadas (no Azure as aspas da mensagem vêm como \")
      var q = 0;
      for (var i = s.indexOf('"'); i !== -1; i = s.indexOf('"', i + 1)) if (!isEscaped(s, i)) q++;
      if (q & 1) return s.substring(0, n - 1);
    }
    return s;
  }

  /**
   * Separa a mensagem principal dos fragmentos JSON e desescapa tudo (O(n), sem backtracking).
   * Devolve o nome do campo do último fragmento (para onde vão as linhas de continuação) ou null.
   */
  function splitFragments(rec) {
    var msg = rec.message;
    var marks = null;
    var p = msg.indexOf('","');
    while (p !== -1) {
      if (!isEscaped(msg, p)) {
        var vs = markAt(msg, p);
        if (vs !== -1) (marks || (marks = [])).push(p, vs);
      }
      p = msg.indexOf('","', p + 1);
    }
    if (!marks) {
      var lc = msg.charCodeAt(msg.length - 1), esc = msg.indexOf('\\"') !== -1;
      if (esc || lc === 34 || lc === 44 || msg.indexOf('","') !== -1) {
        var t = (lc === 34 || lc === 44 || msg.indexOf('","') !== -1) ? stripTruncated(msg) : msg;
        if (esc) t = unescapeJson(t);
        if (t !== msg) rec.message = t.trim();
      }
      return null;
    }
    rec.message = unescapeJson(msg.substring(0, marks[0])).trim();
    var lastField = null;
    for (var i = 0; i < marks.length; i += 2) {
      var last = i === marks.length - 2;
      var v = msg.substring(marks[i + 1], last ? msg.length : marks[i + 2]);
      if (last) {
        var n = v.length;
        if (n > 0 && v.charCodeAt(n - 1) === 34 && !isEscaped(v, n - 1)) v = v.substring(0, n - 1);
        else v = stripTruncated(v);
      }
      v = unescapeJson(v);
      var key = msg.substring(marks[i] + 3, msg.indexOf('"', marks[i] + 3));
      var f = HAS_OWN.call(FRAG_FIELDS, key) ? FRAG_FIELDS[key] : null;
      if (f) { rec[f] = rec[f] ? rec[f] + '\n' + v : v; lastField = f; }
      else { (rec.extra || (rec.extra = Object.create(null)))[key] = v; lastField = 'extra:' + key; }
    }
    return lastField;
  }

  // ═══════════════════════════════════════
  // Parser em streaming
  // ═══════════════════════════════════════
  var DETECT_SAMPLE = 300;
  var MAX_SESSION_KEYS = 50000;

  /**
   * Cria um parser incremental. Chame push(texto) quantas vezes quiser
   * (os pedaços podem cortar linhas e registros em qualquer ponto) e end() no final.
   * options.prefix: log_line_prefix explícito; vazio = auto-detecção.
   */
  function createLogParser(options) {
    options = options || {};
    var userPrefix = options.prefix && String(options.prefix).trim() ? String(options.prefix) : null;
    var compiled = userPrefix ? compilePrefix(userPrefix) : null;
    var prefixDetected = !!compiled;

    var format = null;
    var entries = [];
    var leftover = '';
    var pending = [];
    var current = null;
    var currentField = null;
    var currentExtra = null;   // chave de rec.extra quando a última chave de fragmento não é um campo conhecido
    var lastByKey = Object.create(null);
    var lastKeyCount = 0;
    var counters = { lines: 0, unparsed: 0, records: 0 };

    var reader = null;     // leitor do módulo estruturado (CSV/JSON), quando for o caso

    // ── registro → entries ──
    function sessionKey(rec) { return rec.session || rec.pid || ''; }

    function remember(entry) {
      var key = sessionKey(entry);
      if (!key) return;
      if (!(key in lastByKey)) {
        if (++lastKeyCount > MAX_SESSION_KEYS) { lastByKey = Object.create(null); lastKeyCount = 1; }
      }
      lastByKey[key] = entry;
    }

    function handleRecord(rec, raw, fragField) {
      var attach = ATTACH_FIELDS[rec.level];
      if (attach) {
        var key = sessionKey(rec);
        var target = key ? lastByKey[key] : current;
        if (target) {
          target[attach] = target[attach] ? target[attach] + '\n' + rec.message : rec.message;
          target.raw += '\n' + raw;
          current = target;
          currentField = attach;
          currentExtra = null;
          return;
        }
      }
      rec.raw = raw;
      entries.push(rec);
      current = rec;
      setField(fragField);
      remember(rec);
    }

    function setField(f) {
      currentField = null; currentExtra = null;
      if (!f) return;
      if (f.indexOf('extra:') === 0) currentExtra = f.substring(6);
      else currentField = f;
    }

    function continuation(line) {
      if (!current) { counters.unparsed++; return; }
      current.raw += '\n' + line;
      if (currentField) current[currentField] = (current[currentField] || '') + '\n' + line;
      else if (currentExtra !== null && current.extra) current.extra[currentExtra] = (current.extra[currentExtra] || '') + '\n' + line;
      else current.message += '\n' + line;
    }

    function processLine(line) {
      var loc = line.indexOf('","LOCPATH"');   // sufixo de exportação JSON antiga do Azure
      if (loc !== -1) line = line.substring(0, loc);
      if (loc !== -1 && !line.trim()) return;
      var head = line.length > PREFIX_SCAN ? line.substring(0, PREFIX_SCAN) : line;
      var m = compiled.re.exec(head);
      if (m) {
        var rec = buildRecord(m, compiled, head === line ? '' : line.substring(PREFIX_SCAN));
        var ff = splitFragments(rec);
        handleRecord(rec, line, ff);
      } else continuation(line);
    }

    function processStructured(unit) {
      var lines = unit.msg.split('\n');
      var first = lines[0];
      var meta = unit.meta;
      var m = compiled.re.exec(first.length > PREFIX_SCAN ? first.substring(0, PREFIX_SCAN) : first);
      var rec;
      if (m) {
        rec = buildRecord(m, compiled, first.length > PREFIX_SCAN ? first.substring(PREFIX_SCAN) : '');
      } else {
        rec = newRecord();
        var t = normalizeTime(meta.time);
        rec.ts = t.ts; rec.tz = t.tz; rec.hour = rec.ts.substring(0, 13);
        var lvl = meta.level ? String(meta.level).toUpperCase() : '';
        var lm = LEVEL_ONLY_RE.exec(first);
        if (lm) { rec.level = lm[1].toUpperCase(); rec.message = lm[2].trim(); }
        else { rec.level = LEVEL_EXACT_RE.test(lvl) ? lvl : 'LOG'; rec.message = first.trim(); }
      }
      if (!rec.pid && meta.pid !== undefined) rec.pid = String(meta.pid).replace(/\.0+$/, '');
      if (!rec.sqlstate && meta.sqlstate) rec.sqlstate = String(meta.sqlstate);
      if (!rec.db && meta.db) rec.db = cleanValue(meta.db);
      if (!rec.user && meta.user) rec.user = cleanValue(meta.user);
      if (!rec.app && meta.app) rec.app = cleanValue(meta.app);
      if (!rec.client && meta.client) rec.client = cleanValue(meta.client);
      handleRecord(rec, first);
      for (var k = 1; k < lines.length; k++) if (lines[k].trim()) continuation(lines[k]);
    }

    function processUnit(u) {
      counters.lines++;
      if (u.line !== undefined) processLine(u.line);
      else processStructured(u);
    }

    function flushPending() {
      if (!compiled) {
        var sample = [];
        for (var i = 0; i < pending.length; i++) sample.push(pending[i].line !== undefined ? pending[i].line : pending[i].msg.split('\n')[0]);
        compiled = detectPrefix(sample);
        prefixDetected = !!compiled;
        if (!compiled) compiled = compilePrefix(KNOWN_PREFIXES[0]);
      }
      for (var j = 0; j < pending.length; j++) processUnit(pending[j]);
      pending = [];
    }

    function addUnit(u) {
      if (compiled && pending.length === 0) { processUnit(u); return; }
      pending.push(u);
      if (pending.length >= DETECT_SAMPLE) flushPending();
    }

    function addLine(line) {
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      if (!line.trim()) return;
      addUnit({ line: line });
    }

    // ── texto ──
    function pushText(data) {
      var lines = data.split('\n');
      leftover = lines.pop();
      for (var i = 0; i < lines.length; i++) addLine(lines[i]);
    }

    function startFormat(probe) {
      format = detectFormat(probe);
      if (format !== 'text') {
        reader = structured().createReader(format, probe, addUnit);
        reader.push(probe);
        leftover = '';
      }
    }

    function push(text) {
      if (!text) return;
      if (format === null) {
        var probe = (leftover + text).replace(/^﻿/, '').replace(/^\s+/, '');
        if (!probe || probe.indexOf('\n') === -1) { leftover += text; return; }
        leftover = probe;
        startFormat(probe);
        if (format === 'text') { var d0 = leftover; leftover = ''; pushText(d0); }
        return;
      }
      if (reader) { reader.push(text); return; }
      var data = leftover + text;
      leftover = '';
      pushText(data);
    }

    function end() {
      if (format === null) {
        var probe = leftover.replace(/^﻿/, '').replace(/^\s+/, '');
        if (probe) { leftover = probe; startFormat(probe); }
      }
      if (reader) reader.end();
      else if (format === 'text') {
        if (leftover) { addLine(leftover); leftover = ''; }
      }
      if (pending.length || !compiled) flushPending();
      return {
        entries: entries,
        format: format || 'text',
        prefix: compiled ? compiled.prefix : null,
        prefixDetected: prefixDetected,
        lines: counters.lines,
        records: reader ? reader.counters.records : 0,
        unparsed: counters.unparsed + (reader ? reader.counters.unparsed : 0)
      };
    }

    return { push: push, end: end };
  }

  /**
   * Lê um File/Blob em pedaços, decodificando UTF-8 em streaming
   * (caracteres multibyte cortados na fronteira do pedaço são preservados).
   */
  function parseFile(file, options, onProgress) {
    options = options || {};
    var chunkSize = options.chunkSize || 16 * 1024 * 1024;
    var parser = createLogParser(options);
    var decoder = new TextDecoder('utf-8');
    var offset = 0;
    function step() {
      if (offset >= file.size) {
        parser.push(decoder.decode());
        return Promise.resolve(parser.end());
      }
      var end = Math.min(offset + chunkSize, file.size);
      return file.slice(offset, end).arrayBuffer().then(function (buf) {
        parser.push(decoder.decode(new Uint8Array(buf), { stream: true }));
        offset = end;
        if (onProgress) onProgress(Math.min(99, Math.round(offset / file.size * 100)));
        return step();
      });
    }
    return step();
  }

  // ═══════════════════════════════════════
  // Normalização
  // ═══════════════════════════════════════
  // Mensagens de erro se repetem muito: cache limitado (resultado é função pura da mensagem).
  var normCache = Object.create(null), normCount = 0;
  function normalizeMsg(msg) {
    if (msg.length > 400) return normalizeMsgRaw(msg);
    var hit = normCache[msg];
    if (hit !== undefined) return hit;
    var r = normalizeMsgRaw(msg);
    if (++normCount > 4000) { normCache = Object.create(null); normCount = 1; }
    normCache[msg] = r;
    return r;
  }

  function normalizeMsgRaw(msg) {
    var n = (msg.length > 1000 ? msg.substring(0, 1000) : msg).replace(/\s+/g, ' ');
    if (n.length > 200) n = n.substring(0, 200);
    n = n.replace(/\b\d{4,}\b/g, 'N');
    n = n.replace(/at character \d+/g, 'at character N');
    n = n.replace(/"[^"]*"/g, '"..."');
    if (n.indexOf('.') !== -1 || n.indexOf(':') !== -1) {
      n = n.replace(/\b(?:fd[0-9a-f:]+|(?:\d{1,3}\.){3}\d{1,3})\b/gi, '<IP>');
    }
    n = n.replace(/port=\d+/g, 'port=N');
    if (n.length > 200) n = n.substring(0, 200) + '...';
    return n;
  }

  function normalizeQuery(q) {
    return String(q)
      .replace(/\s+/g, ' ')
      .replace(/'(?:[^']|'')*'/g, '?')
      .replace(/\$\d+/g, '?')
      .replace(/\b\d+(?:\.\d+)?\b/g, '?')
      .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, '(?, ...)')
      .trim()
      .substring(0, 1000);
  }

  function isIdentCode(c) { return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127; }

  /** Mascara literais SQL: '...' (com '' e, após E, \), $$...$$ e $tag$...$tag$. Literal não fechado mascara até o fim. Linear. */
  function maskLiterals(s) {
    if (s.indexOf("'") === -1 && s.indexOf('$') === -1) return s;
    var n = s.length, out = '', run = 0, i = 0, c, j, esc, prev;
    while (i < n) {
      c = s.charCodeAt(i);
      if (c === 39) {
        prev = i > 0 ? s.charCodeAt(i - 1) : 0;
        esc = (prev === 69 || prev === 101) && !(i > 1 && isIdentCode(s.charCodeAt(i - 2)));
        j = i + 1;
        var closed = false;
        while (j < n) {
          var d = s.charCodeAt(j);
          if (esc && d === 92) { j += 2; continue; }
          if (d === 39) {
            if (s.charCodeAt(j + 1) === 39) { j += 2; continue; }
            closed = true; break;
          }
          j++;
        }
        out += s.substring(run, i) + "'?'";
        if (!closed) return out;
        i = j + 1; run = i;
        continue;
      }
      if (c === 36 && !(i > 0 && isIdentCode(s.charCodeAt(i - 1)))) {
        // tag: $ [A-Za-z_][A-Za-z0-9_]* $   (ou $$)
        j = i + 1;
        var d0 = s.charCodeAt(j);
        if ((d0 >= 65 && d0 <= 90) || (d0 >= 97 && d0 <= 122) || d0 === 95) {
          j++;
          while (j < n) {
            d0 = s.charCodeAt(j);
            if ((d0 >= 65 && d0 <= 90) || (d0 >= 97 && d0 <= 122) || d0 === 95 || (d0 >= 48 && d0 <= 57)) j++; else break;
          }
        }
        if (s.charCodeAt(j) === 36) {
          var tag = s.substring(i, j + 1);
          var endAt = s.indexOf(tag, j + 1);
          out += s.substring(run, i) + "'?'";
          if (endAt === -1) return out;
          i = endAt + tag.length; run = i;
          continue;
        }
      }
      i++;
    }
    return run === 0 ? s : out + s.substring(run);
  }

  /** Índice do ')' que fecha o '(' em openIdx (parênteses balanceados), ou -1 se não fecha. */
  function matchParen(s, openIdx) {
    var depth = 0;
    for (var i = openIdx; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c === 40) depth++;
      else if (c === 41 && --depth === 0) return i;
    }
    return -1;
  }

  /** Troca o conteúdo do grupo de parênteses que começa logo após cada ocorrência de marker (que termina em '(') por '?'. */
  function maskGroupAfter(s, marker) {
    var p = s.indexOf(marker);
    if (p === -1) return s;
    var out = '', from = 0;
    while (p !== -1) {
      var open = p + marker.length - 1;
      var close = matchParen(s, open);
      out += s.substring(from, open + 1) + '?';
      if (close === -1) return out + ')';
      from = close;
      p = s.indexOf(marker, close);
    }
    return out + s.substring(from);
  }

  /** Mascara o valor em ")=(valor)" com parênteses balanceados (DETAIL: Key (col)=(valor)). */
  function maskKeyValues(s) {
    return maskGroupAfter(s, ')=(');
  }

  var AZURE_HOST_SUFFIX = '.postgres.database.azure.com';
  function maskAzureHosts(s) {
    var p = s.indexOf(AZURE_HOST_SUFFIX);
    if (p === -1) return s;
    var out = '', from = 0;
    while (p !== -1) {
      var st = p;
      while (st > from) {
        var c = s.charCodeAt(st - 1);
        if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46) st--; else break;
      }
      out += s.substring(from, st) + '<HOST>';
      from = p + AZURE_HOST_SUFFIX.length;
      p = s.indexOf(AZURE_HOST_SUFFIX, from);
    }
    return out + s.substring(from);
  }

  var MASK_EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  var MASK_IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  var MASK_IPV6_RE = /(^|[^0-9A-Za-z:])(?=[0-9a-fA-F:]{0,45}(?:[a-fA-F]|::))((?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4})(?![0-9A-Za-z:])/g;
  var MASK_HOSTEQ_RE = /\bhost=(?!<)[^\s,;)]+/g;

  /** Mascara IPs, e-mails, hostnames, literais SQL e valores de chave/linha (DETAIL). Sem regex quadrática. */
  function maskText(s) {
    if (!s) return s;
    s = String(s);
    s = maskLiterals(s);
    if (s.indexOf('Failing row contains (') !== -1) s = maskGroupAfter(s, 'Failing row contains (');
    if (s.indexOf(')=(') !== -1) s = maskKeyValues(s);
    if (s.indexOf('@') !== -1) s = s.replace(MASK_EMAIL_RE, '<EMAIL>');
    s = s.replace(MASK_IPV4_RE, '<IP>');
    if (s.indexOf(':') !== -1) s = s.replace(MASK_IPV6_RE, '$1<IP>');
    s = maskAzureHosts(s);
    if (s.indexOf('host=') !== -1) s = s.replace(MASK_HOSTEQ_RE, 'host=?');
    return s;
  }

  // ═══════════════════════════════════════
  // Agregação
  // ═══════════════════════════════════════
  var MAX_ERROR_GROUPS = 5000, OTHER_PATTERNS = '(outros padrões)';
  var MAX_SLOW = 500, MAX_TEMP = 500, MAX_LIST = 2000;

  var RE_DURATION = /^duration: ([\d.]+) ms(?:\s+(statement|execute [^:]*|parse [^:]*|bind [^:]*|plan):\s*([\s\S]*))?$/;
  var RE_CKPT_START = /^(checkpoint|restartpoint) starting: (.*)/;
  var RE_CKPT_DONE = /^(checkpoint|restartpoint) complete: /;
  var RE_CKPT_FREQ = /checkpoints are occurring too frequently \((\d+) seconds? apart\)/;
  var RE_AUTOVAC = /^automatic (aggressive )?(vacuum|analyze) (to prevent wraparound )?of table "([^"]+)"/;
  var RE_TEMP = /^temporary file: path "([^"]+)", size (\d+)/;
  var RE_LOCK = /^process (\d+) (still waiting for|acquired) (\S+) on ([\s\S]+?) after ([\d.]+) ms/;
  var RE_LIFECYCLE = /^(database system (is ready to accept( read-only)? connections|was shut down|is shut down|is shutting down|is starting up|was interrupted|is in recovery mode|was not properly shut down)|received (fast|smart|immediate) shutdown request|terminating any other active server processes|issuing SIGKILL|could not do fast promotion|automatic recovery in progress|redo (starts|done) at|all server processes terminated)/;
  var RE_TERMINATED = /^(.{1,80}?) \(PID (\d+)\) was terminated by (?:signal (\d+)|exception)/;
  var RE_RECOVERY_FATAL = /the database system (is (starting up|shutting down|in recovery mode)|is not yet accepting connections)|not yet accepting connections/;
  var RE_SESSION_TIME = /session time: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/;
  var MAX_SESSION_INFO = 200000;
  var MAX_FATAL_TS = 50000;

  function num(re, s) { var m = re.exec(s); return m ? parseFloat(m[1]) : null; }

  function trimList(list, max, key) {
    if (list.length > max * 4) {
      list.sort(function (a, b) { return b[key] - a[key]; });
      list.length = max;
    }
  }

  function tsToMs(ts) {
    if (!ts) return NaN;
    // Usado só para medir a janela do log (taxa por hora); o fuso é irrelevante aqui.
    return Date.parse(ts.replace(' ', 'T') + 'Z');
  }

  function lifecycleKind(msg) {
    if ((msg.indexOf('was terminated by') !== -1 && RE_TERMINATED.test(msg)) || msg.indexOf('terminating any other') === 0 || msg.indexOf('issuing SIGKILL') === 0 || msg.indexOf('all server processes terminated') === 0) return 'crash';
    if (msg.indexOf('received ') === 0 || msg.indexOf('database system was shut down') === 0 || msg.indexOf('database system is shut down') === 0 || msg.indexOf('database system is shutting down') === 0) return 'shutdown';
    if (msg.indexOf('database system is ready') === 0) return 'ready';
    if (msg.indexOf('database system is starting up') === 0 || msg.indexOf('database system was interrupted') === 0) return 'startup';
    if (msg.indexOf('database system was not properly') === 0 || msg.indexOf('automatic recovery') === 0 || msg.indexOf('redo ') === 0 || msg.indexOf('could not do fast promotion') === 0) return 'recovery';
    return 'other';
  }

  // ── Classificação de ruído ──
  // FATAL/PANIC de autenticação, autorização ou SSL nunca é ruído: é sinal de problema real (ou de ataque).
  function isSecurityFatal(e) {
    if (e.level === 'PANIC') return true;
    if (e.level !== 'FATAL') return false;
    var m = e.message;
    return m.indexOf('authentication failed') !== -1 || m.indexOf('pg_hba.conf') !== -1 || m.indexOf('SSL') !== -1 ||
      m.indexOf('password') !== -1 || m.indexOf('permission denied') !== -1 ||
      (m.indexOf('role ') === 0 && m.indexOf('does not exist') !== -1);
  }

  function classifyNoise(e) {
    var n = classifyNoiseRaw(e);
    return n && isSecurityFatal(e) ? '' : n;
  }

  function classifyNoiseRaw(e) {
    var s = e.statement, q = e.query, c = e.context, m = e.message, a = e.app;
    if ((s && (s.indexOf("service='datadog-agent'") !== -1 || s.indexOf('DDIGNORE') !== -1)) ||
        (q && (q.indexOf("service='datadog-agent'") !== -1 || q.indexOf('DDIGNORE') !== -1)) ||
        (c && c.indexOf('datadog.') !== -1) ||
        (a && a.length <= 13 && (a = a.toLowerCase()) && (a === 'datadog-agent' || a === 'datadog')) ||
        (e.user && e.user.toLowerCase() === 'datadog')) return 'monitoring';
    if (e.user === 'azuresu' || e.db === 'azure_sys' || e.db === 'azure_maintenance') return 'platform';
    var c0 = m.charCodeAt(0);
    if ((c0 === 91 && (m.indexOf('[pg-availability]') === 0 || m.indexOf('[Microsoft Entra]') === 0)) ||
        (c0 === 112 && m.indexOf('pg_qs:') === 0) ||
        m.indexOf('pgms_') !== -1 && (m.indexOf('pgms_wait_sampling') !== -1 || m.indexOf('pgms_stats') !== -1) ||
        (c && (c.indexOf('query_store.') !== -1 || c.indexOf('pgms_') !== -1)) ||
        (s && (s.indexOf('pgms_wait_sampling') !== -1 || s.indexOf('query_store.') !== -1))) return 'platform';
    return '';
  }

  function sessionVals(msg) {
    // extrai user=/database=/host= de connection authorized/disconnection (sem regex aninhada)
    var o = {}, m;
    if ((m = /(?:^| )user=("?)([^\s"\\]*)/.exec(msg))) o.user = m[2];
    if ((m = / database=("?)([^\s"\\]*)/.exec(msg))) o.db = m[2];
    if ((m = / application_name=(.*?)(?: SSL |$)/.exec(msg))) o.app = m[1];
    return o;
  }

  /**
   * options.excludeNoise: agrega só as entries não-ruído, sem copiar o array (o enriquecimento e a classificação
   * rodam antes em todas). Episódios, lifecycle, checkpoints e logSettings saem iguais nas duas variantes.
   */
  function analyze(entries, options) {
    var skipNoise = !!(options && options.excludeNoise);
    var stats = { total: 0, error: 0, fatal: 0, warning: 0, log: 0, notice: 0, info: 0, debug: 0, conn: 0, disconn: 0, chk: 0, slow: 0, autovac: 0, tempFiles: 0, tempBytes: 0, lockWaits: 0, errorNoNoise: 0, connApp: 0, disconnApp: 0, noise: { monitoring: 0, platform: 0 } };
    var errorGroups = {};
    var connStats = {};
    var ev = { slowQueries: [], slowGroups: {}, checkpoints: [], checkpointWarnings: 0, autovacuum: [], tempFiles: [], lockWaits: [], lifecycle: [], episodes: [], sessions: null };
    var first = '', last = '', spanTz = '';
    var ckptReason = '';
    var afterPromotion = false;
    var seen = { lockWaits: false };
    var recoveryFatals = [], fatalsSorted = true;
    var buckets = {};
    var sessAgg = {}, sessTotals = { count: 0, withDuration: 0, shortCount: 0, withDurationApp: 0, shortCountApp: 0 };
    var flags = { slow: false, chk: false, autovac: false, tempFiles: false, conn: false, disconn: false };
    var groupCount = 0;
    var sessionInfo = Object.create(null);
    var sessionCount = 0;
    var i, e;

    // ── passada 1: enriquecimento por sessão ──
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      var sk = e.session;
      if (!sk) continue;
      var m0 = e.message;
      if (m0.charCodeAt(0) !== 99 && m0.charCodeAt(0) !== 100) continue;   // 'c'onnection / 'd'isconnection
      var isRecv = m0.indexOf('connection received:') === 0;
      var isAuth = m0.indexOf('connection authorized:') === 0;
      var isDisc = m0.indexOf('disconnection:') === 0;
      if (!isRecv && !isAuth && !isDisc) continue;
      var si = sessionInfo[sk];
      if (!si) {
        if (sessionCount >= MAX_SESSION_INFO) continue;
        si = sessionInfo[sk] = { user: '', db: '', app: '', client: '', authorized: false, disconnected: false };
        sessionCount++;
      }
      var hm = /(?:^| )host=(\S+)/.exec(m0);
      if (hm && !si.client) si.client = cleanValue(hm[1]).replace(/\(\d+\)$/, '');
      if (isRecv) continue;
      var sv = sessionVals(m0);
      if (sv.user && !si.user) si.user = cleanValue(sv.user);
      if (sv.db && !si.db) si.db = cleanValue(sv.db);
      if (sv.app && !si.app) si.app = cleanValue(sv.app);
      if (isAuth) si.authorized = true;
      else si.disconnected = true;
    }
    // (passada 2 — preencher campos vazios e classificar ruído — roda dentro da passada 3, entry a entry)
    var openSessions = 0, k0;
    for (k0 in sessionInfo) if (sessionInfo[k0].authorized && !sessionInfo[k0].disconnected) openSessions++;

    function trackConn(e, type) {
      var key = (e.user || '[unknown]') + '|' + (e.app || '[unknown]') + '|' + (e.db || '[unknown]');
      if (!connStats[key]) connStats[key] = { user: e.user || '[unknown]', app: e.app || '[unknown]', db: e.db || '[unknown]', conn: 0, disconn: 0, sslerr: 0 };
      connStats[key][type]++;
    }

    function pushLifecycle(e, msg) {
      if (ev.lifecycle.length >= MAX_LIST) return;
      var first1 = msg.split('\n')[0];
      ev.lifecycle.push({ ts: e.ts, level: e.level, message: first1, entry: e, kind: e.level === 'PANIC' ? 'crash' : lifecycleKind(first1) });
    }

    function extractEvents(e) {
      var msg = e.message;
      var c0 = msg.charAt(0);
      var m;
      if (c0 === 'd' && (m = RE_DURATION.exec(msg))) {
        var ms = parseFloat(m[1]);
        var query = m[3] || e.statement || '';
        if (m[2] === 'plan') {
          var qt = /Query Text: ([\s\S]*?)(?:\n\s*[A-Z][\w ]*:|$)/.exec(query);
          if (qt) query = qt[1];
        }
        stats.slow++;
        ev.slowQueries.push({ ms: ms, entry: e, query: query });
        trimList(ev.slowQueries, MAX_SLOW, 'ms');
        var key = query ? normalizeQuery(query) : '(sem texto da query — habilite log_min_duration_statement)';
        var g = ev.slowGroups[key];
        if (!g) g = ev.slowGroups[key] = { query: key, sample: query.substring(0, 4000), count: 0, totalMs: 0, maxMs: 0, db: e.db, user: e.user };
        g.count++; g.totalMs += ms; if (ms > g.maxMs) { g.maxMs = ms; g.sample = query.substring(0, 4000); }
        return;
      }
      if (c0 === 'c' || c0 === 'r') {
        if ((m = RE_CKPT_START.exec(msg))) { ckptReason = m[2].trim(); return; }
        if (RE_CKPT_DONE.test(msg)) {
          stats.chk++;
          var wm = /wrote (\d+) buffers \(([\d.]+)%\)/.exec(msg);
          ev.checkpoints.push({
            ts: e.ts, kind: msg.indexOf('restartpoint') === 0 ? 'restartpoint' : 'checkpoint', reason: ckptReason,
            buffers: wm ? parseInt(wm[1], 10) : null, pct: wm ? parseFloat(wm[2]) : null,
            writeS: num(/write=([\d.]+) s/, msg), syncS: num(/sync=([\d.]+) s/, msg), totalS: num(/total=([\d.]+) s/, msg),
            distanceKB: num(/distance=(\d+) kB/, msg), estimateKB: num(/estimate=(\d+) kB/, msg),
            afterRecovery: afterPromotion || ckptReason.indexOf('end-of-recovery') !== -1
          });
          if (ev.checkpoints.length > MAX_LIST * 5) ev.checkpoints.shift();
          ckptReason = '';
          afterPromotion = false;
          return;
        }
      }
      if (msg.indexOf('checkpoints are occurring') !== -1 && RE_CKPT_FREQ.test(msg)) { ev.checkpointWarnings++; return; }
      if (c0 === 'a' && (m = RE_AUTOVAC.exec(msg))) {
        stats.autovac++;
        ev.autovacuum.push({
          ts: e.ts, table: m[4], op: m[2], aggressive: !!m[1], wraparound: !!m[3],
          elapsedS: num(/elapsed: ([\d.]+) s/, msg) || 0,
          deadNotRemovable: num(/(\d+) are dead but not yet removable/, msg) || 0,
          removed: num(/tuples: (\d+) removed/, msg) || 0
        });
        trimList(ev.autovacuum, MAX_LIST, 'elapsedS');
        return;
      }
      if (c0 === 't' && (m = RE_TEMP.exec(msg))) {
        var size = parseInt(m[2], 10);
        stats.tempFiles++; stats.tempBytes += size;
        ev.tempFiles.push({ ts: e.ts, size: size, db: e.db, user: e.user, query: e.statement || '', entry: e });
        trimList(ev.tempFiles, MAX_TEMP, 'size');
        return;
      }
      if (c0 === 'p' && (m = RE_LOCK.exec(msg))) {
        seen.lockWaits = true;
        if (m[2] === 'still waiting for') {
          stats.lockWaits++;
          ev.lockWaits.push({ ts: e.ts, pid: m[1], mode: m[3], object: m[4], waitMs: parseFloat(m[5]), db: e.db, user: e.user, detail: e.detail || '', query: e.statement || '', entry: e });
          trimList(ev.lockWaits, MAX_LIST, 'waitMs');
        }
        return;
      }
      if ((msg.indexOf('was terminated by') !== -1 && RE_TERMINATED.test(msg)) || RE_LIFECYCLE.test(msg)) {
        if (msg.indexOf('could not do fast promotion') === 0) afterPromotion = true;
        pushLifecycle(e, msg);
      }
    }

    function trackSession(e, msg) {
      var m = RE_SESSION_TIME.exec(msg);
      sessTotals.count++;
      if (!m) return;
      var secs = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
      var key = (e.user || '[unknown]') + '|' + (e.app || '[unknown]') + '|' + (e.db || '[unknown]');
      var a = sessAgg[key];
      if (!a) a = sessAgg[key] = { user: e.user || '[unknown]', app: e.app || '[unknown]', db: e.db || '[unknown]', count: 0, totalS: 0, maxS: 0, shortCount: 0 };
      a.count++; a.totalS += secs; if (secs > a.maxS) a.maxS = secs;
      sessTotals.withDuration++;
      if (!e.noise) sessTotals.withDurationApp++;
      if (secs < 1) { a.shortCount++; sessTotals.shortCount++; if (!e.noise) sessTotals.shortCountApp++; }
    }

    // Entries de ruído ignoradas na agregação (excludeNoise): só alimentam span, logSettings e lifecycle.
    function noiseOnlyEvents(e, msg, lvl) {
      if (lvl === 'LOG') {
        var c0 = msg.charCodeAt(0);
        if (c0 === 100 && msg.indexOf('duration: ') === 0) flags.slow = true;                       // d
        else if (c0 === 99 && RE_CKPT_DONE.test(msg)) flags.chk = true;                            // c
        else if (c0 === 97 && RE_AUTOVAC.test(msg)) flags.autovac = true;                           // a
        else if (c0 === 116 && RE_TEMP.test(msg)) flags.tempFiles = true;                           // t
        else if (c0 === 112 && RE_LOCK.test(msg)) seen.lockWaits = true;                            // p
        if ((msg.indexOf('was terminated by') !== -1 && RE_TERMINATED.test(msg)) || RE_LIFECYCLE.test(msg)) {
          if (msg.indexOf('could not do fast promotion') === 0) afterPromotion = true;
          pushLifecycle(e, msg);
        }
      } else if (lvl === 'PANIC') pushLifecycle(e, msg);
      if (msg.indexOf('connection received:') !== -1) flags.conn = true;
      if (msg.indexOf('disconnection:') !== -1) flags.disconn = true;
    }

    var curBk = null;
    // ── passada 3: agregação ──
    for (i = 0; i < entries.length; i++) {
      e = entries[i];
      var inf = e.session ? sessionInfo[e.session] : null;
      if (inf) {
        if (!e.user) e.user = inf.user;
        if (!e.db) e.db = inf.db;
        if (!e.app) e.app = inf.app;
        if (!e.client) e.client = inf.client;
      }
      var nz = classifyNoise(e);
      if (nz) { e.noise = nz; stats.noise[nz]++; } else if (e.noise !== '') e.noise = '';
      var msg = e.message;
      var lvl = e.level;
      var ets = e.ts;
      if (ets) {
        if (!first || ets < first) first = ets;
        if (!last || ets > last) last = ets;
        if (!spanTz && e.tz) spanTz = e.tz;
      }
      if (skipNoise && e.noise) { noiseOnlyEvents(e, msg, lvl); continue; }
      stats.total++;

      var bk = null;
      if (ets) {
        if (curBk !== null && ets.lastIndexOf(curBk.t, 0) === 0) bk = curBk;
        else {
          var tkey = ets.substring(0, 16);
          bk = buckets[tkey];
          if (!bk) bk = buckets[tkey] = { t: tkey, error: 0, fatal: 0, warning: 0, conn: 0, disconn: 0, noise: 0, errorApp: 0, fatalApp: 0, warningApp: 0, connApp: 0, disconnApp: 0 };
          curBk = bk;
        }
        if (e.noise) bk.noise++;
      }

      if (lvl === 'ERROR') { stats.error++; if (bk) { bk.error++; if (!e.noise) bk.errorApp++; } }
      else if (lvl === 'FATAL' || lvl === 'PANIC') {
        stats.fatal++;
        if (bk) { bk.fatal++; if (!e.noise) bk.fatalApp++; }
        if (lvl === 'FATAL' && recoveryFatals.length < MAX_FATAL_TS && RE_RECOVERY_FATAL.test(msg)) {
          if (recoveryFatals.length && ets < recoveryFatals[recoveryFatals.length - 1]) fatalsSorted = false;
          recoveryFatals.push(ets);
        }
      }
      else if (lvl === 'WARNING') { stats.warning++; if (bk) { bk.warning++; if (!e.noise) bk.warningApp++; } }
      else if (lvl === 'LOG') stats.log++;
      else if (lvl === 'NOTICE') stats.notice++;
      else if (lvl === 'INFO') stats.info++;
      else if (lvl.indexOf('DEBUG') === 0) stats.debug++;
      if ((lvl === 'ERROR' || lvl === 'FATAL' || lvl === 'PANIC') && !e.noise) stats.errorNoNoise++;

      if (lvl === 'LOG') extractEvents(e);
      else if (lvl === 'PANIC') pushLifecycle(e, msg);

      var mc = msg.charCodeAt(0);
      if (mc === 99 && msg.indexOf('connection received:') === 0) {
        stats.conn++; trackConn(e, 'conn');
        if (bk) { bk.conn++; if (!e.noise) bk.connApp++; }
        if (!e.noise) stats.connApp++;
      } else if (mc === 100 && msg.indexOf('disconnection:') === 0) {
        stats.disconn++; trackConn(e, 'disconn'); trackSession(e, msg);
        if (bk) { bk.disconn++; if (!e.noise) bk.disconnApp++; }
        if (!e.noise) stats.disconnApp++;
      }
      var isSSLError = msg.indexOf('SSL error') !== -1;
      if (isSSLError) trackConn(e, 'sslerr');

      if (lvl === 'ERROR' || lvl === 'FATAL' || lvl === 'PANIC' || lvl === 'WARNING' || isSSLError) {
        var pattern = normalizeMsg(msg);
        var displayLvl = (isSSLError && lvl === 'LOG') ? 'SSL_ERR' : lvl;
        var groupKey = displayLvl + '||' + (e.db || '-') + '||' + (e.noise || '') + '||' + pattern;
        var grp = errorGroups[groupKey];
        if (!grp) {
          if (groupCount >= MAX_ERROR_GROUPS) {
            // excedente: um grupo agregado por nível/ruído
            groupKey = displayLvl + '||-||' + (e.noise || '') + '||' + OTHER_PATTERNS;
            grp = errorGroups[groupKey];
            if (!grp) {
              grp = errorGroups[groupKey] = { pattern: OTHER_PATTERNS, patternLower: OTHER_PATTERNS, firstMessageLower: '', level: displayLvl, db: '-', sqlstate: '', noise: e.noise || '', users: {}, count: 0, samples: [], firstTs: '', lastTs: '' };
            }
          } else {
            groupCount++;
            grp = errorGroups[groupKey] = {
              pattern: pattern, patternLower: pattern.toLowerCase(),
              firstMessageLower: msg.substring(0, 500).toLowerCase(),
              level: displayLvl, db: e.db || '-', sqlstate: e.sqlstate || '', noise: e.noise || '', users: {}, count: 0, samples: [],
              firstTs: '', lastTs: ''
            };
          }
        }
        grp.count++;
        // Primeira/última ocorrência (mesmo formato de ts em todas as entries: comparação de texto basta).
        if (ets) {
          if (!grp.firstTs || ets < grp.firstTs) grp.firstTs = ets;
          if (ets > grp.lastTs) grp.lastTs = ets;
        }
        if (e.user) grp.users[e.user] = (grp.users[e.user] || 0) + 1;
        if (grp.samples.length < 50) grp.samples.push(e);
      }
    }

    ev.slowQueries.sort(function (a, b) { return b.ms - a.ms; });
    if (ev.slowQueries.length > MAX_SLOW) ev.slowQueries.length = MAX_SLOW;
    ev.tempFiles.sort(function (a, b) { return b.size - a.size; });
    if (ev.tempFiles.length > MAX_TEMP) ev.tempFiles.length = MAX_TEMP;
    ev.autovacuum.sort(function (a, b) { return b.elapsedS - a.elapsedS; });
    if (ev.autovacuum.length > MAX_LIST) ev.autovacuum.length = MAX_LIST;
    ev.lockWaits.sort(function (a, b) { return b.waitMs - a.waitMs; });
    if (ev.lockWaits.length > MAX_LIST) ev.lockWaits.length = MAX_LIST;
    var groups = [];
    for (var k in ev.slowGroups) groups.push(ev.slowGroups[k]);
    groups.sort(function (a, b) { return b.totalMs - a.totalMs; });
    ev.slowGroupList = groups;

    // ── episódios de indisponibilidade ──
    var open = null, li, it;
    if (!fatalsSorted) recoveryFatals.sort();
    // nº de elementos de arr (ordenado) < v (strict) ou <= v (!strict)
    function boundIdx(arr, v, upper) {
      var lo = 0, hi = arr.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (upper ? arr[mid] <= v : arr[mid] < v) lo = mid + 1; else hi = mid;
      }
      return lo;
    }
    function closeEpisode(endTs, completed) {
      var ms = tsToMs(endTs) - tsToMs(open.start);
      open.end = endTs;
      open.downtimeS = isNaN(ms) ? 0 : Math.round(ms / 1000);
      open.completed = completed;
      var fd = boundIdx(recoveryFatals, endTs, true) - boundIdx(recoveryFatals, open.start, false);
      open.fatalDuring = fd > 0 ? fd : 0;
      ev.episodes.push(open);
      open = null;
    }
    for (li = 0; li < ev.lifecycle.length; li++) {
      it = ev.lifecycle[li];
      if (it.kind === 'ready') { if (open) closeEpisode(it.ts, true); continue; }
      if (it.kind === 'other') continue;
      if (!open) {
        open = { start: it.ts, end: '', downtimeS: 0, cause: 'unknown', signal: null, processType: '', pid: '', query: '', fatalDuring: 0, completed: false, processes: [] };
        if (it.kind === 'shutdown') open.cause = 'shutdown';
      }
      var tm = RE_TERMINATED.exec(it.message);
      if (tm) {
        var psig = tm[3] ? parseInt(tm[3], 10) : null;
        var det = it.entry.detail || '';
        var fp = det.indexOf('Failed process was running: ');
        var pq = fp === 0 ? det.substring(28) : det;
        open.processes.push({ processType: tm[1], pid: tm[2], signal: psig, query: pq });
        if (open.processes.length === 1) { open.processType = tm[1]; open.pid = tm[2]; open.signal = psig; open.query = pq; }
        if (open.cause !== 'panic' && open.cause !== 'oom') open.cause = psig === 9 ? 'oom' : 'signal';
      }
      if (it.level === 'PANIC') open.cause = 'panic';
    }
    if (open) closeEpisode(last, false);

    // checkpoints concluídos dentro de um episódio também contam como pós-recovery
    // (episódios são cronológicos e disjuntos: busca binária pelo último episódio que começa <= ck.ts)
    var eps = ev.episodes;
    for (var ci = 0; ci < ev.checkpoints.length && eps.length; ci++) {
      var ck = ev.checkpoints[ci];
      if (ck.afterRecovery) continue;
      var lo = 0, hi = eps.length;
      while (lo < hi) { var md = (lo + hi) >> 1; if (eps[md].start <= ck.ts) lo = md + 1; else hi = md; }
      if (lo > 0 && ck.ts <= eps[lo - 1].end) ck.afterRecovery = true;
    }

    // ── sessões ──
    var byKey = [];
    for (var sk2 in sessAgg) {
      var a = sessAgg[sk2];
      byKey.push({ user: a.user, app: a.app, db: a.db, count: a.count, avgS: a.count ? a.totalS / a.count : 0, maxS: a.maxS, shortCount: a.shortCount });
    }
    byKey.sort(function (x, y) { return y.count - x.count; });
    if (byKey.length > MAX_LIST) byKey.length = MAX_LIST;
    ev.sessions = { count: sessTotals.count, withDuration: sessTotals.withDuration, shortCount: sessTotals.shortCount, withDurationApp: sessTotals.withDurationApp, shortCountApp: sessTotals.shortCountApp, byKey: byKey, openWithoutDisconnect: openSessions };

    // ── timeline por minuto ──
    var tkeys = Object.keys(buckets).sort();
    var tbuckets = [];
    for (var ti = 0; ti < tkeys.length; ti++) tbuckets.push(buckets[tkeys[ti]]);

    var logSettings = {
      slowQueries: stats.slow > 0 || flags.slow, checkpoints: stats.chk > 0 || flags.chk, autovacuum: stats.autovac > 0 || flags.autovac,
      lockWaits: seen.lockWaits, tempFiles: stats.tempFiles > 0 || flags.tempFiles, connections: stats.conn > 0 || flags.conn, disconnections: stats.disconn > 0 || flags.disconn
    };

    var spanMs = tsToMs(last) - tsToMs(first);
    var hours = isNaN(spanMs) ? 1 : Math.max(spanMs / 3600000, 1 / 60);

    return {
      stats: stats, errorGroups: errorGroups, connStats: connStats, events: ev, span: { first: first, last: last, hours: hours, tz: spanTz },
      timeline: { bucketMs: 60000, buckets: tbuckets }, logSettings: logSettings
    };
  }

  /**
   * Soma ocorrências de grupos de erro cujo padrão ou mensagem original contém o texto (case-insensitive).
   * opts.includeNoise (default false): inclui grupos de ruído; opts.noiseOnly: conta só ruído.
   */
  function makeErrorPatternCount(errorGroups, opts) {
    opts = opts || {};
    var includeNoise = !!opts.includeNoise, noiseOnly = !!opts.noiseOnly;
    var cache = {};
    return function (text) {
      if (text in cache) return cache[text];
      var t = String(text).toLowerCase();
      var c = 0;
      for (var k in errorGroups) {
        var g = errorGroups[k];
        if (noiseOnly ? !g.noise : (g.noise && !includeNoise)) continue;
        if (g.level === text || g.patternLower.indexOf(t) !== -1 || g.firstMessageLower.indexOf(t) !== -1) c += g.count;
      }
      cache[text] = c;
      return c;
    };
  }

  return {
    KNOWN_PREFIXES: KNOWN_PREFIXES,
    compilePrefix: compilePrefix,
    detectPrefix: detectPrefix,
    createLogParser: createLogParser,
    parseFile: parseFile,
    normalizeMsg: normalizeMsg,
    normalizeQuery: normalizeQuery,
    maskText: maskText,
    analyze: analyze,
    makeErrorPatternCount: makeErrorPatternCount
  };
});
