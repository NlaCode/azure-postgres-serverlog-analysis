'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../js/pglog-core.js');

const fx = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

function parseString(text, opts) {
  const p = Core.createLogParser(opts);
  p.push(text);
  return p.end();
}

function parseInPieces(text, size, opts) {
  const p = Core.createLogParser(opts);
  for (let i = 0; i < text.length; i += size) p.push(text.substring(i, i + size));
  return p.end();
}

function shape(entries) {
  return entries.map((e) => ({ ts: e.ts, level: e.level, message: e.message, statement: e.statement, detail: e.detail, raw: e.raw }));
}

test('detecta prefixo padrão do Azure (%t-%c-) e anexa DETAIL/STATEMENT', () => {
  const r = parseString(fx('azure-default.log'));
  assert.equal(r.format, 'text');
  assert.equal(r.prefix, '%t-%c-');
  assert.equal(r.prefixDetected, true);
  const dup = r.entries.find((e) => e.message.startsWith('duplicate key'));
  assert.equal(dup.level, 'ERROR');
  assert.equal(dup.session, '66b6a1f0.1a2b');
  assert.equal(dup.detail, 'Key (id)=(42) already exists.');
  assert.match(dup.statement, /^INSERT INTO pedido \(id, cliente\)\n\tVALUES \(42, 'joão@exemplo.com'\)$/);
  assert.ok(!r.entries.some((e) => e.level === 'STATEMENT' || e.level === 'DETAIL' || e.level === 'HINT'));
});

test('formato legado db=,user=,app=,client= com app contendo espaços', () => {
  const r = parseString(fx('legacy-meta.log'));
  assert.equal(r.prefix, '%t [%p]: db=%d,user=%u,app=%a,client=%h ');
  const err = r.entries.find((e) => e.level === 'ERROR');
  assert.equal(err.db, 'vendas');
  assert.equal(err.user, 'app_user');
  assert.equal(err.app, 'PostgreSQL JDBC Driver');
  assert.equal(err.client, '10.0.0.5');
  assert.equal(err.pid, '1234');
  assert.equal(err.statement, 'SELECT * FROM clientes');
  const bg = r.entries.find((e) => e.pid === '999');
  assert.equal(bg.db, '');
  assert.equal(bg.client, '');
});

test('formato com txid e milissegundos (%m:%r:%u@%d:[%p]:[%x]:)', () => {
  const r = parseString(fx('txid.log'));
  assert.match(r.prefix, /%[tm]:%r:%u@%d:\[%p\]:\[%x\]:/);
  assert.equal(r.entries.length, 3);
  assert.equal(r.entries[0].user, 'datadog');
  assert.equal(r.entries[0].client, '10.0.0.7');
  assert.equal(r.entries[0].ts, '2026-08-09 22:00:00.123');
  assert.equal(r.entries[1].user, '');
  assert.equal(r.entries[2].txid, '5555');
});

test('fuso diferente de UTC é aceito', () => {
  const text = '2026-08-09 19:00:00 -03-66b6a1f0.1a2b-ERROR:  boom\n2026-08-09 19:00:01 BRT-66b6a1f0.1a2b-LOG:  ok\n';
  const r = parseString(text);
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0].tz, '-03');
  assert.equal(r.entries[0].session, '66b6a1f0.1a2b');
  assert.equal(r.entries[1].tz, 'BRT');
});

test('log_line_prefix informado pelo usuário tem prioridade', () => {
  const text = '2026-08-09 22:00:00.000 UTC [77] app@vendas ERROR:  x\n';
  const r = parseString(text, { prefix: '%m [%p] %u@%d ' });
  assert.equal(r.prefixDetected, true);
  assert.equal(r.entries[0].user, 'app');
  assert.equal(r.entries[0].db, 'vendas');
});

test('severidades NOTICE/INFO/DEBUG viram eventos próprios', () => {
  const text = [
    '2026-08-09 22:00:00 UTC-1.1-NOTICE:  relation "x" already exists, skipping',
    '2026-08-09 22:00:00 UTC-1.1-INFO:  something',
    '2026-08-09 22:00:00 UTC-1.1-DEBUG1:  dbg', ''
  ].join('\n');
  const r = parseString(text);
  assert.deepEqual(r.entries.map((e) => e.level), ['NOTICE', 'INFO', 'DEBUG1']);
});

test('P1.1: resultado idêntico para qualquer tamanho de pedaço (linhas de continuação na fronteira)', () => {
  const text = fx('azure-default.log');
  const whole = shape(parseString(text).entries);
  for (const size of [1, 3, 7, 50, 333]) {
    assert.deepEqual(shape(parseInPieces(text, size).entries), whole, 'chunk=' + size);
  }
});

test('P1.2: UTF-8 multibyte cortado na fronteira do Blob é preservado', async () => {
  const text = fx('azure-default.log');
  const blob = new Blob([Buffer.from(text, 'utf8')]);
  const expected = shape(parseString(text).entries);
  for (const chunkSize of [1, 2, 5, 13]) {
    const r = await Core.parseFile(blob, { chunkSize });
    assert.deepEqual(shape(r.entries), expected, 'chunkSize=' + chunkSize);
  }
  const r = await Core.parseFile(blob, { chunkSize: 5 });
  const dup = r.entries.find((e) => e.message.startsWith('duplicate key'));
  assert.ok(dup.statement.includes('joão'));
  assert.ok(!r.entries.some((e) => e.raw.includes('\uFFFD')));
});

test('CRLF e BOM são tratados', () => {
  const text = '\uFEFF2026-08-09 22:00:00 UTC-1.1-ERROR:  a\r\n2026-08-09 22:00:01 UTC-1.1-LOG:  b\r\n';
  const r = parseString(text);
  assert.deepEqual(r.entries.map((e) => e.message), ['a', 'b']);
});

test('P2.7: CSV do Log Analytics com aspas escapadas e quebra de linha', () => {
  const text = fx('export.csv');
  const r = parseString(text);
  assert.equal(r.format, 'csv');
  assert.equal(r.records, 3);
  assert.equal(r.entries.length, 3);
  assert.equal(r.entries[1].message, 'duplicate key value violates unique constraint "pedido_pkey"');
  assert.equal(r.entries[1].sqlstate, '23505');
  assert.equal(r.entries[2].message, 'duration: 3000.0 ms  statement: SELECT 1,\n 2');
  assert.deepEqual(shape(parseInPieces(text, 4).entries), shape(r.entries));
});

test('P2.7: JSON {"records": [...]} sem prefixo usa campos estruturados', () => {
  const r = parseString(fx('export-noprefix.json'));
  assert.equal(r.format, 'json');
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0].level, 'ERROR');
  assert.equal(r.entries[0].message, 'deadlock detected');
  assert.equal(r.entries[0].pid, '77');
  assert.equal(r.entries[0].sqlstate, '40P01');
  assert.equal(r.entries[0].ts, '2026-08-09 22:00:00.000');
});

test('P2.7: NDJSON', () => {
  const text = fx('export.ndjson');
  const r = parseInPieces(text, 9);
  assert.equal(r.format, 'json');
  assert.equal(r.entries.length, 2);
  assert.equal(r.entries[0].level, 'FATAL');
  assert.equal(r.entries[1].hour, '2026-08-09 23');
});

test('P1.3: analyze extrai duration, checkpoint, autovacuum, temp file, lock wait e ciclo de vida', () => {
  const a = Core.analyze(parseString(fx('azure-default.log')).entries);
  const s = a.stats;
  assert.equal(s.slow, 2);
  assert.equal(s.chk, 1);
  assert.equal(s.autovac, 1);
  assert.equal(s.tempFiles, 1);
  assert.equal(s.tempBytes, 104857600);
  assert.equal(s.lockWaits, 1);
  assert.equal(s.conn, 1);
  assert.equal(s.disconn, 1);
  assert.equal(s.fatal, 1);

  assert.equal(a.events.slowQueries[0].ms, 2100.5);
  assert.equal(a.events.slowGroupList.length, 1, 'as duas queries normalizam para o mesmo grupo');
  assert.equal(a.events.slowGroupList[0].count, 2);
  assert.match(a.events.slowGroupList[0].query, /cliente = \? AND id IN \(\?, \.\.\.\)/);

  const ck = a.events.checkpoints[0];
  assert.equal(ck.reason, 'wal');
  assert.equal(ck.buffers, 1234);
  assert.equal(ck.writeS, 29.8);
  assert.equal(ck.distanceKB, 524288);
  assert.equal(a.events.checkpointWarnings, 1);

  const av = a.events.autovacuum[0];
  assert.equal(av.table, 'vendas.public.pedido');
  assert.equal(av.elapsedS, 700.5);
  assert.equal(av.deadNotRemovable, 250000);

  assert.equal(a.events.tempFiles[0].query, 'SELECT * FROM pedido ORDER BY cliente');
  const lw = a.events.lockWaits[0];
  assert.equal(lw.mode, 'ShareLock');
  assert.equal(lw.waitMs, 1000.123);
  assert.match(lw.detail, /Process holding the lock: 1234/);
  assert.match(lw.query, /^UPDATE pedido/);

  assert.equal(a.events.lifecycle.length, 2);
  assert.ok(a.span.hours > 0.19 && a.span.hours < 0.21);
});

test('errorPatternCount casa padrão normalizado e mensagem original', () => {
  const a = Core.analyze(parseString(fx('legacy-meta.log')).entries);
  const count = Core.makeErrorPatternCount(a.errorGroups);
  assert.equal(count('relation'), 1);
  assert.equal(count('"clientes" does not exist'), 1, 'texto entre aspas some no padrão, mas existe na mensagem');
  assert.equal(count('ERROR'), 1);
  assert.equal(count('nada'), 0);
});

test('maskText remove IPs, e-mails, literais e valores de chave sem estragar horários', () => {
  const s = "2026-08-09 22:00:00 UTC host=10.1.2.3 fe80::1 2001:db8::5 user joão@exemplo.com WHERE a = 'segredo' Key (cpf)=(123) at 10:00:00";
  const m = Core.maskText(s);
  assert.ok(!m.includes('10.1.2.3'));
  assert.ok(!m.includes('fe80::1'));
  assert.ok(!m.includes('2001:db8::5'));
  assert.ok(!m.includes('exemplo.com'));
  assert.ok(!m.includes('segredo'));
  assert.ok(m.includes("'?'"));
  assert.ok(m.includes('Key (cpf)=(?)'));
  assert.ok(m.includes('22:00:00'));
  assert.ok(m.includes('10:00:00'));
});

test('normalizeQuery agrupa literais, parâmetros e listas IN', () => {
  assert.equal(Core.normalizeQuery("SELECT * FROM t WHERE a = 'x' AND b = $1 AND c IN (1, 2,3)"), 'SELECT * FROM t WHERE a = ? AND b = ? AND c IN (?, ...)');
});

test('factorySource reconstrói o módulo isoladamente (usado pelo Web Worker)', () => {
  const api = new Function('return (' + Core.factorySource + ')();')();
  const r = api.createLogParser();
  r.push('2026-08-09 22:00:00 UTC-1.1-ERROR:  x\n');
  assert.equal(r.end().entries.length, 1);
});

// ───────────────────────── Azure Flexible Server (azure-crash.log) ─────────────────────────
function crash() {
  const r = parseString(fx('azure-crash.log'));
  return { r, a: Core.analyze(r.entries) };
}

test('C1: fragmentos JSON embutidos viram campos e a mensagem fica limpa/desescapada', () => {
  const { r } = crash();
  const nn = r.entries.find((e) => e.message.startsWith('null value in column'));
  assert.equal(nn.message, 'null value in column "col_ref" of relation "tbl_item" violates not-null constraint');
  assert.equal(nn.detail, 'Failing row contains (1, ?, null).');
  assert.equal(nn.schemaName, 'public');
  assert.equal(nn.tableName, 'tbl_item');
  assert.equal(nn.columnName, 'col_ref');
  assert.equal(nn.statement, 'INSERT INTO "tbl_item" ("id", "col_ref")\n\tVALUES (1, NULL)');
  const dd = r.entries.find((e) => e.message.startsWith('function pg_stat_statements(boolean)'));
  assert.equal(dd.message, 'function pg_stat_statements(boolean) does not exist at character 52');
  assert.match(dd.hint, /^No function matches/);
  assert.match(dd.statement, /^\/\* service='datadog-agent' \*\//);
  const ctx = r.entries.find((e) => e.message.startsWith('permission denied for view'));
  assert.match(ctx.context, /^PL\/pgSQL function datadog\.explain_statement/);
  assert.ok(!r.entries.some((e) => e.message.indexOf('","') !== -1));
});

test('C1: linha truncada (sem aspa final) e escapes \\uXXXX / \\\\ / \\"', () => {
  const text = [
    '2026-11-25 17:00:05 UTC-aaaa.1-ERROR:  boom \\"x\\"","statement": "SELECT \\"a\\\\b\\" \\u00e9\\tz',
    '2026-11-25 17:00:06 UTC-aaaa.2-ERROR:  fim","hint": "dica"'
  ].join('\n') + '\n';
  const r = parseString(text);
  assert.equal(r.entries[0].message, 'boom "x"');
  assert.equal(r.entries[0].statement, 'SELECT "a\\b" é\tz');
  assert.equal(r.entries[1].message, 'fim');
  assert.equal(r.entries[1].hint, 'dica');
  // mesmo resultado em pedaços de 1 caractere
  assert.deepEqual(shape(parseInPieces(text, 1).entries), shape(r.entries));
});

test('C1: fixture azure-crash.log é idêntico em pedaços de 7 caracteres', () => {
  const t = fx('azure-crash.log');
  assert.deepEqual(shape(parseInPieces(t, 7).entries), shape(parseString(t).entries));
});

test('C2: enriquecimento por sessão (user/db/app/client) e connStats reais', () => {
  const { r, a } = crash();
  const err = r.entries.find((e) => e.message.startsWith('relation "tbl_missing"'));
  assert.equal(err.user, 'app_user');
  assert.equal(err.db, 'appdb');
  assert.equal(err.app, 'my web app');
  assert.equal(err.client, '10.0.0.50');
  const k = a.connStats['app_user|my web app|appdb'];
  assert.ok(k, 'connStats com usuário real');
  assert.equal(k.conn, 3);
  assert.equal(k.disconn, 2);
  assert.ok(!('[unknown]|[unknown]|[unknown]' in a.connStats && a.connStats['[unknown]|[unknown]|[unknown]'].conn > 20));
});

test('C2/C4: grupos de erro sem SQL embutido e com classificação de ruído', () => {
  const { a } = crash();
  const groups = Object.values(a.errorGroups);
  assert.ok(groups.length > 0);
  for (const g of groups) {
    assert.ok(g.pattern.length < 200, g.pattern);
    assert.ok(!/SELECT|INSERT|service=/.test(g.pattern), g.pattern);
  }
  const rel = groups.filter((g) => g.pattern.startsWith('relation "..." does not exist'));
  assert.equal(rel.length, 2);                                   // datadog x aplicação não se misturam
  assert.deepEqual(rel.map((g) => g.noise).sort(), ['', 'monitoring']);
  assert.ok(a.stats.noise.monitoring > 0 && a.stats.noise.platform > 0);
  assert.ok(a.stats.errorNoNoise < a.stats.error + a.stats.fatal);
  const withNoise = Core.makeErrorPatternCount(a.errorGroups, { includeNoise: true });
  const def = Core.makeErrorPatternCount(a.errorGroups);
  const only = Core.makeErrorPatternCount(a.errorGroups, { noiseOnly: true });
  assert.equal(def('does not exist') + only('does not exist'), withNoise('does not exist'));
  assert.equal(def('does not exist'), 1);
  assert.ok(only('pg_stat_statements') > 0 && def('pg_stat_statements') === 0);
});

test('C4: plataforma Azure (pg-availability, pg_qs, user azuresu) é ruído platform', () => {
  const { r } = crash();
  const pa = r.entries.find((e) => e.message.startsWith('[pg-availability]'));
  assert.equal(pa.noise, 'platform');
  assert.equal(r.entries.find((e) => e.message.startsWith('pg_qs:')).noise, 'platform');
  const dd = r.entries.find((e) => e.message.startsWith('permission denied for view'));
  assert.equal(dd.noise, 'monitoring');
  assert.equal(r.entries.find((e) => e.message.startsWith('null value')).noise, '');
});

test('C3: lifecycle com kind e episódio OOM completo (downtime, query, FATAL durante)', () => {
  const { a } = crash();
  const kinds = a.events.lifecycle.map((l) => l.kind);
  for (const k of ['crash', 'startup', 'recovery', 'ready']) assert.ok(kinds.includes(k), k);
  const msgs = a.events.lifecycle.map((l) => l.message).join('\n');
  assert.match(msgs, /was terminated by signal 9/);
  assert.match(msgs, /issuing SIGKILL/);
  assert.match(msgs, /could not do fast promotion/);
  assert.match(msgs, /not properly shut down/);
  assert.match(msgs, /automatic recovery in progress/);
  assert.equal(a.events.episodes.length, 1);
  const ep = a.events.episodes[0];
  assert.equal(ep.cause, 'oom');
  assert.equal(ep.signal, 9);
  assert.equal(ep.processType, 'client backend');
  assert.equal(ep.pid, '4242');
  assert.equal(ep.downtimeS, 28);
  assert.equal(ep.completed, true);
  assert.match(ep.query, /^SELECT "tbl_widget"\."id"/);
  assert.ok(ep.fatalDuring >= 5);
  assert.equal(ep.start, '2031-03-14 17:38:00');
  assert.equal(ep.end, '2031-03-14 17:38:28');
});

test('C3: episódio sem ready fica completed=false; shutdown e PANIC', () => {
  const t = [
    '2026-01-01 10:00:00 UTC-a.1-LOG:  received fast shutdown request',
    '2026-01-01 10:00:02 UTC-a.1-LOG:  database system is shut down',
    '2026-01-01 10:00:10 UTC-a.2-LOG:  database system is ready to accept connections',
    '2026-01-01 11:00:00 UTC-a.3-PANIC:  could not write to file',
    '2026-01-01 11:00:30 UTC-a.4-LOG:  server process (PID 42) was terminated by signal 11: Segmentation fault'
  ].join('\n') + '\n';
  const a = Core.analyze(parseString(t).entries);
  assert.equal(a.events.episodes.length, 2);
  assert.equal(a.events.episodes[0].cause, 'shutdown');
  assert.equal(a.events.episodes[0].downtimeS, 10);
  assert.equal(a.events.episodes[1].cause, 'panic');
  assert.equal(a.events.episodes[1].completed, false);
  assert.equal(a.events.episodes[1].signal, 11);
});

test('C5: sessões — contagem, duração média/máx, curtas e abertas sem disconnection', () => {
  const { a } = crash();
  const s = a.events.sessions;
  assert.ok(s.count >= 5 && s.withDuration === s.count);
  assert.ok(s.shortCount >= 2);
  assert.equal(s.openWithoutDisconnect, 2);
  const app = s.byKey.find((x) => x.user === 'app_user' && x.app === 'my web app' && x.db === 'appdb');
  assert.equal(app.count, 2);
  assert.equal(app.shortCount, 1);
  assert.ok(Math.abs(app.avgS - 14.65) < 0.01);
  assert.ok(Math.abs(app.maxS - 29.1) < 0.001);
});

test('C6: checkpoint end-of-recovery marcado como afterRecovery, o normal não', () => {
  const { a } = crash();
  const cps = a.events.checkpoints;
  assert.equal(cps.length, 2);
  assert.equal(cps[0].afterRecovery, false);
  assert.equal(cps[1].afterRecovery, true);
});

test('C7: timeline por minuto ordenada com contagens', () => {
  const { a } = crash();
  const t = a.timeline;
  assert.equal(t.bucketMs, 60000);
  assert.ok(t.buckets.length > 5);
  const keys = t.buckets.map((b) => b.t);
  assert.deepEqual(keys, keys.slice().sort());
  assert.match(keys[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const b = t.buckets.find((x) => x.t === '2031-03-14 17:38');
  assert.ok(b.fatal >= 5 && b.conn >= 5);
  assert.ok(t.buckets.some((x) => x.noise > 0));
  const sum = (f) => t.buckets.reduce((n, x) => n + x[f], 0);
  assert.equal(sum('error'), a.stats.error);
  assert.equal(sum('fatal'), a.stats.fatal);
  assert.equal(sum('conn'), a.stats.conn);
});

test('C8: logSettings reflete eventos presentes', () => {
  const { a } = crash();
  assert.deepEqual(a.logSettings, { slowQueries: false, checkpoints: true, autovacuum: false, lockWaits: false, tempFiles: false, connections: true, disconnections: true });
  const t = [
    '2026-01-01 10:00:00 UTC-a.1-LOG:  duration: 1500.1 ms  statement: SELECT 1',
    '2026-01-01 10:00:01 UTC-a.1-LOG:  temporary file: path "base/pgsql_tmp/x", size 1000'
  ].join('\n') + '\n';
  const b = Core.analyze(parseString(t).entries);
  assert.equal(b.logSettings.slowQueries, true);
  assert.equal(b.logSettings.tempFiles, true);
  assert.equal(b.logSettings.checkpoints, false);
});

test('C9: módulo estruturado separado (PgLogStructured) e core roteia para ele', () => {
  const S = require('../js/pglog-structured.js');
  assert.equal(typeof S.detectFormat, 'function');
  assert.equal(typeof S.createReader, 'function');
  assert.equal(S.detectFormat(fx('export.csv')), 'csv');
  assert.equal(S.detectFormat(fx('export.ndjson')), 'json');
  assert.equal(S.detectFormat(fx('azure-crash.log')), null);
  assert.equal(typeof S.factorySource, 'string');
  const units = [];
  const rd = S.createReader('csv', fx('export.csv'), (u) => units.push(u));
  rd.push(fx('export.csv'));
  rd.end();
  assert.ok(units.length > 0 && rd.counters.records >= units.length);
});

// ───────────────────────── Rodada de correções (K1–K14) ─────────────────────────
const lines = (...l) => l.join('\n') + '\n';

test('K1: linha de continuação após fragmento JSON vai para o último campo do fragmento', () => {
  const t = lines(
    '2026-01-01 10:00:00 UTC-a.1-ERROR:  boom","statement": "SELECT 1',
    'FROM t',
    'WHERE x',
    '2026-01-01 10:00:01 UTC-a.2-ERROR:  oops","hint": "dica","detail": "d1',
    'd2'
  );
  const r = parseString(t);
  assert.equal(r.entries[0].message, 'boom');
  assert.equal(r.entries[0].statement, 'SELECT 1\nFROM t\nWHERE x');
  assert.equal(r.entries[1].hint, 'dica');
  assert.equal(r.entries[1].detail, 'd1\nd2');
  assert.deepEqual(shape(parseInPieces(t, 1).entries), shape(r.entries));
  assert.deepEqual(shape(parseInPieces(t, 5).entries), shape(r.entries));
});

test('K1: continuação após chave de fragmento desconhecida não polui a mensagem', () => {
  const r = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  boom","foo_bar": "abc', 'def'));
  assert.equal(r.entries[0].message, 'boom');
  assert.equal(r.entries[0].extra.foo_bar, 'abc\ndef');
});

test('K2: sufixo truncado no meio da chave ou aspa final solta é removido da mensagem', () => {
  const cases = [
    ['relation \\"x\\" does not exist","sta', 'relation "x" does not exist'],
    ['relation \\"x\\" does not exist","', 'relation "x" does not exist'],
    ['relation \\"x\\" does not exist"', 'relation "x" does not exist'],
    ['function f() does not exist at character 52"', 'function f() does not exist at character 52'],
    ['boom","statement"', 'boom'],
    ['boom","statement":', 'boom'],
    ['boom",', 'boom']
  ];
  for (const [raw, want] of cases) {
    const r = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  ' + raw));
    assert.equal(r.entries[0].message, want, raw);
  }
  // valor de fragmento truncado no meio do marcador seguinte
  const r2 = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  boom","hint": "dica","sta'));
  assert.equal(r2.entries[0].hint, 'dica');
  assert.equal(r2.entries[0].statement, undefined);
  // mensagem normal que termina com aspas balanceadas não é alterada (texto não-Azure)
  const r3 = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  syntax error at or near "abc"'));
  assert.equal(r3.entries[0].message, 'syntax error at or near "abc"');
});

test('K3: episodes[i].processes lista todos os processos mortos antes do ready', () => {
  const t = lines(
    '2026-01-01 10:00:00 UTC-a.1-LOG:  client backend (PID 11) was terminated by signal 9: Killed","detail": "Failed process was running: SELECT 1"',
    '2026-01-01 10:00:00 UTC-a.1-LOG:  autovacuum worker (PID 12) was terminated by signal 9: Killed',
    '2026-01-01 10:00:01 UTC-a.1-LOG:  server process (PID 13) was terminated by signal 11: Segmentation fault","detail": "Failed process was running: SELECT 3"',
    '2026-01-01 10:00:05 UTC-a.1-LOG:  database system is ready to accept connections'
  );
  const a = Core.analyze(parseString(t).entries);
  assert.equal(a.events.episodes.length, 1);
  const ep = a.events.episodes[0];
  assert.equal(ep.processes.length, 3);
  assert.deepEqual(ep.processes.map((p) => [p.processType, p.pid, p.signal]), [['client backend', '11', 9], ['autovacuum worker', '12', 9], ['server process', '13', 11]]);
  assert.equal(ep.processes[0].query, 'SELECT 1');
  assert.equal(ep.processes[2].query, 'SELECT 3');
  assert.equal(ep.pid, '11');                       // campos antigos = 1º processo
  assert.equal(ep.query, 'SELECT 1');
  assert.equal(ep.cause, 'oom');
  assert.deepEqual(Core.analyze(parseString(fx('azure-crash.log')).entries).events.episodes[0].processes.length, 1);
});

function timed(fn) { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1e6; }

test('K4/K7: maskText é linear (100k caracteres hostis < 200ms por regex/entrada)', () => {
  const n = 100000;
  const bad = [
    'a@'.repeat(n / 2), 'a.'.repeat(n / 2), 'a@' + 'b.'.repeat(n / 2), '1.'.repeat(n / 2), ':'.repeat(n), 'a:'.repeat(n / 2), '-:'.repeat(n / 2),
    "'".repeat(n), "E'" + '\\'.repeat(n), '$'.repeat(n), '$a'.repeat(n / 2), '$x$'.repeat(n / 3), '('.repeat(n), ')=('.repeat(n / 3),
    'Failing row contains ('.repeat(n / 22), 'host='.repeat(n / 5), '.postgres.database.azure.com'.repeat(n / 28), 'x'.repeat(n) + '@' + 'y'.repeat(n)
  ];
  for (const s of bad) {
    const ms = timed(() => Core.maskText(s));
    assert.ok(ms < 200, 'maskText lento (' + ms.toFixed(0) + 'ms): ' + s.slice(0, 20));
  }
});

test('K4: e-mail mascarado com lookbehind', () => {
  assert.equal(Core.maskText('mail a.b+c@ex-ample.co.uk fim'), 'mail <EMAIL> fim');
});

test('K5: linha adversarial de 8KB e linha > 2000 chars preservam a mensagem completa', () => {
  const prefix = '2026-01-01 10:00:00 UTC-a.1-ERROR:  ';
  const bad = ['x'.repeat(8000), ':'.repeat(8000), '-'.repeat(8000)].map((s) => '2026-01-01 10:00:00 UTC-' + s + 'LOG: ' + s);
  for (const l of bad) {
    const ms = timed(() => parseString(l + '\n'));
    assert.ok(ms < 200, 'parse lento ' + ms.toFixed(0) + 'ms');
  }
  const big = 'm'.repeat(5000);
  const r = parseString(prefix + big + '","hint": "h' + 'z'.repeat(3000) + '"\n');
  assert.equal(r.entries[0].message, big);
  assert.equal(r.entries[0].hint, 'h' + 'z'.repeat(3000));
  // detectPrefix só olha linhas que começam com dígito
  const p = Core.detectPrefix(['lixo', 'x'.repeat(10000), prefix + 'a']);
  assert.equal(p.prefix, '%t-%c-');
  const ms2 = timed(() => Core.detectPrefix(Array(300).fill('9' + 'a'.repeat(8000))));
  assert.ok(ms2 < 200);
});

test('K6: classifyNoise — datadog só por igualdade exata; FATAL de autenticação/SSL/PANIC nunca é ruído', () => {
  const e = (o) => Object.assign({ ts: '2026-01-01 10:00:00', level: 'ERROR', message: 'x', session: 's.1' }, o);
  const noise = (o) => { const x = e(o); return Core.analyze([x]) && x.noise; };
  assert.equal(noise({ app: 'datadog-agent' }), 'monitoring');
  assert.equal(noise({ app: 'DataDog' }), 'monitoring');
  assert.equal(noise({ app: 'my-datadog-exporter' }), '');
  assert.equal(noise({ app: 'datadog-migrations' }), '');
  assert.equal(noise({ user: 'datadog' }), 'monitoring');
  for (const msg of ['password authentication failed for user "datadog"', 'no pg_hba.conf entry for host "1.2.3.4", user "azuresu", database "x"', 'role "x" does not exist', 'SSL connection is required', 'connection requires a valid client certificate (SSL)']) {
    assert.equal(noise({ level: 'FATAL', user: 'azuresu', app: 'datadog-agent', message: msg }), '', msg);
  }
  assert.equal(noise({ level: 'PANIC', user: 'azuresu' }), '');
  assert.equal(noise({ level: 'ERROR', user: 'azuresu' }), 'platform');
});

test('K7: maskText com E-strings, dollar-quoting, literal aberto, Failing row, Key e hosts Azure', () => {
  const m = Core.maskText;
  assert.equal(m("x = E'it\\'s secret' AND y"), "x = E'?' AND y");
  assert.equal(m("x = E'a\\\\' AND z = 'q'"), "x = E'?' AND z = '?'");
  assert.equal(m('SELECT $$segredo$$, $f$ou\'tro$f$ FROM t'), "SELECT '?', '?' FROM t");
  assert.equal(m("WHERE a = 'nao fecha e vaza"), "WHERE a = '?'");
  assert.equal(m("a = 'x''y' b"), "a = '?' b");
  assert.equal(m('Failing row contains (1, abc, null, (x)).'), 'Failing row contains (?).');
  assert.equal(m('Failing row contains (1, abc'), 'Failing row contains (?)');
  assert.equal(m('Key (a, b)=(1, (2)) already exists.'), 'Key (a, b)=(?) already exists.');
  assert.ok(!m('conn to srv-prod01.postgres.database.azure.com failed').includes('srv-prod01'));
  assert.ok(m('conn to srv-prod01.postgres.database.azure.com failed').includes('<HOST>'));
  assert.equal(m('could not connect host=meuservidor port=5432'), 'could not connect host=? port=5432');
  assert.equal(m('host=10.1.2.3'), 'host=<IP>');
  assert.equal(m('$1 e $2 ficam'), '$1 e $2 ficam');
});

test('K8: chave de fragmento __proto__/constructor não quebra nem polui', () => {
  const r = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  boom","constructor": "x","hint": "h"'));
  const e = r.entries[0];
  assert.equal(e.message, 'boom');
  assert.equal(e.hint, 'h');
  assert.equal(e.extra.constructor, 'x');
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(e), Object.prototype);
});

test('K9: muitos episódios e FATALs — closeEpisode/checkpoints não são quadráticos', () => {
  const l = [];
  const N = 900;
  for (let i = 0; i < N; i++) {
    const hh = String(Math.floor(i / 60) % 24).padStart(2, '0'), mm = String(i % 60).padStart(2, '0');
    const day = '2026-02-' + String(1 + Math.floor(i / 1440)).padStart(2, '0');
    l.push(day + ' ' + hh + ':' + mm + ':00 UTC-a.1-LOG:  server process (PID ' + i + ') was terminated by signal 9: Killed');
    l.push(day + ' ' + hh + ':' + mm + ':01 UTC-b.' + i + '-FATAL:  the database system is in recovery mode');
    l.push(day + ' ' + hh + ':' + mm + ':02 UTC-a.1-LOG:  checkpoint complete: wrote 1 buffers (0.1%); write=1.0 s, sync=0.0 s, total=1.0 s');
    l.push(day + ' ' + hh + ':' + mm + ':03 UTC-a.1-LOG:  database system is ready to accept connections');
  }
  const ents = parseString(l.join('\n') + '\n').entries;
  let a;
  const ms = timed(() => { a = Core.analyze(ents); });
  assert.ok(ms < 1500, 'analyze lento: ' + ms);
  assert.ok(a.events.episodes.length === N);
  assert.ok(a.events.episodes.every((ep) => ep.fatalDuring === 1 && ep.downtimeS === 3));
  assert.ok(a.events.checkpoints.every((c) => c.afterRecovery));
});

test('K10: campos opcionais só existem quando há valor', () => {
  const r = parseString(lines('2026-01-01 10:00:00 UTC-a.1-LOG:  hello', '2026-01-01 10:00:01 UTC-a.1-ERROR:  boom","hint": "h"'));
  const [a, b] = r.entries;
  for (const k of ['detail', 'hint', 'context', 'statement', 'query', 'location', 'schemaName', 'tableName', 'columnName']) assert.ok(!(k in a), k);
  assert.equal(b.hint, 'h');
  assert.ok(!('statement' in b));
  assert.equal(a.noise, '');
});

test('K11: unescapeJson / splitFragments — escapes variados, \\u inválido e barra final', () => {
  const r = parseString(lines('2026-01-01 10:00:00 UTC-a.1-ERROR:  a\\tb\\n\\\\c \\u00e9 \\uZZZZ x\\"","hint": "q\\u0041\\\\"'));
  assert.equal(r.entries[0].message, 'a\tb\n\\c é uZZZZ x"');
  assert.equal(r.entries[0].hint, 'qA\\');
});

test('K12: errorGroups limitado a 5000; excedente vai para "(outros padrões)" por nível', () => {
  const l = [];
  for (let i = 0; i < 5600; i++) l.push('2026-01-01 10:00:00 UTC-a.1-ERROR:  falha tipo' + 'abcdefghij'[i % 10] + ' ' + String.fromCharCode(97 + (i % 26)) + String(i).padStart(5, 'x') + 'zz unico' + 'q'.repeat(i % 7) + ' ' + i + 'k');
  for (let i = 0; i < 20; i++) l.push('2026-01-01 10:00:00 UTC-a.1-WARNING:  aviso ' + 'w'.repeat(i + 1));
  const ents = parseString(l.join('\n') + '\n').entries;
  const a = Core.analyze(ents);
  const groups = Object.values(a.errorGroups);
  assert.ok(groups.length <= 5000 + 6, 'grupos: ' + groups.length);
  const other = groups.filter((g) => g.pattern === '(outros padrões)');
  assert.ok(other.length >= 1 && other.length <= 4);
  const total = groups.reduce((n, g) => n + g.count, 0);
  assert.equal(total, 5620);
  assert.ok(other.some((g) => g.level === 'ERROR' && g.count > 0));
});

test('K13: stats.connApp/disconnApp, sessions.*App e analyze(excludeNoise)', () => {
  const { r, a } = crash();
  assert.ok(a.stats.conn > a.stats.connApp, 'conexões de ruído (azuresu/datadog) fora de connApp');
  assert.ok(a.stats.disconn >= a.stats.disconnApp);
  assert.equal(a.stats.disconnApp, 3);                     // só app_user; azuresu fora
  const s = a.events.sessions;
  assert.ok(s.withDurationApp < s.withDuration);
  assert.equal(s.withDurationApp, 3);
  assert.equal(s.shortCountApp, 1);
  assert.ok(s.shortCount > s.shortCountApp);

  const c = Core.analyze(r.entries, { excludeNoise: true });
  const nNoise = r.entries.filter((e) => e.noise).length;
  assert.equal(c.stats.total, a.stats.total - nNoise);
  assert.equal(c.stats.errorNoNoise, a.stats.errorNoNoise);
  assert.equal(c.stats.connApp, a.stats.connApp);
  assert.equal(c.stats.noise.monitoring, a.stats.noise.monitoring);
  assert.ok(Object.values(c.errorGroups).every((g) => !g.noise));
  assert.deepEqual(c.events.episodes, a.events.episodes);
  assert.deepEqual(c.events.lifecycle.map((x) => x.message), a.events.lifecycle.map((x) => x.message));
  assert.deepEqual(c.events.checkpoints, a.events.checkpoints);
  assert.deepEqual(c.logSettings, a.logSettings);
  assert.equal(c.span.first, a.span.first);
  // não copia nem altera o array de entrada
  assert.equal(r.entries.length, Core.analyze(r.entries).stats.total);
});

test('K13: logSettings idêntico com excludeNoise mesmo quando só o ruído gera o evento', () => {
  const t = lines('2026-01-01 10:00:00 UTC-a.1-LOG:  duration: 900.5 ms","statement": "/* service=\'datadog-agent\' */ SELECT 1"');
  const ents = parseString(t).entries;
  const a = Core.analyze(ents), c = Core.analyze(ents, { excludeNoise: true });
  assert.equal(a.logSettings.slowQueries, true);
  assert.deepEqual(c.logSettings, a.logSettings);
  assert.equal(c.stats.slow, 0);
});

test('K14: fixture azure-crash.log não contém identificadores reais (sessões, LSNs, datas)', () => {
  const t = fx('azure-crash.log');
  assert.ok(!/UTC-6[ab][0-9a-f]{6}\./.test(t));
  assert.ok(!/\b593\//.test(t));
  assert.ok(!t.includes('2026-11-25'));
  assert.ok(!t.includes('1893133'));
});

test('analyze: span.tz e primeira/última ocorrência por grupo de erro', () => {
  const p = Core.createLogParser();
  p.push([
    '2026-08-09 22:00:00 UTC-66b6a1f0.1a21-LOG:  checkpoint starting: time',
    '2026-08-09 22:05:00 UTC-66b6a1f0.1a22-ERROR:  relation "foo" does not exist at character 15',
    '2026-08-09 22:01:00 UTC-66b6a1f0.1a23-ERROR:  relation "foo" does not exist at character 15',
    '2026-08-09 22:09:30 UTC-66b6a1f0.1a24-ERROR:  relation "foo" does not exist at character 15',
    ''
  ].join('\n'));
  const a = Core.analyze(p.end().entries);
  assert.equal(a.span.tz, 'UTC');
  const g = Object.values(a.errorGroups).find((x) => x.level === 'ERROR');
  assert.equal(g.count, 3);
  assert.equal(g.firstTs, '2026-08-09 22:01:00');
  assert.equal(g.lastTs, '2026-08-09 22:09:30');
});
