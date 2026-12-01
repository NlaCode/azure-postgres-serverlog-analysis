'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../js/pglog-core.js');
const Rec = require('../recommendations.js');

function analyzeFixture(name) {
  const p = Core.createLogParser();
  p.push(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
  return Core.analyze(p.end().entries);
}

function firedIds(analysis, thresholds) {
  return Rec.evaluateRecommendations(analysis, Core.makeErrorPatternCount(analysis.errorGroups), thresholds).map((r) => r.id);
}

test('todas as regras têm o formato esperado', () => {
  const ids = new Set();
  for (const r of Rec.recommendationRules) {
    assert.equal(typeof r.condition, 'function', r.id);
    assert.ok(['CRITICAL', 'WARNING', 'INFO'].includes(r.severity), r.id);
    assert.ok(Array.isArray(r.patterns), r.id);
    assert.ok(r.references.length > 0, r.id);
    assert.ok(!ids.has(r.id), 'id duplicado: ' + r.id);
    ids.add(r.id);
    const urls = new Set();
    for (const ref of r.references) {
      assert.ok(ref && ref.title && /^https:\/\//.test(ref.url), 'referência inválida em ' + r.id);
      assert.ok([undefined, 'doc', 'mcp', 'forum'].includes(ref.kind), 'kind inválido em ' + r.id);
      assert.ok(!urls.has(ref.url), 'referência duplicada em ' + r.id + ': ' + ref.url);
      urls.add(ref.url);
    }
  }
});

test('recursos gerais: documentação, MCP e fóruns', () => {
  for (const kind of ['doc', 'mcp', 'forum']) {
    const list = Rec.RECOMMENDATION_RESOURCES[kind];
    assert.ok(list.length > 0, kind);
    for (const ref of list) assert.equal(ref.kind, kind, ref.url);
  }
});

test('regras de performance disparam com o log de exemplo', () => {
  const ids = firedIds(analyzeFixture('azure-default.log'));
  for (const id of ['slow_queries', 'checkpoints_too_frequent', 'autovacuum_issues', 'lock_waits', 'restart_or_failover', 'unique_constraint_violation', 'password_auth_failed']) {
    assert.ok(ids.includes(id), 'esperava ' + id + ' em ' + ids.join(','));
  }
  assert.ok(!ids.includes('temp_files'), '1 arquivo de 100 MB fica abaixo dos thresholds padrão');
});

test('thresholds ajustáveis mudam o resultado', () => {
  const a = analyzeFixture('azure-default.log');
  assert.ok(firedIds(a, { tempFileMinCount: 1 }).includes('temp_files'));
  assert.ok(!firedIds(a, { slowQueryMs: 5000 }).includes('slow_queries'));
  assert.ok(!firedIds(a).includes('password_bruteforce'), '1 falha em ~12 min = 5/h, abaixo de 30/h');
  const lowAuth = firedIds(a, { authFailPerHour: 1 });
  assert.ok(lowAuth.includes('password_bruteforce'));
  assert.ok(!lowAuth.includes('password_auth_failed'));
});

test('monitoramento (datadog) x permissão genérica são separados', () => {
  const ids = firedIds(analyzeFixture('txid.log'));
  assert.ok(ids.includes('monitoring_permissions'));
  assert.ok(!ids.includes('generic_permission_denied'));
  assert.ok(ids.includes('statement_timeout'));
});

test('relação inexistente e max_connections a partir do log', () => {
  const ids = firedIds(analyzeFixture('legacy-meta.log'));
  assert.ok(ids.includes('relation_not_exist'));
  const ids2 = firedIds(analyzeFixture('export.ndjson'));
  assert.ok(ids2.includes('max_connections_reached'));
});

test('regra que lança exceção não derruba a avaliação', () => {
  const a = analyzeFixture('legacy-meta.log');
  Rec.recommendationRules.push({ id: 'boom', title: 'x', severity: 'INFO', patterns: [], references: [], description: '', condition: () => { throw new Error('x'); } });
  const orig = console.error; console.error = () => {};
  try {
    assert.ok(Array.isArray(firedIds(a)));
  } finally {
    console.error = orig;
    Rec.recommendationRules.pop();
  }
});

// ───────── analysis sintético no formato do contrato ─────────
function grp(msg, count, extra) {
  const g = { pattern: msg, patternLower: msg.toLowerCase(), firstMessageLower: msg.toLowerCase(), level: 'ERROR', count: count, users: {}, noise: '' };
  return Object.assign(g, extra || {});
}
function synth(over) {
  over = over || {};
  const groups = {};
  (over.groups || []).forEach((g, i) => { groups['g' + i] = g; });
  const a = {
    stats: Object.assign({ total: 100, error: 0, fatal: 0, warning: 0, conn: 0, disconn: 0, chk: 0, slow: 0, autovac: 0, tempFiles: 0, tempBytes: 0, lockWaits: 0 }, over.stats),
    errorGroups: groups,
    events: Object.assign({ slowQueries: [], checkpoints: [], checkpointWarnings: 0, autovacuum: [], tempFiles: [], lockWaits: [], lifecycle: [] }, over.events),
    span: { hours: over.hours || 1 }
  };
  if (over.logSettings) a.logSettings = over.logSettings;
  return a;
}
function run(a, th) {
  // contador próprio: ignora grupos de ruído (mesmo contrato do core: includeNoise=false)
  const count = (text) => {
    const t = text.toLowerCase(); let c = 0;
    for (const k in a.errorGroups) { const g = a.errorGroups[k]; if (!g.noise && (g.patternLower.includes(t) || g.firstMessageLower.includes(t))) c += g.count; }
    return c;
  };
  return Rec.evaluateRecommendations(a, count, th);
}
const byId = (list, id) => list.find((r) => r.id === id);
const OOM_EP = { start: '2026-11-25 17:10:00', end: '2026-11-25 17:11:30', downtimeS: 90, cause: 'oom', signal: 9, processType: 'client backend', pid: 123, query: 'SELECT * FROM big JOIN big2 ON 1=1', fatalDuring: 4, completed: true };

test('oom_killer dispara por episódio oom e mostra a query culpada', () => {
  const r = run(synth({ events: { episodes: [OOM_EP] } }));
  const oom = byId(r, 'oom_killer');
  assert.ok(oom);
  assert.equal(oom.severity, 'CRITICAL');
  assert.ok(oom.evidence.join('\n').includes('SELECT * FROM big JOIN big2'));
  assert.ok(oom.evidence.join('\n').includes('1min 30s'));
  assert.ok(byId(r, 'crash_restart'), 'crash_restart também usa episodes');
  assert.ok(byId(r, 'crash_restart').evidence[0].includes('1 episódio'));
});

test('oom_killer dispara só com lifecycle signal 9; signal 11 não é OOM', () => {
  const l9 = [{ ts: 't', level: 'LOG', kind: 'crash', message: 'client backend (PID 5) was terminated by signal 9: Killed' }];
  assert.ok(byId(run(synth({ events: { lifecycle: l9 } })), 'oom_killer'));
  const l11 = [{ ts: 't', level: 'LOG', kind: 'crash', message: 'server process (PID 5) was terminated by signal 11: Segmentation fault' }];
  const r = run(synth({ events: { lifecycle: l11 } }));
  assert.ok(!byId(r, 'oom_killer'));
  assert.ok(byId(r, 'crash_restart'));
});

test('episódio de shutdown aciona restart_or_failover e não crash_restart; fast promotion também', () => {
  const r = run(synth({ events: { episodes: [{ start: 'a', end: 'b', downtimeS: 20, cause: 'shutdown', completed: true }] } }));
  assert.ok(byId(r, 'restart_or_failover'));
  assert.ok(!byId(r, 'crash_restart'));
  const lc = [{ ts: 't', level: 'LOG', kind: 'recovery', message: 'could not do fast promotion, requesting for an end-of-recovery checkpoint' }];
  assert.ok(byId(run(synth({ events: { lifecycle: lc } })), 'restart_or_failover'));
});

test('FATAL de recovery não gera regra própria', () => {
  const r = run(synth({ groups: [grp('the database system is in recovery mode', 40, { level: 'FATAL' })], stats: { fatal: 40 } }));
  assert.ok(!r.some((x) => /recovery/i.test(x.id)));
});

test('ruído de monitoramento não dispara relation_not_exist; pgss e permissões viram regras de monitoramento', () => {
  const a = synth({ hours: 1, groups: [
    grp('relation "pg_stat_statements" does not exist', 600, { noise: 'monitoring' }),
    grp('permission denied for table pg_shadow', 300, { noise: 'monitoring' }),
    grp('permission denied for schema pgbouncer', 100, { noise: 'monitoring' })
  ] });
  const r = run(a);
  assert.ok(!byId(r, 'relation_not_exist'));
  assert.ok(!byId(r, 'generic_permission_denied'));
  assert.ok(byId(r, 'monitoring_pg_stat_statements_missing'));
  assert.ok(byId(r, 'monitoring_permissions'));
  assert.ok(byId(r, 'monitoring_pg_stat_statements_missing').description.includes('azure.extensions'));
  assert.ok(byId(r, 'monitoring_pg_stat_statements_missing').description.includes('CREATE EXTENSION'));
  assert.ok(byId(r, 'monitoring_permissions').description.includes('pg_monitor'));
});

test('permissão real de aplicação continua em generic_permission_denied', () => {
  const r = run(synth({ groups: [grp('permission denied for table orders', 3)] }));
  assert.ok(byId(r, 'generic_permission_denied'));
  assert.ok(!byId(r, 'monitoring_permissions'));
});

test('severidade por volume: relation_not_exist e not_null', () => {
  const low = run(synth({ hours: 1, groups: [grp('relation "x" does not exist', 2), grp('null value in column "c" violates not-null constraint', 3)] }));
  assert.equal(byId(low, 'relation_not_exist').severity, 'WARNING');
  assert.equal(byId(low, 'not_null_violation').severity, 'WARNING');
  const high = run(synth({ hours: 1, groups: [grp('relation "x" does not exist', 50), grp('null value in column "c" violates not-null constraint', 50)] }));
  assert.equal(byId(high, 'relation_not_exist').severity, 'CRITICAL');
  assert.equal(byId(high, 'not_null_violation').severity, 'CRITICAL');
  const tuned = run(synth({ hours: 1, groups: [grp('relation "x" does not exist', 2)] }), { appErrorCriticalPerHour: 1 });
  assert.equal(byId(tuned, 'relation_not_exist').severity, 'CRITICAL');
  assert.equal(byId(Rec.recommendationRules, 'relation_not_exist').severity, 'CRITICAL', 'regra original não é mutada');
});

test('nenhuma regra dispara só pela ausência de eventos no log', () => {
  const none = { slowQueries: false, checkpoints: false, autovacuum: false, lockWaits: false, tempFiles: false, connections: false, disconnections: false };
  assert.deepEqual(run(synth({ logSettings: none })).map((r) => r.id), []);
});

test('checkpoints: duração (write) não alarma; distance>estimate e warnings sim; pós-recovery ignorado', () => {
  const mk = (n, o) => Array.from({ length: n }, () => Object.assign({ reason: 'time', writeS: 539, distanceKB: 100, estimateKB: 200, afterRecovery: false }, o));
  assert.ok(!byId(run(synth({ events: { checkpoints: mk(6) } })), 'checkpoints_too_frequent'));
  assert.ok(byId(run(synth({ events: { checkpoints: mk(6, { distanceKB: 900 }) } })), 'checkpoints_too_frequent'));
  assert.ok(!byId(run(synth({ events: { checkpoints: mk(6, { distanceKB: 900, afterRecovery: true }) } })), 'checkpoints_too_frequent'));
  assert.ok(byId(run(synth({ events: { checkpointWarnings: 2 } })), 'checkpoints_too_frequent'));
});

test('sessões curtas alimentam high_connection_churn', () => {
  const sessions = { count: 500, withDuration: 500, shortCount: 450, byKey: [], openWithoutDisconnect: 0 };
  const r = byId(run(synth({ events: { sessions: sessions } })), 'high_connection_churn');
  assert.ok(r && r.evidence[0].includes('450'));
  assert.ok(!byId(run(synth({ events: { sessions: Object.assign({}, sessions, { shortCount: 5 }) } })), 'high_connection_churn'));
  assert.ok(!byId(run(synth({ events: { sessions: sessions } }), { shortSessionsPerHour: 1000 }), 'high_connection_churn'));
});

test('analysis sem campos novos não lança nem dispara regras novas', () => {
  const ids = run(synth()).map((r) => r.id);
  for (const id of ['oom_killer', 'crash_restart', 'monitoring_permissions', 'monitoring_pg_stat_statements_missing']) assert.ok(!ids.includes(id), id);
});

test('integração: azure-crash.log (se o core já expuser os campos)', (t) => {
  if (!fs.existsSync(path.join(__dirname, 'fixtures', 'azure-crash.log'))) return t.skip('fixture ausente');
  const a = analyzeFixture('azure-crash.log');
  if (!a.events.episodes) return t.skip('core sem events.episodes');
  const r = Rec.evaluateRecommendations(a, Core.makeErrorPatternCount(a.errorGroups));
  const ids = r.map((x) => x.id);
  assert.ok(ids.includes('oom_killer'));
  assert.ok(ids.includes('crash_restart'));
  assert.ok(!ids.includes('relation_not_exist') || byId(r, 'relation_not_exist').severity !== 'CRITICAL');
  assert.ok(ids.includes('monitoring_pg_stat_statements_missing') || ids.includes('monitoring_permissions'));
  assert.ok(!ids.includes('datadog_permission'));
});

test('Q1: churn só de plataforma (azuresu) não dispara; de aplicação dispara', () => {
  const plat = { count: 500, withDuration: 500, shortCount: 450, withDurationApp: 10, shortCountApp: 2, byKey: [], openWithoutDisconnect: 0 };
  const r = run(synth({ stats: { conn: 5000, disconn: 5000, connApp: 3, disconnApp: 3 }, events: { sessions: plat } }));
  assert.ok(!byId(r, 'high_connection_churn'));
  const app = Object.assign({}, plat, { shortCountApp: 450, withDurationApp: 500 });
  const r2 = byId(run(synth({ events: { sessions: app } })), 'high_connection_churn');
  assert.ok(r2 && r2.evidence[0].includes('450'));
});

test('Q2: oom_killer lista todos os processos do episódio e vai para performance', () => {
  const ep = Object.assign({}, OOM_EP, { processes: [
    { processType: 'client backend', pid: 1, signal: 9, query: 'SELECT aaa' },
    { processType: 'autovacuum worker', pid: 2, signal: 9, query: 'x'.repeat(500) }
  ] });
  const oom = byId(run(synth({ events: { episodes: [ep] } })), 'oom_killer');
  const ev = oom.evidence.join(' | ');
  assert.equal(oom.goto, 'performance');
  assert.ok(ev.includes('SELECT aaa') && ev.includes('PID 2') && ev.includes('autovacuum worker'));
  assert.ok(!ev.includes('x'.repeat(400)));
});

test('Q4: azure-crash.log gera oom_killer CRITICAL sem relation_not_exist CRITICAL nem high_connection_churn', (t) => {
  const a = analyzeFixture('azure-crash.log');
  if (!a.events.episodes) return t.skip('core sem events.episodes');
  const r = Rec.evaluateRecommendations(a, Core.makeErrorPatternCount(a.errorGroups));
  const ids = r.map((x) => x.id);
  assert.equal(byId(r, 'oom_killer') && byId(r, 'oom_killer').severity, 'CRITICAL');
  // fixture tem 1 erro real de app (tbl_missing): só WARNING; relações do agente (pgss) são ruído
  assert.ok(!ids.includes('relation_not_exist') || byId(r, 'relation_not_exist').severity === 'WARNING');
  if (a.stats.connApp === undefined) return t.skip('core sem stats.connApp: churn não verificado');
  assert.ok(!ids.includes('high_connection_churn'));
});
