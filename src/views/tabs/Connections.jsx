import { useMemo, useState } from 'react';
import { Link01Icon, UserGroupIcon, RefreshIcon } from '@hugeicons/core-free-icons';
import { Button, EmptyRow, EmptyState, Panel } from '../../components/primitives.jsx';
import { useMask } from '../../context.js';
import { sortConnStats } from '../../lib/sorting.mjs';
import { fmt } from '../../lib/format.mjs';

function SortTh({ col, label, sort, onSort }) {
  const active = sort.col === col;
  return (
    <th className="num">
      <button type="button" className="th-sort" data-active={active ? '' : undefined} onClick={() => onSort(col)} title="Clique para ordenar">
        {label}{active ? (sort.asc ? ' ▲' : ' ▼') : ''}
      </button>
    </th>
  );
}

function Sessions({ ss }) {
  const mask = useMask();
  if (!ss || !ss.count) return null;
  const rows = (ss.byKey || []).slice(0, 100);
  let summary = `${fmt(ss.count)} sessões encerradas (${fmt(ss.withDuration || 0)} com duração), ${fmt(ss.shortCount || 0)} curtas (<1s)`;
  if (ss.openWithoutDisconnect) summary += `, ${fmt(ss.openWithoutDisconnect)} abertas sem desconexão no período`;

  return (
    <Panel icon={UserGroupIcon} tone="purple" title="Sessões por usuário / app / database" count={rows.length} subtitle={summary}>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Database</th><th>Aplicação</th><th>Usuário</th>
              <th className="num">Sessões</th><th className="num">Duração média (s)</th>
              <th className="num">Duração máx (s)</th><th className="num">Curtas (&lt;1s)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const manyShort = r.shortCount > 0 && r.count && r.shortCount / r.count > 0.5;
              return (
                <tr key={i}>
                  <td className="mono">{mask.pseudo('db', r.db || '-')}</td>
                  <td className="mono">{mask.pseudo('app', r.app || '-')}</td>
                  <td className="mono">{mask.pseudo('user', r.user || '-')}</td>
                  <td className="num">{fmt(r.count)}</td>
                  <td className="num">{fmt(r.avgS, 2)}</td>
                  <td className="num">{fmt(r.maxS, 1)}</td>
                  <td className={`num${manyShort ? ' text-orange strong' : ''}`}>{fmt(r.shortCount)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export default function Connections({ analysis }) {
  const mask = useMask();
  const [sort, setSort] = useState({ col: 'default', asc: false });
  const items = useMemo(
    () => sortConnStats(analysis.connStats, sort.col, sort.asc).slice(0, 50),
    [analysis, sort]
  );
  const onSort = (col) => setSort((s) => (s.col === col ? { col, asc: !s.asc } : { col, asc: false }));

  // Colunas só para o que o log registrou (ex.: sem log_disconnections não há coluna de desconexões).
  const all = Object.values(analysis.connStats || {});
  const show = {
    conn: all.some((c) => c.conn > 0),
    disconn: all.some((c) => c.disconn > 0),
    sslerr: all.some((c) => c.sslerr > 0)
  };
  const ss = analysis.events && analysis.events.sessions;
  const hasSessions = !!(ss && ss.count);
  const cols = 3 + Object.values(show).filter(Boolean).length;

  if (!all.length && !hasSessions) {
    return (
      <EmptyState icon={Link01Icon} title="Nenhum evento de conexão nos logs selecionados">
        Não há "connection received", "connection authorized", "disconnection" nem erros SSL nestes arquivos.
      </EmptyState>
    );
  }

  return (
    <div className="stack">
      {all.length > 0 && (
        <Panel
          icon={Link01Icon}
          tone="teal"
          title="Atividade de conexão por usuário / app"
          count={items.length}
          subtitle="Quais aplicações mais abrem e fecham conexões (churn)"
          actions={sort.col !== 'default' && (
            <Button size="sm" variant="soft" icon={RefreshIcon} onClick={() => setSort({ col: 'default', asc: false })} title="Restaurar agrupamento original por database">
              Resetar ordem
            </Button>
          )}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Database</th><th>Aplicação</th><th>Usuário</th>
                  {show.conn && <SortTh col="conn" label="Conexões" sort={sort} onSort={onSort} />}
                  {show.disconn && <SortTh col="disconn" label="Desconexões" sort={sort} onSort={onSort} />}
                  {show.sslerr && <SortTh col="sslerr" label="Erros SSL" sort={sort} onSort={onSort} />}
                </tr>
              </thead>
              <tbody>
                {items.length === 0 && <EmptyRow cols={cols}>Nenhuma conexão detectada.</EmptyRow>}
                {items.map((c, i) => (
                  <tr key={i}>
                    <td className="mono">{mask.pseudo('db', c.db)}</td>
                    <td className="mono">{mask.pseudo('app', c.app)}</td>
                    <td className="mono">{mask.pseudo('user', c.user)}</td>
                    {show.conn && <td className="num">{fmt(c.conn)}</td>}
                    {show.disconn && <td className="num">{fmt(c.disconn)}</td>}
                    {show.sslerr && <td className={`num${c.sslerr > 0 ? ' text-red strong' : ' muted'}`}>{fmt(c.sslerr)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      <Sessions ss={ss} />
    </div>
  );
}
