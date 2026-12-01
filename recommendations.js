/*
 * recommendations.js — regras do "DBA Virtual".
 *
 * Cada regra recebe `ctx` e devolve true quando deve aparecer:
 *   ctx.stats              contadores (total, error, fatal, warning, conn, disconn, chk, slow, autovac, tempFiles, tempBytes, lockWaits...)
 *   ctx.errorGroups        grupos de erro { pattern, level, db, count, users, samples... }
 *   ctx.errorPatternCount  (texto) → ocorrências (case-insensitive, padrão normalizado + mensagem original)
 *   ctx.has(texto)         errorPatternCount(texto) >= t.minOccurrences
 *   ctx.events             slowQueries, slowGroupList, checkpoints, checkpointWarnings, autovacuum, tempFiles, lockWaits, lifecycle
 *   ctx.span.hours         janela coberta pelo log (horas)
 *   ctx.episodes           events.episodes (crashes/reinícios com downtime, causa, query) — [] se ausente
 *   ctx.sessions           events.sessions ({count, shortCount, shortCountApp, withDurationApp, byKey...}) — null se ausente
 *   (conn/disconn de aplicação: stats.connApp/disconnApp, sem ruído; regras monitoring_* olham o ruído)
 *   ctx.logSettings        analysis.logSettings (quais tipos de evento existem no log) — null se ausente
 *   ctx.groups(texts, o)   soma de ocorrências de grupos de erro; o.noise = 'exclude' (padrão) | 'only' | 'any'
 *   ctx.perHour(n)         n / span.hours
 *   ctx.t                  thresholds efetivos (RECOMMENDATION_THRESHOLDS + ajustes do usuário na aba Recomendações)
 *
 * Campos: id, title, severity (CRITICAL | WARNING | INFO; é o MÁXIMO — `severityFn(ctx)` pode rebaixar), condition(ctx),
 *         evidence(ctx) → string[] opcional (evidências dinâmicas; copiadas para o resultado em `evidence`), patterns (para "Ver no Top Erros"),
 *         goto ('performance' abre a aba Performance), description, references[] ({ title, url, kind? }; kind 'doc' | 'mcp' | 'forum';
 *         reutilizáveis em REC_REFS).
 */

var RECOMMENDATION_THRESHOLDS = {
  minOccurrences:     { value: 1,      label: 'Ocorrências mínimas de um padrão de erro para disparar a regra' },
  connChurnPerHour:   { value: 100,    label: 'Conexões novas por hora para considerar churn' },
  authFailPerHour:    { value: 30,     label: 'Falhas de senha por hora para suspeitar de brute-force (CRITICAL)' },
  slowQueryMs:        { value: 1000,   label: 'Duração (ms) a partir da qual uma query é considerada lenta' },
  slowQueryMinCount:  { value: 1,      label: 'Quantidade mínima de queries lentas' },
  checkpointWalPct:   { value: 20,     label: '% de checkpoints disparados por volume de WAL' },
  tempFileMinCount:   { value: 10,     label: 'Quantidade de arquivos temporários' },
  tempFileTotalMB:    { value: 1024,   label: 'Volume total de arquivos temporários (MB)' },
  lockWaitMinCount:   { value: 1,      label: 'Esperas de lock (log_lock_waits) registradas' },
  autovacuumElapsedS: { value: 600,    label: 'Duração de autovacuum (s) considerada longa' },
  deadNotRemovable:   { value: 100000, label: 'Tuplas mortas não removíveis em um autovacuum (xmin preso)' },
  shortSessionsPerHour: { value: 100,  label: 'Sessões curtas (< 1 s) por hora para considerar churn' },
  appErrorCriticalPerHour: { value: 10, label: 'Erros de aplicação/schema (relação inexistente, not-null, valor longo) por hora a partir dos quais a regra vira CRITICAL' },
  checkpointDistancePct: { value: 50,  label: '% de checkpoints com distance maior que estimate (carga acima do previsto)' }
};

function defaultThresholdValues() {
  var out = {};
  for (var k in RECOMMENDATION_THRESHOLDS) out[k] = RECOMMENDATION_THRESHOLDS[k].value;
  return out;
}

function groupMatches(g, texts) {
  var pl = g.patternLower || '', fl = g.firstMessageLower || '';
  for (var i = 0; i < texts.length; i++) {
    var t = texts[i].toLowerCase();
    if (pl.indexOf(t) !== -1 || fl.indexOf(t) !== -1) return true;
  }
  return false;
}

// Grupo de ruído de monitoramento (classificado pelo core, ou heurística Datadog para análises antigas).
function isMonitoringGroup(g) {
  if (g.noise) return g.noise === 'monitoring';
  return (g.firstMessageLower || '').indexOf('datadog') !== -1 || !!(g.users && g.users.datadog);
}

function isNoiseGroup(g) { return !!g.noise || isMonitoringGroup(g); }

// Soma ocorrências de grupos que contêm QUALQUER um dos textos. o.noise: 'exclude' (padrão) | 'only' | 'any'.
function sumGroups(errorGroups, texts, o) {
  var mode = (o && o.noise) || 'exclude', c = 0;
  if (typeof texts === 'string') texts = [texts];
  for (var k in errorGroups) {
    var g = errorGroups[k];
    if (!groupMatches(g, texts)) continue;
    var n = isNoiseGroup(g);
    if (mode === 'exclude' && n) continue;
    if (mode === 'only' && !n) continue;
    c += g.count || 0;
  }
  return c;
}

function fmtDuration(s) {
  s = Math.round(s || 0);
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'min ' + (s % 60) + 's';
}

function trunc(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; }

// Severidade por volume: CRITICAL a partir do threshold (por hora), senão WARNING.
function volumeSeverity(texts) {
  return function (ctx) {
    return ctx.perHour(ctx.groups(texts)) >= ctx.t.appErrorCriticalPerHour ? 'CRITICAL' : 'WARNING';
  };
}

function relationMissingCount(ctx) {
  var c = 0;
  for (var k in ctx.errorGroups) {
    var g = ctx.errorGroups[k];
    if (isNoiseGroup(g)) continue;
    var p = g.patternLower || '';
    if (p.indexOf('relation') !== -1 && p.indexOf('does not exist') !== -1) c += g.count || 0;
  }
  return c;
}

function pgssMissingCount(ctx) {
  var c = 0;
  for (var k in ctx.errorGroups) {
    var g = ctx.errorGroups[k];
    if (!groupMatches(g, ['pg_stat_statements'])) continue;
    if (!groupMatches(g, ['does not exist', 'shared_preload_libraries', 'must be loaded'])) continue;
    c += g.count || 0;
  }
  return c;
}

// Erros de permissão/schema ausente vindos da coleta de monitoramento (ruído), ou envolvendo objetos de sistema típicos do agente.
function monitoringPermCount(ctx) {
  var c = 0;
  for (var k in ctx.errorGroups) {
    var g = ctx.errorGroups[k];
    var perm = groupMatches(g, ['permission denied']);
    var sys = groupMatches(g, ['pg_shadow', 'pg_file_settings', 'pg_ls_waldir', 'pg_ls_dir', 'pg_read_file']);
    var schema = groupMatches(g, ['schema "pgbouncer"', 'schema "datadog"', 'pgbouncer']) && groupMatches(g, ['does not exist', 'permission denied']);
    if ((perm && (isMonitoringGroup(g) || sys)) || schema) c += g.count || 0;
  }
  return c;
}

// Contagens de conexão de aplicação (sem ruído) quando o core as expõe; senão, totais antigos.
function connCounts(ctx) {
  var st = ctx.stats || {};
  return {
    conn: typeof st.connApp === 'number' ? st.connApp : (st.conn || 0),
    disconn: typeof st.disconnApp === 'number' ? st.disconnApp : (st.disconn || 0)
  };
}

function shortCount(s) {
  return typeof s.shortCountApp === 'number' ? s.shortCountApp : (s.shortCount || 0);
}

function oomEpisodes(ctx) {
  return ctx.episodes.filter(function (e) { return e.cause === 'oom' || e.signal === 9 || e.signal === '9'; });
}

// Referências reutilizadas pelas regras e pelo painel "Onde buscar ajuda".
// kind: 'doc' (padrão quando ausente) | 'mcp' | 'forum'. URLs conferidas (HTTP 200); Stack Overflow e DBA Stack Exchange
// respondem 403 a checagem automática — as tags foram conferidas pela API do Stack Exchange.
var REC_AZ = 'https://learn.microsoft.com/en-us/azure/postgresql/';
var REC_REFS = {
  // Documentação Azure Database for PostgreSQL Flexible Server
  tsGuides:          { kind: 'doc', title: 'Azure — Guias de troubleshooting (workbooks)', url: REC_AZ + 'troubleshoot/concepts-troubleshooting-guides' },
  highIo:            { kind: 'doc', title: 'Azure — Troubleshoot alto uso de IOPS', url: REC_AZ + 'troubleshoot/how-to-high-io-utilization' },
  slowQueries:       { kind: 'doc', title: 'Azure — Identificar queries lentas', url: REC_AZ + 'troubleshoot/how-to-identify-slow-queries' },
  connIssues:        { kind: 'doc', title: 'Azure — Problemas comuns de conexão', url: REC_AZ + 'troubleshoot/how-to-troubleshoot-common-connection-issues' },
  bulkLoad:          { kind: 'doc', title: 'Azure — Carga em massa (bulk load)', url: REC_AZ + 'troubleshoot/how-to-bulk-load-data' },
  statsCollection:   { kind: 'doc', title: 'Azure — Otimizar a coleta de estatísticas de queries', url: REC_AZ + 'troubleshoot/how-to-optimize-query-stats-collection' },
  autonomousTuning:  { kind: 'doc', title: 'Azure — Index tuning (recomendações de índice)', url: REC_AZ + 'monitor/concepts-autonomous-tuning' },
  intelligentTuning: { kind: 'doc', title: 'Azure — Intelligent tuning (autovacuum e checkpoint)', url: REC_AZ + 'monitor/concepts-intelligent-tuning' },
  serverLogs:        { kind: 'doc', title: 'Azure — Configurar e baixar server logs', url: REC_AZ + 'monitor/how-to-configure-server-logs' },
  logging:           { kind: 'doc', title: 'Azure — Logs no Log Analytics (diagnostic settings)', url: REC_AZ + 'monitor/concepts-logging' },
  monitoring:        { kind: 'doc', title: 'Azure — Métricas de monitoramento', url: REC_AZ + 'monitor/concepts-monitoring' },
  alerts:            { kind: 'doc', title: 'Azure — Alertas em métricas', url: REC_AZ + 'monitor/how-to-alert-on-metrics' },
  workbooks:         { kind: 'doc', title: 'Azure — Workbooks de monitoramento', url: REC_AZ + 'monitor/concepts-workbooks' },
  qpi:               { kind: 'doc', title: 'Azure — Query Performance Insight', url: REC_AZ + 'monitor/concepts-query-performance-insight' },
  qsBest:            { kind: 'doc', title: 'Azure — Query Store: boas práticas', url: REC_AZ + 'monitor/concepts-query-store-best-practices' },
  qsScenarios:       { kind: 'doc', title: 'Azure — Query Store: cenários de uso', url: REC_AZ + 'monitor/concepts-query-store-scenarios' },
  autoGrow:          { kind: 'doc', title: 'Azure — Storage auto-grow', url: REC_AZ + 'scale/how-to-auto-grow-storage' },
  storage:           { kind: 'doc', title: 'Azure — Opções de storage', url: REC_AZ + 'compute-storage/concepts-storage' },
  poolingBest:       { kind: 'doc', title: 'Azure — Boas práticas de connection pooling', url: REC_AZ + 'connectivity/concepts-connection-pooling-best-practices' },
  firewall:          { kind: 'doc', title: 'Azure — Regras de firewall', url: REC_AZ + 'security/security-firewall-rules' },
  security:          { kind: 'doc', title: 'Azure — Visão geral de segurança', url: REC_AZ + 'security/security-overview' },
  entraUsers:        { kind: 'doc', title: 'Azure — Gerenciar usuários Microsoft Entra', url: REC_AZ + 'security/security-manage-entra-users' },
  readReplicas:      { kind: 'doc', title: 'Azure — Read replicas', url: REC_AZ + 'read-replica/concepts-read-replicas' },
  bizContinuity:     { kind: 'doc', title: 'Azure — Continuidade de negócio (HA, backup, DR)', url: REC_AZ + 'backup-restore/concepts-business-continuity' },
  allowExtensions:   { kind: 'doc', title: 'Azure — Permitir extensões (azure.extensions)', url: REC_AZ + 'extensions/how-to-allow-extensions' },
  // PostgreSQL Wiki
  wikiLock:          { kind: 'doc', title: 'PostgreSQL Wiki — Lock Monitoring', url: 'https://wiki.postgresql.org/wiki/Lock_Monitoring' },
  wikiSlow:          { kind: 'doc', title: 'PostgreSQL Wiki — Slow Query Questions', url: 'https://wiki.postgresql.org/wiki/Slow_Query_Questions' },
  wikiConn:          { kind: 'doc', title: 'PostgreSQL Wiki — Number Of Database Connections', url: 'https://wiki.postgresql.org/wiki/Number_Of_Database_Connections' },
  wikiTuning:        { kind: 'doc', title: 'PostgreSQL Wiki — Tuning Your PostgreSQL Server', url: 'https://wiki.postgresql.org/wiki/Tuning_Your_PostgreSQL_Server' },
  wikiDont:          { kind: 'doc', title: "PostgreSQL Wiki — Don't Do This", url: 'https://wiki.postgresql.org/wiki/Don%27t_Do_This' },
  // MCP (rodam no ambiente do usuário; consultam o servidor/documentação, não recebem o log)
  azureMcp:          { kind: 'mcp', title: 'Azure MCP Server — visão geral', url: 'https://learn.microsoft.com/en-us/azure/developer/azure-mcp-server/overview' },
  azureMcpPg:        { kind: 'mcp', title: 'Azure MCP Server — ferramentas do PostgreSQL (parâmetros, tabelas, queries)', url: 'https://learn.microsoft.com/en-us/azure/developer/azure-mcp-server/tools/azure-database-postgresql' },
  azureMcpRepo:      { kind: 'mcp', title: 'GitHub microsoft/mcp — código do Azure MCP Server', url: 'https://github.com/microsoft/mcp' },
  learnMcp:          { kind: 'mcp', title: 'Microsoft Learn MCP Server — documentação oficial no agente', url: 'https://learn.microsoft.com/en-us/training/support/mcp' },
  postgresMcp:       { kind: 'mcp', title: 'Postgres MCP Pro — health check, EXPLAIN e índices', url: 'https://github.com/crystaldba/postgres-mcp' },
  // Fóruns e comunidade
  qa:                { kind: 'forum', title: 'Microsoft Q&A — Azure Database for PostgreSQL', url: 'https://learn.microsoft.com/en-us/answers/questions/?q=azure+database+for+postgresql+flexible+server' },
  techCommunity:     { kind: 'forum', title: 'Tech Community — blog do Azure Database for PostgreSQL', url: 'https://techcommunity.microsoft.com/category/azuredatabases/blog/adforpostgresql' },
  stackOverflow:     { kind: 'forum', title: 'Stack Overflow — tag azure-postgresql', url: 'https://stackoverflow.com/questions/tagged/azure-postgresql' },
  dbaSe:             { kind: 'forum', title: 'DBA Stack Exchange — tag postgresql', url: 'https://dba.stackexchange.com/questions/tagged/postgresql' },
  pgGeneral:         { kind: 'forum', title: 'Lista pgsql-general (PostgreSQL)', url: 'https://www.postgresql.org/list/pgsql-general/' },
  pgPerformance:     { kind: 'forum', title: 'Lista pgsql-performance (PostgreSQL)', url: 'https://www.postgresql.org/list/pgsql-performance/' }
};

// Painel geral "Onde buscar ajuda" (aba Recomendações), por tipo.
var RECOMMENDATION_RESOURCES = {
  doc: [REC_REFS.tsGuides, REC_REFS.serverLogs, REC_REFS.logging, REC_REFS.monitoring, REC_REFS.workbooks, REC_REFS.qpi, REC_REFS.alerts],
  mcp: [REC_REFS.azureMcp, REC_REFS.azureMcpPg, REC_REFS.azureMcpRepo, REC_REFS.learnMcp, REC_REFS.postgresMcp],
  forum: [REC_REFS.qa, REC_REFS.techCommunity, REC_REFS.stackOverflow, REC_REFS.dbaSe, REC_REFS.pgGeneral, REC_REFS.pgPerformance]
};

var recommendationRules = [
  // ═══════════ Disponibilidade / integridade ═══════════
  {
    id: 'crash_restart',
    title: 'Crash ou Reinício Anormal do Servidor',
    severity: 'CRITICAL',
    condition: function (ctx) {
      return ctx.episodes.some(function (e) { return e.cause !== 'shutdown'; }) ||
        ctx.stats.fatal > 0 && (ctx.has('was terminated by signal') || ctx.has('terminating any other active server processes')) ||
        ctx.errorPatternCount('PANIC') > 0 ||
        ctx.events.lifecycle.some(function (l) { return /terminated by signal|terminating any other active|not properly shut down/.test(l.message); });
    },
    evidence: function (ctx) {
      var eps = ctx.episodes.filter(function (e) { return e.cause !== 'shutdown'; });
      if (!eps.length) return [];
      var down = 0, open = 0;
      eps.forEach(function (e) { down += e.downtimeS || 0; if (e.completed === false) open++; });
      var out = [eps.length + ' episódio(s) de crash/recuperação, indisponibilidade total de ' + fmtDuration(down) + '.'];
      if (open) out.push(open + ' episódio(s) sem "ready to accept connections" no log (a recuperação pode ter continuado no arquivo seguinte).');
      return out;
    },
    patterns: ['was terminated by signal', 'terminating any other active server processes', 'PANIC'],
    goto: 'performance',
    description: 'Um processo do servidor terminou por sinal ou houve PANIC, forçando o PostgreSQL a derrubar todas as sessões e entrar em recuperação. Causas comuns: falta de memória (OOM killer), extensão com bug, corrupção. Verifique o Resource Health e as métricas de memória no portal do Azure e abra chamado se persistir.',
    references: [
      { title: 'Azure — Resource Health', url: 'https://learn.microsoft.com/en-us/azure/service-health/resource-health-overview' },
      { title: 'Azure — Troubleshoot high memory', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-high-memory-utilization' },
      { title: 'PostgreSQL — WAL e recuperação', url: 'https://www.postgresql.org/docs/current/wal-intro.html' },
      REC_REFS.tsGuides,
      REC_REFS.serverLogs,
      REC_REFS.azureMcpPg,
      REC_REFS.qa
    ]
  },
  {
    id: 'oom_killer',
    title: 'Processo Morto por Falta de Memória (OOM Killer, signal 9)',
    severity: 'CRITICAL',
    condition: function (ctx) {
      return oomEpisodes(ctx).length > 0 ||
        ctx.events.lifecycle.some(function (l) { return /terminated by signal 9\b/.test(l.message); });
    },
    evidence: function (ctx) {
      var out = [], eps = oomEpisodes(ctx);
      if (!eps.length) {
        var n = ctx.events.lifecycle.filter(function (l) { return /terminated by signal 9\b/.test(l.message); }).length;
        return n ? [n + ' processo(s) terminado(s) por signal 9 (Killed).'] : [];
      }
      var down = 0;
      eps.forEach(function (e) {
        down += e.downtimeS || 0;
        var procs = e.processes && e.processes.length ? e.processes : [{ processType: e.processType, pid: e.pid, signal: e.signal, query: e.query }];
        procs.forEach(function (p) {
          var line = (e.start || '') + ' — ' + (p.processType || 'processo') + (p.pid ? ' (PID ' + p.pid + ')' : '') + ' morto por signal ' + (p.signal || 9) + '; indisponibilidade ' + fmtDuration(e.downtimeS);
          if (p.query) line += '. Query em execução: ' + trunc(p.query, 300);
          out.push(line);
        });
      });
      out.unshift(eps.length + ' ocorrência(s) de OOM kill, indisponibilidade total de ' + fmtDuration(down) + '.');
      return out;
    },
    patterns: ['was terminated by signal 9'],
    goto: 'performance',
    description: 'Um processo do PostgreSQL foi morto com signal 9 (Killed): no Azure isso é o OOM killer do sistema operacional por falta de memória. O postmaster então derruba todas as sessões e reinicia em recuperação automática, causando indisponibilidade. Causas típicas: work_mem × conexões simultâneas × nós de sort/hash por query, maintenance_work_mem alto, shared_buffers grande para o SKU, muitas conexões diretas sem PgBouncer. A query listada nas evidências (campo "Failed process was running") é a que rodava no processo morto: candidata a culpada, mas não necessariamente a única consumidora. Ações: revisar a query (EXPLAIN, índices, volume de dados), reduzir work_mem global e elevar só por sessão/role, limitar conexões e usar PgBouncer, acompanhar a métrica de memória no portal e, se persistir, escalar o SKU.',
    references: [
      { title: 'Azure — Troubleshoot high memory', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-high-memory-utilization' },
      { title: 'Azure — PgBouncer', url: 'https://learn.microsoft.com/en-us/azure/postgresql/connectivity/concepts-pgbouncer' },
      { title: 'PostgreSQL — Resource Consumption', url: 'https://www.postgresql.org/docs/current/runtime-config-resource.html' },
      REC_REFS.wikiTuning,
      REC_REFS.poolingBest,
      REC_REFS.qa
    ]
  },
  {
    id: 'out_of_memory',
    title: 'Falta de Memória (out of memory)',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.has('out of memory'); },
    patterns: ['out of memory'],
    description: 'O servidor não conseguiu alocar memória. Revise work_mem × número de conexões simultâneas (cada nó de sort/hash pode usar work_mem), maintenance_work_mem e o uso de PgBouncer. Se recorrente, escale o SKU (mais memória).',
    references: [
      { title: 'Azure — Troubleshoot high memory', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-high-memory-utilization' },
      { title: 'PostgreSQL — Resource Consumption', url: 'https://www.postgresql.org/docs/current/runtime-config-resource.html' },
      REC_REFS.wikiTuning,
      REC_REFS.qa
    ]
  },
  {
    id: 'no_space_left',
    title: 'Disco Lotado (No space left)',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.has('No space left'); },
    patterns: ['No space left'],
    description: 'O servidor ficou sem espaço em disco para escrever logs, WALs ou dados temporários. Escale o storage imediatamente no portal do Azure (ou habilite storage autogrow) e investigue slots de replicação parados e arquivos temporários.',
    references: [
      { title: 'Azure — Compute e Storage', url: 'https://learn.microsoft.com/en-us/azure/postgresql/compute-storage/concepts-compute' },
      { title: 'PostgreSQL — WAL Configuration', url: 'https://www.postgresql.org/docs/current/wal-configuration.html' },
      { title: 'PostgreSQL — Disk Full', url: 'https://www.postgresql.org/docs/current/diskusage.html#DISK-FULL' },
      REC_REFS.autoGrow,
      REC_REFS.storage,
      REC_REFS.alerts,
      REC_REFS.qa
    ]
  },
  {
    id: 'wraparound_risk',
    title: 'Risco de Transaction ID Wraparound',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.has('must be vacuumed within') || ctx.has('wraparound data loss'); },
    patterns: ['must be vacuumed within', 'wraparound'],
    description: 'O PostgreSQL alertou que um banco precisa de VACUUM para evitar wraparound de XID. Ao atingir o limite, o servidor para de aceitar escritas. Identifique transações longas, slots de replicação e prepared transactions que seguram o xmin, e rode VACUUM (FREEZE) nas tabelas mais antigas (age(relfrozenxid)).',
    references: [
      { title: 'PostgreSQL — Preventing XID Wraparound', url: 'https://www.postgresql.org/docs/current/routine-vacuuming.html#VACUUM-FOR-WRAPAROUND' },
      { title: 'Azure — Autovacuum tuning', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-autovacuum-tuning' },
      REC_REFS.intelligentTuning,
      REC_REFS.qa
    ]
  },
  {
    id: 'replication_slot_wal',
    title: 'Slot de Replicação / WAL Removido',
    severity: 'CRITICAL',
    condition: function (ctx) {
      return ctx.has('has already been removed') || (ctx.has('replication slot') && (ctx.has('invalidat') || ctx.has('does not exist')));
    },
    patterns: ['has already been removed', 'replication slot'],
    description: 'Erros envolvendo slots de replicação ou segmentos de WAL já removidos. Slots inativos retêm WAL e enchem o disco; slots invalidados quebram réplicas lógicas/CDC (Debezium, Data Factory). Revise pg_replication_slots e remova slots órfãos.',
    references: [
      { title: 'Azure — Logical replication', url: 'https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/concepts-logical' },
      { title: 'PostgreSQL — Replication Slots', url: 'https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS' },
      REC_REFS.readReplicas,
      REC_REFS.alerts,
      REC_REFS.dbaSe
    ]
  },
  {
    id: 'restart_or_failover',
    title: 'Reinício, Failover ou Manutenção Detectado',
    severity: 'WARNING',
    condition: function (ctx) {
      return ctx.has('terminating connection due to administrator command') ||
        ctx.has('the database system is shutting down') || ctx.has('the database system is starting up') ||
        ctx.episodes.some(function (e) { return e.cause === 'shutdown'; }) ||
        ctx.events.lifecycle.some(function (l) {
          return /shutdown request|is shut down|was shut down|is starting up|could not do fast promotion|automatic recovery in progress|not properly shut down/.test(l.message);
        });
    },
    patterns: ['terminating connection due to administrator command', 'the database system is shutting down', 'the database system is starting up', 'could not do fast promotion'],
    goto: 'performance',
    description: 'O servidor foi reiniciado ou desligado (manutenção planejada, failover de HA, scale de SKU, alteração de parâmetro estático ou restart manual). Correlacione o horário com a janela de manutenção e o Activity Log. Garanta que a aplicação tenha retry de conexão.',
    references: [
      { title: 'Azure — Scheduled maintenance', url: 'https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/concepts-maintenance' },
      { title: 'Azure — High availability', url: 'https://learn.microsoft.com/en-us/azure/postgresql/high-availability/concepts-high-availability' },
      { title: 'Azure — Connection resiliency (retry)', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/concepts-connectivity' },
      REC_REFS.bizContinuity,
      REC_REFS.serverLogs,
      REC_REFS.qa
    ]
  },

  // ═══════════ Concorrência ═══════════
  {
    id: 'deadlock',
    title: 'Concorrência e Deadlocks',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.has('deadlock detected'); },
    patterns: ['deadlock detected'],
    description: 'Foram detectados deadlocks. Isso ocorre quando duas transações se bloqueiam mutuamente. Revise a ordem em que as transações na aplicação adquirem locks (ex: SELECT FOR UPDATE ou UPDATEs em múltiplas tabelas).',
    references: [
      { title: 'PostgreSQL — Deadlocks', url: 'https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS' },
      { title: 'PostgreSQL — Lock Management', url: 'https://www.postgresql.org/docs/current/runtime-config-locks.html' },
      { title: 'Azure — Troubleshoot high CPU', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-high-cpu-utilization' },
      REC_REFS.wikiLock,
      REC_REFS.dbaSe
    ]
  },
  {
    id: 'lock_waits',
    title: 'Esperas de Lock Prolongadas',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.stats.lockWaits >= ctx.t.lockWaitMinCount; },
    patterns: [],
    goto: 'performance',
    description: 'Sessões esperaram por locks além de deadlock_timeout (log_lock_waits). Veja na aba Performance qual objeto e qual query bloqueada; o DETAIL lista os PIDs que seguram o lock. Reduza transações longas e evite DDL em horário de pico.',
    references: [
      { title: 'PostgreSQL — log_lock_waits', url: 'https://www.postgresql.org/docs/current/runtime-config-logging.html#GUC-LOG-LOCK-WAITS' },
      { title: 'PostgreSQL — Explicit Locking', url: 'https://www.postgresql.org/docs/current/explicit-locking.html' },
      REC_REFS.wikiLock,
      REC_REFS.tsGuides,
      REC_REFS.azureMcpPg
    ]
  },
  {
    id: 'lock_timeout',
    title: 'Queries Canceladas por lock_timeout',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('canceling statement due to lock timeout'); },
    patterns: ['canceling statement due to lock timeout'],
    description: 'Statements foram cancelados por excederem lock_timeout esperando um lock. Identifique a sessão bloqueadora (pg_blocking_pids) e reduza a duração das transações que seguram locks.',
    references: [
      { title: 'PostgreSQL — lock_timeout', url: 'https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-LOCK-TIMEOUT' },
      { title: 'PostgreSQL — pg_locks', url: 'https://www.postgresql.org/docs/current/view-pg-locks.html' },
      REC_REFS.wikiLock,
      REC_REFS.dbaSe
    ]
  },
  {
    id: 'serialization_failure',
    title: 'Falhas de Serialização',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('could not serialize access'); },
    patterns: ['could not serialize access'],
    description: 'Transações em REPEATABLE READ/SERIALIZABLE falharam por conflito de concorrência (SQLSTATE 40001). A aplicação precisa repetir a transação inteira nesses casos; se o volume for alto, reduza o escopo das transações ou o nível de isolamento.',
    references: [
      { title: 'PostgreSQL — Transaction Isolation', url: 'https://www.postgresql.org/docs/current/transaction-iso.html' },
      { title: 'PostgreSQL — Serialization Failure Handling', url: 'https://www.postgresql.org/docs/current/mvcc-serialization-failure-handling.html' },
      REC_REFS.dbaSe,
      REC_REFS.pgGeneral
    ]
  },

  // ═══════════ Conexões ═══════════
  {
    id: 'max_connections_reached',
    title: 'Limite de Conexões Atingido',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.has('remaining connection slots are reserved') || ctx.has('too many connections'); },
    patterns: ['remaining connection slots are reserved', 'too many connections'],
    description: 'O banco de dados rejeitou novas conexões pois o limite (max_connections) foi atingido. Investigue sessões ociosas ou configure um connection pooler (PgBouncer).',
    references: [
      { title: 'PostgreSQL — max_connections', url: 'https://www.postgresql.org/docs/current/runtime-config-connection.html#GUC-MAX-CONNECTIONS' },
      { title: 'Azure — Limites de Conexão', url: 'https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/concepts-limits' },
      { title: 'Azure — PgBouncer', url: 'https://learn.microsoft.com/en-us/azure/postgresql/connectivity/concepts-pgbouncer' },
      REC_REFS.poolingBest,
      REC_REFS.wikiConn,
      REC_REFS.monitoring,
      REC_REFS.qa
    ]
  },
  {
    id: 'high_connection_churn',
    title: 'Alto Churn de Conexões',
    severity: 'WARNING',
    condition: function (ctx) {
      var c = connCounts(ctx), s = ctx.sessions;
      var ratio = c.conn / (c.disconn || 1);
      if (ctx.perHour(c.conn) >= ctx.t.connChurnPerHour && ratio > 0.8 && ratio < 1.2) return true;
      return !!s && ctx.perHour(shortCount(s)) >= ctx.t.shortSessionsPerHour;
    },
    evidence: function (ctx) {
      var s = ctx.sessions;
      if (!s || !shortCount(s)) return [];
      var sc = shortCount(s), wd = typeof s.withDurationApp === 'number' ? s.withDurationApp : (s.withDuration || s.count || 0);
      return [sc + ' sessão(ões) de aplicação com menos de 1 s (' + Math.round(ctx.perHour(sc)) + '/h) entre ' + wd + ' com duração conhecida (ruído de plataforma/monitoramento excluído).'];
    },
    patterns: [],
    description: 'Há um alto volume de conexões sendo abertas e fechadas repetidamente (número semelhante de conexões e desconexões). Cada conexão é um fork de processo e consome CPU. Implemente um connection pooler como o PgBouncer nativo do Flexible Server.',
    references: [
      { title: 'Azure — PgBouncer no Flexible Server', url: 'https://learn.microsoft.com/en-us/azure/postgresql/connectivity/concepts-pgbouncer' },
      { title: 'PostgreSQL — Connection Settings', url: 'https://www.postgresql.org/docs/current/runtime-config-connection.html' },
      REC_REFS.poolingBest,
      REC_REFS.wikiConn,
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'password_bruteforce',
    title: 'Possível Brute-force de Senha',
    severity: 'CRITICAL',
    condition: function (ctx) { return ctx.perHour(ctx.errorPatternCount('password authentication failed')) >= ctx.t.authFailPerHour; },
    patterns: ['password authentication failed'],
    description: 'A taxa de falhas de autenticação por hora está muito acima do normal. Verifique os IPs de origem (aba Top Erros → Amostras), restrinja regras de firewall/Private Endpoint e considere Microsoft Entra ID.',
    references: [
      { title: 'Azure — Networking (firewall / private access)', url: 'https://learn.microsoft.com/en-us/azure/postgresql/network/concepts-networking-private' },
      { title: 'Azure — Microsoft Entra Authentication', url: 'https://learn.microsoft.com/en-us/azure/postgresql/security/security-entra-concepts' },
      REC_REFS.firewall,
      REC_REFS.security,
      REC_REFS.alerts
    ]
  },
  {
    id: 'password_auth_failed',
    title: 'Falha de Autenticação',
    severity: 'WARNING',
    condition: function (ctx) {
      var n = ctx.errorPatternCount('password authentication failed');
      return n >= ctx.t.minOccurrences && ctx.perHour(n) < ctx.t.authFailPerHour;
    },
    patterns: ['password authentication failed'],
    description: 'Houve tentativas de login com senha incorreta. Verifique se alguma aplicação está usando credenciais desatualizadas ou rotacionadas. Picos repentinos podem indicar tentativa de brute-force.',
    references: [
      { title: 'PostgreSQL — Problemas de Autenticação', url: 'https://www.postgresql.org/docs/current/client-authentication-problems.html' },
      { title: 'PostgreSQL — pg_hba.conf', url: 'https://www.postgresql.org/docs/current/auth-pg-hba-conf.html' },
      { title: 'Azure — Microsoft Entra Authentication', url: 'https://learn.microsoft.com/en-us/azure/postgresql/security/security-entra-concepts' },
      REC_REFS.connIssues,
      REC_REFS.entraUsers,
      REC_REFS.qa
    ]
  },
  {
    id: 'idle_session_timeout',
    title: 'Conexões Encerradas por Inatividade',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('terminating connection due to idle-session timeout'); },
    patterns: ['idle-session timeout'],
    description: 'Sessões inativas foram terminadas por excederem o tempo limite `idle_session_timeout`. Isso pode ocorrer se a aplicação retém conexões abertas sem uso. Revise o gerenciamento de conexões do app ou ajuste o parâmetro.',
    references: [
      { title: 'PostgreSQL — idle_session_timeout', url: 'https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-IDLE-SESSION-TIMEOUT' },
      { title: 'Azure — Server Parameters', url: 'https://learn.microsoft.com/en-us/azure/postgresql/parameters/concepts-parameters' },
      REC_REFS.poolingBest,
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'idle_in_transaction_timeout',
    title: 'Transações Abandonadas (idle in transaction)',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('idle-in-transaction timeout'); },
    patterns: ['idle-in-transaction timeout'],
    description: 'Sessões ficaram com transação aberta sem atividade até `idle_in_transaction_session_timeout`. Transações abertas seguram locks e impedem o vacuum de limpar tuplas. Garanta commit/rollback em todos os caminhos de código (inclusive exceções).',
    references: [
      { title: 'PostgreSQL — idle_in_transaction_session_timeout', url: 'https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-IDLE-IN-TRANSACTION-SESSION-TIMEOUT' },
      REC_REFS.poolingBest,
      REC_REFS.dbaSe
    ]
  },
  {
    id: 'connection_client_lost',
    title: 'Conexão com o Cliente Perdida',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('connection to client lost') || ctx.has('could not receive data from client'); },
    patterns: ['connection to client lost', 'could not receive data from client'],
    description: 'O banco detectou que a conexão TCP foi encerrada abruptamente pelo cliente. Causas comuns: aplicação encerrada/crash (ex: OOM no pod), problemas de rede (firewall/timeout) ou timeout da aplicação que derrubou a conexão sem fechá-la.',
    references: [
      { title: 'PostgreSQL — log_disconnections', url: 'https://www.postgresql.org/docs/current/runtime-config-logging.html#GUC-LOG-DISCONNECTIONS' },
      { title: 'PostgreSQL — TCP Keepalives', url: 'https://www.postgresql.org/docs/current/runtime-config-connection.html#RUNTIME-CONFIG-CONNECTION-SETTINGS' },
      { title: 'Azure — Networking Overview', url: 'https://learn.microsoft.com/en-us/azure/postgresql/network/concepts-networking-private' },
      REC_REFS.connIssues,
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'ssl_unexpected_eof',
    title: 'Instabilidade de Rede (SSL EOF)',
    severity: 'INFO',
    condition: function (ctx) { return ctx.has('unexpected eof while reading'); },
    patterns: ['unexpected eof while reading'],
    description: 'Foram observados erros de fechamento abrupto de conexão SSL. Isso geralmente indica timeouts na rede entre a aplicação e o banco, ou que a aplicação foi reiniciada de forma forçada.',
    references: [
      { title: 'Azure — Conectar com TLS/SSL', url: 'https://learn.microsoft.com/en-us/azure/postgresql/security/security-tls-how-to-connect' },
      { title: 'PostgreSQL — SSL Support', url: 'https://www.postgresql.org/docs/current/ssl-tcp.html' },
      REC_REFS.connIssues,
      REC_REFS.stackOverflow
    ]
  },

  // ═══════════ Performance ═══════════
  {
    id: 'slow_queries',
    title: 'Queries Lentas',
    severity: 'WARNING',
    condition: function (ctx) {
      var n = 0;
      var list = ctx.events.slowQueries;
      for (var i = 0; i < list.length; i++) if (list[i].ms >= ctx.t.slowQueryMs) n++;
      return n >= ctx.t.slowQueryMinCount;
    },
    patterns: [],
    goto: 'performance',
    description: 'Há queries acima do limite configurado de duração. A aba Performance agrupa as queries normalizadas por tempo total. Rode EXPLAIN (ANALYZE, BUFFERS) nas principais, verifique índices ausentes e estatísticas desatualizadas; use Query Store / pg_stat_statements para a visão histórica.',
    references: [
      { title: 'PostgreSQL — Using EXPLAIN', url: 'https://www.postgresql.org/docs/current/using-explain.html' },
      { title: 'Azure — Query Store', url: 'https://learn.microsoft.com/en-us/azure/postgresql/monitor/concepts-query-store' },
      { title: 'Azure — Troubleshoot high CPU', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-high-cpu-utilization' },
      REC_REFS.slowQueries,
      REC_REFS.qpi,
      REC_REFS.autonomousTuning,
      REC_REFS.wikiSlow,
      REC_REFS.postgresMcp,
      REC_REFS.pgPerformance
    ]
  },
  {
    id: 'statement_timeout',
    title: 'Queries Excedendo Timeout',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('canceling statement due to statement timeout'); },
    patterns: ['canceling statement due to statement timeout'],
    description: 'Algumas queries foram abortadas por ultrapassarem o `statement_timeout`. Veja o STATEMENT anexado nas amostras do Top Erros e otimize as queries; use pg_stat_statements / Query Store para a visão histórica.',
    references: [
      { title: 'PostgreSQL — statement_timeout', url: 'https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-STATEMENT-TIMEOUT' },
      { title: 'PostgreSQL — pg_stat_statements', url: 'https://www.postgresql.org/docs/current/pgstatstatements.html' },
      { title: 'Azure — Query Store', url: 'https://learn.microsoft.com/en-us/azure/postgresql/monitor/concepts-query-store' },
      REC_REFS.slowQueries,
      REC_REFS.wikiSlow,
      REC_REFS.pgPerformance
    ]
  },
  {
    id: 'checkpoints_too_frequent',
    title: 'Checkpoints Frequentes (max_wal_size baixo)',
    severity: 'WARNING',
    // Duração (write=...s) NÃO é critério: com checkpoint_completion_target 0.9 ela é ~90% do checkpoint_timeout.
    // Checkpoints pós-recovery (afterRecovery) são ignorados.
    condition: function (ctx) {
      if (ctx.events.checkpointWarnings > 0) return true;
      var list = ctx.events.checkpoints.filter(function (c) { return !c.afterRecovery; });
      if (list.length < 5) return false;
      var wal = 0, over = 0, withDist = 0;
      for (var i = 0; i < list.length; i++) {
        if (/\b(wal|xlog)\b/.test(list[i].reason)) wal++;
        if (typeof list[i].distanceKB === 'number' && typeof list[i].estimateKB === 'number') {
          withDist++;
          if (list[i].distanceKB > list[i].estimateKB) over++;
        }
      }
      return (wal / list.length) * 100 >= ctx.t.checkpointWalPct ||
        (withDist >= 5 && (over / withDist) * 100 >= ctx.t.checkpointDistancePct);
    },
    patterns: [],
    goto: 'performance',
    description: 'Checkpoints estão sendo disparados pelo volume de WAL (motivo "wal") em vez do checkpoint_timeout, ou o servidor avisou que ocorrem com muita frequência. Isso aumenta I/O e full-page writes. Aumente max_wal_size no portal (parâmetro dinâmico) e revise cargas em lote.',
    references: [
      { title: 'PostgreSQL — WAL Configuration', url: 'https://www.postgresql.org/docs/current/wal-configuration.html' },
      { title: 'PostgreSQL — max_wal_size', url: 'https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-MAX-WAL-SIZE' },
      { title: 'Azure — Server Parameters', url: 'https://learn.microsoft.com/en-us/azure/postgresql/parameters/concepts-parameters' },
      REC_REFS.intelligentTuning,
      REC_REFS.highIo,
      REC_REFS.bulkLoad,
      REC_REFS.pgPerformance
    ]
  },
  {
    id: 'temp_files',
    title: 'Uso Elevado de Arquivos Temporários',
    severity: 'WARNING',
    condition: function (ctx) {
      return ctx.stats.tempFiles >= ctx.t.tempFileMinCount || ctx.stats.tempBytes >= ctx.t.tempFileTotalMB * 1024 * 1024;
    },
    patterns: [],
    goto: 'performance',
    description: 'Sorts/hashes estão transbordando para disco (log_temp_files). Avalie aumentar work_mem por sessão/role para as queries listadas na aba Performance, ou otimize-as (índices que evitem sort, menos colunas, LIMIT). Cuidado: work_mem é por operação × conexões.',
    references: [
      { title: 'PostgreSQL — work_mem', url: 'https://www.postgresql.org/docs/current/runtime-config-resource.html#GUC-WORK-MEM' },
      { title: 'PostgreSQL — log_temp_files', url: 'https://www.postgresql.org/docs/current/runtime-config-logging.html#GUC-LOG-TEMP-FILES' },
      REC_REFS.highIo,
      REC_REFS.slowQueries,
      REC_REFS.pgPerformance
    ]
  },
  {
    id: 'autovacuum_issues',
    title: 'Autovacuum Lento ou Bloqueado',
    severity: 'WARNING',
    condition: function (ctx) {
      var list = ctx.events.autovacuum;
      for (var i = 0; i < list.length; i++) {
        if (list[i].elapsedS >= ctx.t.autovacuumElapsedS || list[i].deadNotRemovable >= ctx.t.deadNotRemovable) return true;
      }
      return false;
    },
    patterns: [],
    goto: 'performance',
    description: 'Há autovacuum demorado ou com muitas tuplas mortas que não puderam ser removidas — sinal de transação longa, slot de replicação ou réplica com hot_standby_feedback segurando o xmin. Revise pg_stat_activity (backend_xmin), slots e ajuste autovacuum_vacuum_cost_limit / scale_factor por tabela.',
    references: [
      { title: 'Azure — Autovacuum tuning', url: 'https://learn.microsoft.com/en-us/azure/postgresql/troubleshoot/how-to-autovacuum-tuning' },
      { title: 'PostgreSQL — Routine Vacuuming', url: 'https://www.postgresql.org/docs/current/routine-vacuuming.html' },
      REC_REFS.intelligentTuning,
      REC_REFS.postgresMcp,
      REC_REFS.techCommunity
    ]
  },
  {
    id: 'autovacuum_wraparound_running',
    title: 'Autovacuum Anti-wraparound em Execução',
    severity: 'INFO',
    condition: function (ctx) { return ctx.events.autovacuum.some(function (a) { return a.wraparound || a.aggressive; }); },
    patterns: [],
    goto: 'performance',
    description: 'O autovacuum rodou em modo agressivo/anti-wraparound em algumas tabelas. É normal ocasionalmente, mas se for frequente nas mesmas tabelas indica que o vacuum regular não está acompanhando a taxa de escrita.',
    references: [
      { title: 'PostgreSQL — Preventing XID Wraparound', url: 'https://www.postgresql.org/docs/current/routine-vacuuming.html#VACUUM-FOR-WRAPAROUND' },
      REC_REFS.intelligentTuning,
      REC_REFS.qa
    ]
  },
  {
    id: 'query_store_disabled',
    title: 'Query Store Desativado',
    severity: 'INFO',
    condition: function (ctx) { return ctx.has('query data store as off'); },
    patterns: ['query data store as off'],
    description: "O Query Store está desativado no servidor. É a ferramenta nativa do Azure para identificar queries lentas no longo prazo. Recomenda-se ativá-lo definindo 'pg_qs.query_capture_mode' para 'TOP' ou 'ALL'.",
    references: [
      { title: 'Azure - Query Store', url: 'https://learn.microsoft.com/en-us/azure/postgresql/monitor/concepts-query-store' },
      REC_REFS.qsBest,
      REC_REFS.qsScenarios,
      REC_REFS.statsCollection,
      REC_REFS.azureMcpPg
    ]
  },

  // ═══════════ Aplicação / schema ═══════════
  {
    id: 'not_null_violation',
    title: 'Violação de Constraint (Not-Null)',
    severity: 'CRITICAL',
    severityFn: volumeSeverity(['violates not-null constraint']),
    condition: function (ctx) { return ctx.has('violates not-null constraint'); },
    patterns: ['violates not-null constraint'],
    description: 'A aplicação tentou gravar NULL em uma coluna obrigatória. Revise o código da aplicação ou a query para garantir que os campos obrigatórios, como IDs de relacionamento, estejam sendo preenchidos.',
    references: [
      { title: 'PostgreSQL — Not-Null Constraints', url: 'https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-NOT-NULL' },
      { title: 'PostgreSQL — INSERT', url: 'https://www.postgresql.org/docs/current/sql-insert.html' },
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'relation_not_exist',
    title: 'Tabela ou Relação Inexistente',
    severity: 'CRITICAL',
    // Ignora ruído (ex.: agente de monitoramento consultando pg_stat_statements ausente); volume decide CRITICAL x WARNING.
    severityFn: function (ctx) { return ctx.perHour(relationMissingCount(ctx)) >= ctx.t.appErrorCriticalPerHour ? 'CRITICAL' : 'WARNING'; },
    condition: function (ctx) { return relationMissingCount(ctx) >= ctx.t.minOccurrences; },
    patterns: ['does not exist'],
    description: 'Uma query tentou acessar uma tabela ou view que não existe. Pode ser migration não aplicada, conexão no banco/schema errado (search_path) ou erro de digitação no código.',
    references: [
      { title: 'PostgreSQL — CREATE TABLE', url: 'https://www.postgresql.org/docs/current/sql-createtable.html' },
      { title: 'PostgreSQL — Schemas', url: 'https://www.postgresql.org/docs/current/ddl-schemas.html' },
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'value_too_long',
    title: 'Valor Excede Tamanho da Coluna (Value Too Long)',
    severity: 'CRITICAL',
    severityFn: volumeSeverity(['value too long for type character varying']),
    condition: function (ctx) { return ctx.has('value too long for type character varying'); },
    patterns: ['value too long for type character varying'],
    description: 'A aplicação tentou inserir um valor maior que o tamanho da coluna (ex: varchar(9) recebeu mais de 9 caracteres). Revise o schema (ALTER TABLE ... ALTER COLUMN ... TYPE varchar(N)) ou adicione validação na aplicação.',
    references: [
      { title: 'PostgreSQL — Character Types', url: 'https://www.postgresql.org/docs/current/datatype-character.html' },
      { title: 'PostgreSQL — ALTER TABLE', url: 'https://www.postgresql.org/docs/current/sql-altertable.html' },
      REC_REFS.wikiDont,
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'unique_constraint_violation',
    title: 'Violação de Constraint Única (Duplicate Key)',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.has('duplicate key value violates unique constraint'); },
    patterns: ['duplicate key value violates unique constraint'],
    description: 'A aplicação tentou gravar um valor já existente em coluna UNIQUE. Causas: retries sem idempotência, corrida entre workers, ausência de upsert. Considere INSERT ... ON CONFLICT.',
    references: [
      { title: 'PostgreSQL — INSERT ON CONFLICT', url: 'https://www.postgresql.org/docs/current/sql-insert.html#SQL-ON-CONFLICT' },
      { title: 'PostgreSQL — Unique Constraints', url: 'https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-UNIQUE-CONSTRAINTS' },
      REC_REFS.stackOverflow
    ]
  },
  {
    id: 'generic_permission_denied',
    title: 'Permissão Negada (Permission Denied)',
    severity: 'WARNING',
    condition: function (ctx) { return ctx.groups('permission denied') >= ctx.t.minOccurrences; },
    patterns: ['permission denied'],
    description: "Erros de 'permission denied' para usuários da aplicação. Verifique se o GRANT apropriado foi dado na tabela, view ou função afetada. Ex: GRANT SELECT, INSERT, UPDATE ON nome_da_tabela TO nome_do_usuario;",
    references: [
      { title: 'PostgreSQL — GRANT', url: 'https://www.postgresql.org/docs/current/sql-grant.html' },
      { title: 'PostgreSQL — Privileges', url: 'https://www.postgresql.org/docs/current/ddl-priv.html' },
      REC_REFS.security,
      REC_REFS.dbaSe
    ]
  },

  // ═══════════ Integrações / plataforma ═══════════
  {
    id: 'monitoring_pg_stat_statements_missing',
    title: 'Monitoramento: pg_stat_statements Ausente ou Não Carregado',
    severity: 'WARNING',
    condition: function (ctx) { return pgssMissingCount(ctx) >= ctx.t.minOccurrences; },
    evidence: function (ctx) { return [pgssMissingCount(ctx) + ' erro(s) por pg_stat_statements indisponível (geralmente vindos do agente de monitoramento, tratados como ruído).']; },
    patterns: ['pg_stat_statements'],
    description: 'Consultas a pg_stat_statements (ou pg_stat_statements_info) falham porque a extensão não está carregada ou criada. Em geral é o agente de monitoramento (ex.: Datadog) insistindo em coletar métricas, o que gera milhares de erros no log e ainda deixa você sem a visão histórica de queries. Para corrigir no Azure: (1) no parâmetro de servidor azure.extensions, permita PG_STAT_STATEMENTS; (2) inclua pg_stat_statements em shared_preload_libraries (exige restart); (3) em cada banco monitorado, rode CREATE EXTENSION IF NOT EXISTS pg_stat_statements; Alternativamente, desative a coleta de query metrics no agente.',
    references: [
      { title: 'Azure — Server Parameters (azure.extensions, shared_preload_libraries)', url: 'https://learn.microsoft.com/en-us/azure/postgresql/parameters/concepts-parameters' },
      { title: 'PostgreSQL — pg_stat_statements', url: 'https://www.postgresql.org/docs/current/pgstatstatements.html' },
      { title: 'Datadog — Database Monitoring Setup', url: 'https://docs.datadoghq.com/database_monitoring/setup_postgres/' },
      REC_REFS.allowExtensions,
      REC_REFS.statsCollection,
      REC_REFS.azureMcpPg
    ]
  },
  {
    id: 'monitoring_permissions',
    title: 'Monitoramento: Permissões Insuficientes para o Agente',
    severity: 'WARNING',
    condition: function (ctx) { return monitoringPermCount(ctx) >= ctx.t.minOccurrences; },
    evidence: function (ctx) { return [monitoringPermCount(ctx) + ' erro(s) de permissão ou schema ausente na coleta de monitoramento (tratados como ruído).']; },
    patterns: ['permission denied', 'pgbouncer'],
    description: 'O agente de monitoramento recebe "permission denied" em objetos de sistema (pg_shadow, pg_file_settings, pg_ls_waldir...) ou não encontra o schema pgbouncer/datadog. Conceda ao usuário do agente os papéis de monitoramento: GRANT pg_monitor TO <usuario>; GRANT pg_read_all_settings TO <usuario>; e siga o setup oficial do Datadog para Azure (schema datadog com a função explain_statement, usuário no banco azure_maintenance/pgbouncer quando usar PgBouncer nativo). Esses erros não indicam falha da aplicação.',
    references: [
      { title: 'Datadog — PostgreSQL Integration', url: 'https://docs.datadoghq.com/integrations/postgres/?tab=host' },
      { title: 'Datadog — Database Monitoring Setup', url: 'https://docs.datadoghq.com/database_monitoring/setup_postgres/' },
      { title: 'PostgreSQL — Default Roles (pg_monitor)', url: 'https://www.postgresql.org/docs/current/predefined-roles.html' },
      { title: 'PostgreSQL — GRANT', url: 'https://www.postgresql.org/docs/current/sql-grant.html' },
      REC_REFS.security,
      REC_REFS.qa
    ]
  },
  {
    id: 'datadog_multiquery_cursor',
    title: 'Erro Datadog: Multi-query cursor',
    severity: 'INFO',
    condition: function (ctx) { return ctx.has('cannot open multi-query plan as cursor'); },
    patterns: ['cannot open multi-query plan as cursor'],
    description: "O agente do Datadog tentou rodar EXPLAIN em uma instrução com múltiplas queries separadas por ';'. É um erro da coleta de métricas; pode ser ignorado ou contornado desabilitando o EXPLAIN do agente para batches.",
    references: [
      { title: 'Datadog — Troubleshooting PostgreSQL', url: 'https://docs.datadoghq.com/database_monitoring/setup_postgres/troubleshooting/' },
      { title: 'PostgreSQL — DECLARE CURSOR', url: 'https://www.postgresql.org/docs/current/sql-declare.html' }
    ]
  },
  {
    id: 'entra_id_not_configured',
    title: 'Microsoft Entra ID (Azure AD) Não Configurado',
    severity: 'INFO',
    condition: function (ctx) { return ctx.has('aad_tenant_id is NULL'); },
    patterns: ['aad_tenant_id is NULL'],
    description: 'O servidor não usa autenticação via Microsoft Entra ID. Configurá-la centraliza a gestão de identidades e habilita políticas como MFA para o acesso ao banco.',
    references: [
      { title: 'Azure - Microsoft Entra authentication', url: 'https://learn.microsoft.com/en-us/azure/postgresql/security/security-entra-concepts' },
      REC_REFS.entraUsers,
      REC_REFS.security
    ]
  }
];

// Cópia da regra com severidade (severityFn) e evidências (evidence) resolvidas para este log; a regra original não é alterada.
function resolveRule(rule, ctx) {
  if (!rule.severityFn && !rule.evidence) return rule;
  var copy = {};
  for (var k in rule) copy[k] = rule[k];
  try { if (rule.severityFn) copy.severity = rule.severityFn(ctx) || rule.severity; } catch (e) { /* mantém severidade estática */ }
  try { if (rule.evidence) copy.evidence = rule.evidence(ctx) || []; } catch (e2) { copy.evidence = []; }
  return copy;
}

/** Monta o ctx a partir do resultado de PgLogCore.analyze() e avalia todas as regras. */
function evaluateRecommendations(analysis, errorPatternCount, thresholds) {
  var t = defaultThresholdValues();
  if (thresholds) for (var k in thresholds) if (k in t && typeof thresholds[k] === 'number' && !isNaN(thresholds[k])) t[k] = thresholds[k];
  var hours = (analysis.span && analysis.span.hours) || 1;
  var ev = analysis.events || {};
  var ctx = {
    stats: analysis.stats,
    errorGroups: analysis.errorGroups,
    events: ev,
    episodes: ev.episodes || [],
    sessions: ev.sessions || null,
    logSettings: analysis.logSettings || null,
    span: analysis.span,
    t: t,
    errorPatternCount: errorPatternCount,
    has: function (text) { return errorPatternCount(text) >= t.minOccurrences; },
    perHour: function (n) { return n / hours; },
    groups: function (texts, o) { return sumGroups(analysis.errorGroups, texts, o); }
  };
  var out = [];
  for (var i = 0; i < recommendationRules.length; i++) {
    var rule = recommendationRules[i];
    var hit = false;
    try { hit = !!rule.condition(ctx); } catch (e) {
      if (typeof console !== 'undefined') console.error('Erro avaliando regra', rule.id, e);
    }
    if (hit) out.push(resolveRule(rule, ctx));
  }
  return out;
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    recommendationRules: recommendationRules,
    RECOMMENDATION_THRESHOLDS: RECOMMENDATION_THRESHOLDS,
    RECOMMENDATION_RESOURCES: RECOMMENDATION_RESOURCES,
    REC_REFS: REC_REFS,
    defaultThresholdValues: defaultThresholdValues,
    evaluateRecommendations: evaluateRecommendations
  };
}
