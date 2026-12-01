// Aba Performance: só o que o log registrou. Cada KPI e seção aparece apenas se houver eventos daquele tipo;
// tipo ausente não vira "0" (o log não diz que foi zero, só que não foi registrado).
import {
  Timer02Icon, HardDriveIcon, RefreshIcon, File01Icon, SquareLock02Icon, ServerStack01Icon, FileDownloadIcon,
  AlertCircleIcon, Activity01Icon
} from '@hugeicons/core-free-icons';
import Kpi from '../../components/Kpi.jsx';
import { Badge, Button, EmptyState, KpiGrid, Panel, QueryCell } from '../../components/primitives.jsx';
import { useClock, useMask } from '../../context.js';
import { downloadCsv, fmt, fmtDowntime } from '../../lib/format.mjs';

const LIFE_MAX = 500;
const KIND_LABEL = { crash: 'crash', shutdown: 'shutdown', startup: 'startup', recovery: 'recovery', ready: 'pronto', other: '' };
const CAUSE_LABEL = { oom: 'OOM killer (sinal 9)', signal: 'Sinal', panic: 'PANIC', shutdown: 'Shutdown/restart', unknown: 'Desconhecida' };
const isWalReason = (r) => /\b(wal|xlog)\b/.test(r || '');
const maxOf = (list, key) => list.reduce((m, x) => Math.max(m, Number(x[key]) || 0), 0);

function SlowQueries({ ev }) {
  const mask = useMask();
  const groups = ev.slowGroupList.slice(0, 100);
  const exportCsv = () => {
    const rows = [['execucoes', 'total_ms', 'media_ms', 'max_ms', 'database', 'usuario', 'query_normalizada', 'exemplo_mais_lento']];
    ev.slowGroupList.forEach((g) => {
      rows.push([g.count, g.totalMs.toFixed(1), (g.totalMs / g.count).toFixed(1), g.maxMs.toFixed(1),
        mask.pseudo('db', g.db), mask.pseudo('user', g.user), mask.shown(g.query), mask.shown(g.sample)]);
    });
    downloadCsv('queries-lentas.csv', rows);
  };
  return (
    <Panel
      icon={Timer02Icon}
      tone="orange"
      title="Top queries lentas (normalizadas)"
      count={ev.slowGroupList.length}
      subtitle='Agrupadas a partir dos eventos "duration:" do log, ordenadas por tempo total'
      actions={<Button size="sm" variant="soft" icon={FileDownloadIcon} onClick={exportCsv}>CSV</Button>}
    >
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="num">Execuções</th><th className="num">Total (s)</th><th className="num">Média (ms)</th>
              <th className="num">Máx (ms)</th><th>Database</th><th>Query</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g, i) => {
              const cls = g.maxMs >= 10000 ? ' text-red strong' : (g.maxMs >= 1000 ? ' text-orange' : '');
              return (
                <tr key={i}>
                  <td className="num">{fmt(g.count)}</td>
                  <td className="num">{fmt(g.totalMs / 1000, 1)}</td>
                  <td className="num">{fmt(g.totalMs / g.count, 1)}</td>
                  <td className={'num' + cls}>{fmt(g.maxMs, 1)}</td>
                  <td className="mono">{mask.pseudo('db', g.db || '-')}</td>
                  <QueryCell query={g.sample || g.query} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Checkpoints({ ev }) {
  const clock = useClock();
  const list = ev.checkpoints.slice(-300).reverse();
  const hasDistance = list.some((c) => c.distanceKB !== null && c.distanceKB !== undefined);
  const hasRecovery = list.some((c) => c.afterRecovery);
  const warn = ev.checkpointWarnings ? ` · ${ev.checkpointWarnings} aviso(s) "checkpoints are occurring too frequently"` : '';
  return (
    <Panel icon={HardDriveIcon} tone="blue" title="Checkpoints" count={ev.checkpoints.length} subtitle={'Mais recentes primeiro' + warn}>
      <div className="table-wrap table-wrap--tall">
        <table className="table">
          <thead>
            <tr>
              <th>Horário</th><th>Motivo</th><th className="num">Buffers</th><th className="num">Write (s)</th>
              <th className="num">Sync (s)</th>{hasDistance && <th className="num">Distância (MB)</th>}{hasRecovery && <th />}
            </tr>
          </thead>
          <tbody>
            {list.map((c, i) => (
              <tr key={i}>
                <td className="mono nowrap">{clock.fmt(c.ts)}</td>
                <td className={`mono${isWalReason(c.reason) ? ' text-orange strong' : ''}`}>{c.reason || '-'}</td>
                <td className="num">
                  {fmt(c.buffers)}
                  {c.pct !== null && c.pct !== undefined && <span className="muted"> ({fmt(c.pct, 1)}%)</span>}
                </td>
                <td className="num">{fmt(c.writeS, 1)}</td>
                <td className="num">{fmt(c.syncS, 3)}</td>
                {hasDistance && <td className="num">{c.distanceKB !== null && c.distanceKB !== undefined ? fmt(c.distanceKB / 1024, 0) : '—'}</td>}
                {hasRecovery && <td>{c.afterRecovery && <Badge tone="fatal" title="Checkpoint de fim de recovery após crash/restart">pós-recovery</Badge>}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Autovacuum({ ev }) {
  const clock = useClock();
  const mask = useMask();
  const list = ev.autovacuum.slice(0, 100);
  return (
    <Panel icon={RefreshIcon} tone="teal" title="Autovacuum mais longos" count={ev.autovacuum.length}>
      <div className="table-wrap table-wrap--tall">
        <table className="table">
          <thead>
            <tr><th>Horário</th><th>Tabela</th><th>Tipo</th><th className="num">Duração (s)</th><th className="num">Mortas não removíveis</th></tr>
          </thead>
          <tbody>
            {list.map((a, i) => (
              <tr key={i}>
                <td className="mono nowrap">{clock.fmt(a.ts)}</td>
                <td className="mono">{mask.pseudo('obj', a.table)}</td>
                <td>{(a.wraparound ? 'anti-wraparound ' : '') + (a.aggressive ? 'agressivo ' : '') + a.op}</td>
                <td className="num">{fmt(a.elapsedS, 1)}</td>
                <td className={`num${a.deadNotRemovable > 0 ? ' text-orange strong' : ''}`}>{fmt(a.deadNotRemovable)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function TempFiles({ ev, total }) {
  const clock = useClock();
  const mask = useMask();
  const list = ev.tempFiles.slice(0, 100);
  return (
    <Panel icon={File01Icon} tone="purple" title="Maiores arquivos temporários" count={total}>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Horário</th><th className="num">Tamanho (MB)</th><th>Database</th><th>Usuário</th><th>Query</th></tr></thead>
          <tbody>
            {list.map((t, i) => (
              <tr key={i}>
                <td className="mono nowrap">{clock.fmt(t.ts)}</td>
                <td className="num">{fmt(t.size / 1048576, 1)}</td>
                <td className="mono">{mask.pseudo('db', t.db || '-')}</td>
                <td className="mono">{mask.pseudo('user', t.user || '-')}</td>
                <QueryCell query={t.query} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function LockWaits({ ev, total }) {
  const clock = useClock();
  const mask = useMask();
  const list = ev.lockWaits.slice(0, 100);
  return (
    <Panel icon={SquareLock02Icon} tone="red" title="Esperas de lock" count={total}>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th>Horário</th><th className="num">Espera (ms)</th><th>Modo</th><th>Objeto</th><th>Bloqueadores (DETAIL)</th><th>Query</th></tr>
          </thead>
          <tbody>
            {list.map((l, i) => (
              <tr key={i}>
                <td className="mono nowrap">{clock.fmt(l.ts)}</td>
                <td className="num">{fmt(l.waitMs, 0)}</td>
                <td className="mono">{l.mode}</td>
                <td className="mono">{mask.pseudo('obj', l.object)}</td>
                <td className="mono small wrap">{mask.shown(l.detail)}</td>
                <QueryCell query={l.query} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Episodes({ eps }) {
  const clock = useClock();
  const total = eps.reduce((s, e) => s + (e.downtimeS || 0), 0);
  return (
    <Panel
      icon={AlertCircleIcon}
      tone="red"
      title="Indisponibilidade"
      count={eps.length}
      subtitle={`Downtime total estimado: ${fmtDowntime(total)} (do primeiro evento de crash/shutdown até "ready to accept connections")`}
      className="panel--alert"
    >
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Início</th><th>Fim</th><th className="num">Downtime</th><th>Causa</th><th>Processo</th>
              <th className="num">FATAL durante</th><th>Query culpada</th>
            </tr>
          </thead>
          <tbody>
            {eps.map((e, i) => {
              // Todos os processos mortos no episódio; cai nos campos do 1º se o core não os fornecer.
              const procs = (e.processes && e.processes.length)
                ? e.processes
                : [{ processType: e.processType, pid: e.pid, signal: e.signal, query: e.query }];
              const procTxt = procs.map((p) => (p.processType || '-') + (p.pid ? ` (PID ${p.pid})` : '') + (p.signal ? `, sinal ${p.signal}` : '')).join('\n');
              const qs = [];
              procs.forEach((p) => { if (p.query && !qs.includes(p.query)) qs.push(p.query); });
              const severe = e.cause === 'oom' || e.cause === 'panic';
              return (
                <tr key={i}>
                  <td className="mono nowrap">{e.start ? clock.fmt(e.start) : '-'}</td>
                  <td className="mono nowrap">{e.completed === false ? 'sem "ready" no log' : (e.end ? clock.fmt(e.end) : '-')}</td>
                  <td className="num">{e.completed === false ? '≥ ' + fmtDowntime(e.downtimeS) : fmtDowntime(e.downtimeS)}</td>
                  <td className={severe ? 'text-red strong' : ''}>{CAUSE_LABEL[e.cause] || e.cause || '-'}</td>
                  <td className="mono pre">{procTxt}</td>
                  <td className="num">{fmt(e.fatalDuring || 0)}</td>
                  <QueryCell query={qs.length ? qs.join('\n\n— — —\n\n') : e.query} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Lifecycle({ ev }) {
  const clock = useClock();
  const mask = useMask();
  const list = ev.lifecycle.length > LIFE_MAX ? ev.lifecycle.slice(-LIFE_MAX) : ev.lifecycle;
  const count = ev.lifecycle.length > LIFE_MAX ? `${LIFE_MAX} de ${ev.lifecycle.length} (mais recentes)` : ev.lifecycle.length;
  return (
    <Panel icon={ServerStack01Icon} tone="green" title="Ciclo de vida do servidor" count={count} subtitle="Startup, shutdown, crash e recovery registrados no log">
      <div className="table-wrap table-wrap--tall">
        <table className="table">
          <thead><tr><th style={{ width: 200 }}>Horário</th><th style={{ width: 96 }}>Nível</th><th style={{ width: 110 }}>Tipo</th><th>Evento</th></tr></thead>
          <tbody>
            {list.map((l, i) => {
              const bad = l.level === 'PANIC' || l.kind === 'crash' || /terminated by signal|terminating any other/.test(l.message);
              return (
                <tr key={i}>
                  <td className="mono nowrap">{clock.fmt(l.ts)}</td>
                  <td><Badge tone={bad ? 'fatal' : 'info'}>{l.level}</Badge></td>
                  <td className="mono">{KIND_LABEL[l.kind] || ''}</td>
                  <td className="mono wrap">{mask.shown(l.message)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export default function Performance({ analysis }) {
  const s = analysis.stats;
  const ev = analysis.events;
  const eps = ev.episodes || [];
  const has = {
    slow: ev.slowGroupList.length > 0,
    chk: ev.checkpoints.length > 0,
    autovac: ev.autovacuum.length > 0,
    temp: ev.tempFiles.length > 0,
    lock: ev.lockWaits.length > 0,
    life: ev.lifecycle.length > 0,
    eps: eps.length > 0
  };

  if (!Object.values(has).some(Boolean)) {
    return (
      <EmptyState icon={Timer02Icon} title="Nenhum evento de performance nos logs selecionados">
        Não há "duration:", checkpoints, autovacuum, arquivos temporários, esperas de lock nem restart/crash nestes arquivos.
      </EmptyState>
    );
  }

  const walCount = ev.checkpoints.filter((c) => isWalReason(c.reason)).length;
  const crashes = ev.lifecycle.filter((l) => l.kind === 'crash').length;

  // Subtítulos tirados do próprio log (pior caso, total, motivo), não de parâmetros do servidor.
  return (
    <div className="stack">
      <KpiGrid>
        {has.slow && <Kpi tone="orange" icon={Timer02Icon} label="Queries lentas" value={s.slow} sub={`máx ${fmt(maxOf(ev.slowGroupList, 'maxMs'), 0)} ms`} />}
        {has.chk && (
          <Kpi
            tone="blue" icon={HardDriveIcon} label="Checkpoints" value={s.chk}
            sub={ev.checkpointWarnings ? `${ev.checkpointWarnings} aviso(s) "too frequently"` : (walCount ? `${walCount} por volume de WAL` : 'por tempo/manual')}
          />
        )}
        {has.autovac && <Kpi tone="teal" icon={RefreshIcon} label="Autovacuum" value={s.autovac} sub={`mais longo ${fmt(maxOf(ev.autovacuum, 'elapsedS'), 1)} s`} />}
        {has.temp && <Kpi tone="purple" icon={File01Icon} label="Arquivos temp." value={s.tempFiles} sub={`${fmt(s.tempBytes / 1048576, 0)} MB no total`} />}
        {has.lock && <Kpi tone="red" icon={SquareLock02Icon} label="Esperas de lock" value={s.lockWaits} sub={`maior espera ${fmt(maxOf(ev.lockWaits, 'waitMs'), 0)} ms`} />}
        {has.life && (
          <Kpi tone="green" icon={Activity01Icon} label="Ciclo de vida" value={ev.lifecycle.length} sub={crashes ? `${crashes} evento(s) de crash` : 'restart / shutdown'} />
        )}
      </KpiGrid>
      {has.eps && <Episodes eps={eps} />}
      {has.slow && <SlowQueries ev={ev} />}
      {has.chk && <Checkpoints ev={ev} />}
      {has.autovac && <Autovacuum ev={ev} />}
      {has.temp && <TempFiles ev={ev} total={s.tempFiles} />}
      {has.lock && <LockWaits ev={ev} total={s.lockWaits} />}
      {has.life && <Lifecycle ev={ev} />}
    </div>
  );
}
