// Busca literal (sem regex, sem diferenciar maiúsculas) feita no worker; aqui chegam até 5000 linhas + o total.
import { useEffect, useRef, useState } from 'react';
import { Search01Icon, Clock01Icon, Cancel01Icon } from '@hugeicons/core-free-icons';
import Icon from '../../components/Icon.jsx';
import { NoiseBadge, Panel } from '../../components/primitives.jsx';
import { useClock, useMask } from '../../context.js';
import { fmt } from '../../lib/format.mjs';

const SEARCH_LIMIT = 5000;
const TAIL_LIMIT = 200;
// [valor do filtro, rótulo, chave em analysis.stats]
const LEVELS = [
  ['ERROR', 'ERROR', 'error'], ['FATAL', 'FATAL/PANIC', 'fatal'], ['WARNING', 'WARNING', 'warning'], ['LOG', 'LOG', 'log'],
  ['NOTICE', 'NOTICE', 'notice'], ['INFO', 'INFO', 'info'], ['DEBUG', 'DEBUG', 'debug']
];

export default function LogFinder({ search, hideNoise, datasetKey, finder, onFinder, stats, noiseTotal }) {
  const mask = useMask();
  const clock = useClock();
  const [text, setText] = useState(finder.text);
  const [query, setQuery] = useState(finder.text);   // texto após debounce
  const [result, setResult] = useState(null);         // { total, entries } | { error }
  const token = useRef(0);
  const range = finder.range;                         // { from, to } no fuso do log, vindo da linha do tempo
  const filtered = !!query || !!range;

  useEffect(() => {
    const t = setTimeout(() => { setQuery(text); onFinder({ ...finder, text }); }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  useEffect(() => {
    const my = ++token.current;
    search({
      text: query,
      level: finder.level,
      noiseMode: hideNoise ? 'hide' : 'show',
      limit: filtered ? SEARCH_LIMIT : TAIL_LIMIT,
      tail: !filtered,
      from: range ? range.from : '',
      to: range ? range.to : ''
    }).then(
      (r) => { if (my === token.current) setResult({ total: r.total, entries: r.entries }); },
      (err) => { if (my === token.current) setResult({ error: (err && err.message) || 'desconhecido' }); }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, query, finder.level, hideNoise, datasetKey, range && range.from, range && range.to]);

  let info = 'Buscando…';
  if (result && result.error) info = 'Erro na busca: ' + result.error;
  else if (result && filtered) {
    info = `Encontradas ${fmt(result.total)} linhas` +
      (result.total > result.entries.length ? ` (mostrando as primeiras ${fmt(result.entries.length)}).` : '.');
  } else if (result) {
    info = `Total de ${fmt(result.total)} linhas. Mostrando as últimas ${fmt(result.entries.length)} — faça uma busca para ver todas.`;
  }

  return (
    <Panel
      icon={Search01Icon}
      tone="blue"
      title="Log Finder"
      subtitle="Busca textual literal em todos os eventos dos logs selecionados"
      actions={
        <div className="finder-controls">
          <label className="search">
            <Icon icon={Search01Icon} size={16} className="muted" />
            <input
              type="search"
              className="search__input"
              placeholder="Texto, query, PID, usuário…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-label="Buscar no log"
            />
          </label>
          <select
            className="select"
            value={finder.level}
            onChange={(e) => onFinder({ ...finder, text, level: e.target.value })}
            aria-label="Filtrar por severidade"
          >
            <option value="ALL">Todos</option>
            {((stats.error || 0) + (stats.fatal || 0) > 0 || finder.level === 'ERRORS') && (
              <option value="ERRORS">ERROR + FATAL/PANIC ({fmt((stats.error || 0) + (stats.fatal || 0))})</option>
            )}
            {LEVELS.filter(([v, , key]) => (stats[key] || 0) > 0 || v === finder.level).map(([v, l, key]) => (
              <option key={v} value={v}>{l} ({fmt(stats[key] || 0)})</option>
            ))}
            {(noiseTotal > 0 || finder.level === 'NOISE') && <option value="NOISE">Somente ruído ({fmt(noiseTotal)})</option>}
          </select>
        </div>
      }
    >
      {range && (
        <div className="filter-chip-row">
          <span className="filter-chip">
            <Icon icon={Clock01Icon} size={14} />
            Janela {clock.fmt(range.from)} → {clock.fmt(range.to).slice(0, 10) === clock.fmt(range.from).slice(0, 10) ? clock.short(range.to) : clock.fmt(range.to)} {clock.zone}
            <button type="button" className="filter-chip__x" aria-label="Remover filtro de janela" onClick={() => onFinder({ ...finder, text, range: null })}>
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </span>
        </div>
      )}
      <p className="finder-info">{info}</p>
      <div className="logbox logbox--tall">
        {result && result.entries && result.entries.length === 0 && (
          <div className="logbox__empty">Nenhuma linha corresponde ao filtro.</div>
        )}
        {result && result.entries && result.entries.map((e, i) => (
          <div key={i} className="logbox__line">
            {mask.shown(e.raw)}
            <NoiseBadge kind={e.noise} />
          </div>
        ))}
      </div>
    </Panel>
  );
}
