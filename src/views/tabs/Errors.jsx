import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Alert02Icon, FileDownloadIcon, ArrowDown01Icon, Cancel01Icon } from '@hugeicons/core-free-icons';
import Icon from '../../components/Icon.jsx';
import { Badge, Button, EmptyRow, NoiseBadge, Panel } from '../../components/primitives.jsx';
import { useClock, useMask } from '../../context.js';
import { sortErrorGroups, levelTone } from '../../lib/sorting.mjs';
import { downloadCsv, fmt } from '../../lib/format.mjs';
import { isLateOnset, spansDays } from '../../lib/time.mjs';

const SAMPLE_FIELDS = [['detail', 'DETAIL'], ['hint', 'HINT'], ['statement', 'STATEMENT'], ['query', 'QUERY'], ['context', 'CONTEXT']];
const MAX_ROWS = 50;

function Samples({ group }) {
  const mask = useMask();
  const samples = group.samples || [];
  return (
    <div className="logbox">
      {samples.map((smp, i) => {
        const meta = [];
        if (smp.user) meta.push('user=' + mask.pseudo('user', smp.user));
        if (smp.db) meta.push('db=' + mask.pseudo('db', smp.db));
        if (smp.app) meta.push('app=' + mask.pseudo('app', smp.app));
        if (smp.client) meta.push('client=' + mask.pseudo('host', smp.client));
        const fields = SAMPLE_FIELDS.filter(([k]) => smp[k]);
        return (
          <div key={i} className="logbox__item">
            <div className="logbox__line">{mask.shown(smp.raw !== undefined ? smp.raw : (smp.message || ''))}</div>
            {(meta.length > 0 || fields.length > 0) && (
              <div className="logbox__fields">
                {meta.length > 0 && <div><b>SESSÃO:</b> {meta.join(' ')}</div>}
                {fields.map(([k, label]) => <div key={k}><b>{label}:</b> {mask.shown(smp[k])}</div>)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function Errors({ analysis, highlight, onHighlightDone, dbFilter, onClearDb }) {
  const mask = useMask();
  const clock = useClock();
  const all = useMemo(() => {
    const sorted = sortErrorGroups(analysis.errorGroups);
    return dbFilter ? sorted.filter((g) => (g.db || '-') === dbFilter) : sorted;
  }, [analysis, dbFilter]);
  const groups = all.slice(0, MAX_ROWS);
  const hasSqlstate = groups.some((g) => !!g.sqlstate);
  const hasTimes = groups.some((g) => !!g.firstTs);
  const withDay = spansDays(analysis.span.first, analysis.span.last, clock.shift);
  const cols = 5 + (hasSqlstate ? 1 : 0) + (hasTimes ? 2 : 0);
  const [open, setOpen] = useState(-1);
  const [lit, setLit] = useState({ set: new Set(), n: 0 });
  const rowRefs = useRef([]);

  // Destaque vindo de "Ver no Top Erros": padrão contém o texto, ou o nível é exatamente o texto.
  useEffect(() => {
    if (!highlight) return;
    const t = String(highlight.text).toLowerCase();
    const set = new Set();
    groups.forEach((g, i) => {
      if (String(g.pattern || '').toLowerCase().includes(t) || g.level === highlight.text) set.add(i);
    });
    setLit({ set, n: highlight.n });
    const first = Math.min(...set);
    if (Number.isFinite(first) && rowRefs.current[first]) {
      rowRefs.current[first].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    onHighlightDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight]);

  const exportCsv = () => {
    const rows = [['nivel', 'ruido', 'sqlstate', 'database', 'ocorrencias', 'primeira (' + clock.zone + ')', 'ultima (' + clock.zone + ')',
      'padrao', 'hint', 'detail', 'statement', 'context', 'exemplo']];
    all.forEach((g) => {
      const s0 = (g.samples && g.samples[0]) || {};
      rows.push([g.level, g.noise || '', g.sqlstate || '', mask.pseudo('db', g.db), g.count,
        g.firstTs ? clock.fmt(g.firstTs) : '', g.lastTs ? clock.fmt(g.lastTs) : '', mask.shown(g.pattern),
        mask.shown(s0.hint || ''), mask.shown(s0.detail || ''), mask.shown(s0.statement || s0.query || ''),
        mask.shown(s0.context || ''), mask.shown(s0.raw || '')]);
    });
    downloadCsv('top-erros.csv', rows);
  };

  return (
    <Panel
      icon={Alert02Icon}
      tone="orange"
      title="Top padrões de erro"
      count={groups.length}
      subtitle='Agrupamento por padrão normalizado — clique numa linha para ver as amostras cruas com DETAIL, HINT, STATEMENT e CONTEXT'
      actions={<Button size="sm" variant="soft" icon={FileDownloadIcon} onClick={exportCsv} disabled={!all.length}>CSV</Button>}
    >
      {dbFilter && (
        <div className="filter-chip-row">
          <span className="filter-chip">
            Database: <b className="mono">{dbFilter === '-' ? '(desconhecido)' : mask.pseudo('db', dbFilter)}</b>
            <button type="button" className="filter-chip__x" aria-label="Remover filtro de database" onClick={onClearDb}>
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </span>
        </div>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th style={{ width: 96 }}>Nível</th>
              {hasSqlstate && <th style={{ width: 96 }}>SQLSTATE</th>}
              <th style={{ width: 140 }}>Database</th>
              <th>Padrão extraído</th>
              <th className="num" style={{ width: 110 }}>Ocorrências</th>
              {hasTimes && <th style={{ width: withDay ? 120 : 96 }} title={`Fuso: ${clock.zone}`}>Primeira</th>}
              {hasTimes && <th style={{ width: withDay ? 120 : 96 }} title={`Fuso: ${clock.zone}`}>Última</th>}
              <th style={{ width: 48 }} aria-label="Expandir" />
            </tr>
          </thead>
          <tbody>
            {groups.length === 0 && <EmptyRow cols={cols}>{dbFilter ? 'Nenhum erro neste database.' : 'Nenhum erro detectado.'}</EmptyRow>}
            {groups.map((g, i) => {
              const isOpen = open === i;
              return (
                // a chave muda a cada destaque para reiniciar a animação da linha
                <Fragment key={g.level + '|' + g.db + '|' + g.pattern + (lit.set.has(i) ? '|' + lit.n : '')}>
                  <tr
                    ref={(el) => { rowRefs.current[i] = el; }}
                    className={`row-click${lit.set.has(i) ? ' row-lit' : ''}`}
                    data-lit={lit.set.has(i) ? lit.n : undefined}
                    onClick={() => setOpen(isOpen ? -1 : i)}
                    aria-expanded={isOpen}
                  >
                    <td><Badge tone={levelTone(g.level)}>{g.level}</Badge></td>
                    {hasSqlstate && <td className="mono">{g.sqlstate || ''}</td>}
                    <td className="mono">{mask.pseudo('db', g.db)}</td>
                    <td className="mono wrap">
                      {mask.shown(g.pattern)}<NoiseBadge kind={g.noise} />
                      {isLateOnset(g.firstTs, analysis.span) && (
                        <span className="new-badge" title="Primeira ocorrência depois de 25% da janela analisada: não aparecia no início do log">novo</span>
                      )}
                    </td>
                    <td className="num strong">{fmt(g.count)}</td>
                    {hasTimes && <td className="mono nowrap">{g.firstTs ? clock.short(g.firstTs, withDay) : '—'}</td>}
                    {hasTimes && <td className="mono nowrap">{g.lastTs ? clock.short(g.lastTs, withDay) : '—'}</td>}
                    <td className="center">
                      <Icon icon={ArrowDown01Icon} size={16} className={`chev${isOpen ? ' rot-180' : ''}`} />
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="detail-row">
                      <td colSpan={cols}><Samples group={g} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
