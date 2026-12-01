// Comparar períodos: dois conjuntos de logs carregados (A = antes, B = depois) analisados à parte na engine.
// Padrões novos, que sumiram, cresceram ou caíram — por taxa/hora, para janelas de tamanhos diferentes.
import { useMemo, useState } from 'react';
import { GitCompareIcon, FileDownloadIcon, Alert02Icon } from '@hugeicons/core-free-icons';
import { Badge, Button, EmptyRow, EmptyState, NoiseBadge, Panel } from '../../components/primitives.jsx';
import { useClock, useMask } from '../../context.js';
import { sortedLogNames } from '../../lib/files.mjs';
import { compareAnalyses } from '../../lib/compare.mjs';
import { levelTone } from '../../lib/sorting.mjs';
import { downloadCsv, fmt } from '../../lib/format.mjs';

const MAX_ROWS = 100;
const STATUS = {
  new: ['Novo', 'fatal'], up: ['Aumentou', 'error'], gone: ['Sumiu', 'info'], down: ['Diminuiu', 'info'], same: ['Estável', 'neutral']
};
const STATUS_KEYS = ['new', 'up', 'gone', 'down', 'same'];

function fmtChange(change, a, b) {
  if (change === null) return b > 0 ? 'novo' : '—';
  const p = Math.round(change * 100);
  return (p > 0 ? '+' : '') + p + '%';
}

const rate = (v) => fmt(v, v > 0 && v < 10 ? 1 : 0);

function FilePicker({ title, names, files, value, onChange }) {
  return (
    <div className="cmp-picker">
      <div className="cmp-picker__head">{title}</div>
      <div className="cmp-picker__list">
        {names.map((n) => (
          <label key={n} className="check">
            <input
              type="checkbox"
              checked={value.includes(n)}
              onChange={(e) => onChange(e.target.checked ? value.concat(n) : value.filter((x) => x !== n))}
            />
            <span className="log-list__name" title={n}>{n}</span>
            <span className="log-list__meta">{fmt((files[n].meta || {}).count)} ev.</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function SpanLine({ label, analysis }) {
  const clock = useClock();
  const s = analysis.span || {};
  return (
    <div className="cmp-span">
      <b>{label}</b> {s.first ? <><code>{clock.fmt(s.first)}</code> → <code>{clock.fmt(s.last)}</code></> : '—'}
      <span className="muted"> ({Number(s.hours || 0).toFixed(1)} h · {fmt(analysis.stats.total)} eventos)</span>
    </div>
  );
}

function KpiDiff({ k, available }) {
  const worse = k.change !== null ? k.change > 0 : k.b > 0;
  const tone = !available ? 'muted' : (Math.abs(k.change || 0) < 0.1 && k.change !== null ? 'flat' : (worse ? 'bad' : 'good'));
  return (
    <div className="cmp-kpi" data-tone={tone}>
      <span className="cmp-kpi__label">{k.label} /h</span>
      {available ? (
        <>
          <span className="cmp-kpi__val">{rate(k.aRate)} → <b>{rate(k.bRate)}</b></span>
          <span className="cmp-kpi__delta">{fmtChange(k.change, k.a, k.b)}</span>
        </>
      ) : (
        <span className="cmp-kpi__val muted" title="O evento não aparece em um dos períodos (parâmetro de log possivelmente desligado)">indisponível</span>
      )}
    </div>
  );
}

export default function Compare({ files, analyzeSet, hideNoise }) {
  const mask = useMask();
  const clock = useClock();
  const names = useMemo(() => sortedLogNames(Object.keys(files), files), [files]);
  const [pickA, setPickA] = useState(() => (names.length >= 2 ? [names[0]] : []));
  const [pickB, setPickB] = useState(() => (names.length >= 2 ? [names[names.length - 1]] : []));
  const [res, setRes] = useState(null);   // { a, b, keyA, keyB } — respostas cruas do analyze (all/clean)
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState('all');

  const a = pickA.filter((n) => files[n]);
  const b = pickB.filter((n) => files[n]);
  const keyOf = (list) => sortedLogNames(list, files).join('|');
  const overlap = a.filter((n) => b.includes(n));
  const stale = res && (res.keyA !== keyOf(a) || res.keyB !== keyOf(b));

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const ra = await analyzeSet(a);
      const rb = await analyzeSet(b);
      setRes({ a: ra, b: rb, keyA: keyOf(a), keyB: keyOf(b) });
      setStatus('all');
    } catch (err) {
      setError((err && err.message) || 'erro desconhecido');
    } finally {
      setBusy(false);
    }
  };

  const pick = (r) => ((hideNoise && r.clean) ? r.clean : r.all).analysis;
  const view = useMemo(() => {
    if (!res) return null;
    const A = pick(res.a);
    const B = pick(res.b);
    return { A, B, cmp: compareAnalyses(A, B) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [res, hideNoise]);

  if (names.length < 2) {
    return (
      <EmptyState icon={GitCompareIcon} title="Carregue ao menos dois logs">
        Compare um período com outro (ex.: antes e depois de um deploy ou de uma manutenção) carregando os arquivos de cada janela.
      </EmptyState>
    );
  }

  const rows = view ? view.cmp.rows.filter((r) => status === 'all' || r.status === status) : [];
  const shown = rows.slice(0, MAX_ROWS);
  const slowOk = view && view.A.logSettings && view.B.logSettings
    ? view.A.logSettings.slowQueries && view.B.logSettings.slowQueries : true;

  const exportCsv = () => {
    const out = [['status', 'nivel', 'ruido', 'sqlstate', 'database', 'padrao', 'ocorrencias_a', 'por_hora_a', 'ocorrencias_b', 'por_hora_b', 'variacao']];
    rows.forEach((r) => out.push([STATUS[r.status][0], r.level, r.noise, r.sqlstate, mask.pseudo('db', r.db), mask.shown(r.pattern),
      r.a, r.aRate.toFixed(2), r.b, r.bRate.toFixed(2), fmtChange(r.change, r.a, r.b)]));
    downloadCsv('comparacao-periodos.csv', out);
  };

  return (
    <div className="stack">
      <Panel
        icon={GitCompareIcon}
        tone="blue"
        title="Comparar períodos"
        subtitle="Marque os logs do período A (antes) e do período B (depois). Taxas por hora: janelas de tamanhos diferentes ficam comparáveis."
        actions={
          <Button variant="primary" icon={GitCompareIcon} onClick={run} disabled={busy || !a.length || !b.length}>
            {busy ? 'Comparando…' : 'Comparar'}
          </Button>
        }
      >
        <div className="cmp-pickers">
          <FilePicker title="Período A — antes" names={names} files={files} value={a} onChange={setPickA} />
          <FilePicker title="Período B — depois" names={names} files={files} value={b} onChange={setPickB} />
        </div>
        {overlap.length > 0 && (
          <p className="note note--warn">{overlap.length} arquivo(s) estão nos dois períodos: a comparação fica diluída.</p>
        )}
        {stale && <p className="note note--warn">A seleção mudou desde a última comparação — clique em Comparar.</p>}
        {error && <p className="note note--warn">Erro ao comparar: {error}</p>}
      </Panel>

      {view && (
        <>
          <div className="cmp-spans">
            <SpanLine label="A" analysis={view.A} />
            <SpanLine label="B" analysis={view.B} />
            <span className="muted">fuso {clock.zone}{hideNoise ? ' · ruído oculto' : ''}</span>
          </div>
          <div className="cmp-kpis">
            {view.cmp.kpis.map((k) => <KpiDiff key={k.key} k={k} available={k.key !== 'slow' || slowOk} />)}
          </div>

          <Panel
            icon={Alert02Icon}
            tone="orange"
            title="Padrões de erro: A × B"
            count={rows.length}
            subtitle={`Aumentou/diminuiu = variação de ±50% na taxa por hora. Mostrando até ${MAX_ROWS}.`}
            actions={<Button size="sm" variant="soft" icon={FileDownloadIcon} onClick={exportCsv} disabled={!rows.length}>CSV</Button>}
          >
            <div className="cmp-filters" role="group" aria-label="Filtrar por variação">
              <button type="button" className="chip-btn" data-on={status === 'all' ? '' : undefined} onClick={() => setStatus('all')}>
                Todos ({fmt(view.cmp.rows.length)})
              </button>
              {STATUS_KEYS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="chip-btn"
                  data-on={status === s ? '' : undefined}
                  disabled={!view.cmp.counts[s]}
                  onClick={() => setStatus(s)}
                >
                  {STATUS[s][0]} ({fmt(view.cmp.counts[s])})
                </button>
              ))}
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 100 }}>Variação</th>
                    <th style={{ width: 90 }}>Nível</th>
                    <th style={{ width: 130 }}>Database</th>
                    <th>Padrão</th>
                    <th className="num" style={{ width: 110 }}>A (/h)</th>
                    <th className="num" style={{ width: 110 }}>B (/h)</th>
                    <th className="num" style={{ width: 80 }}>Δ</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.length === 0 && <EmptyRow cols={7}>Nenhum padrão de erro neste filtro.</EmptyRow>}
                  {shown.map((r) => (
                    <tr key={r.key}>
                      <td><Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge></td>
                      <td><Badge tone={levelTone(r.level)}>{r.level}</Badge></td>
                      <td className="mono">{mask.pseudo('db', r.db)}</td>
                      <td className="mono wrap">{mask.shown(r.pattern)}<NoiseBadge kind={r.noise} /></td>
                      <td className="num">{fmt(r.a)} <span className="muted">({rate(r.aRate)})</span></td>
                      <td className="num strong">{fmt(r.b)} <span className="muted">({rate(r.bRate)})</span></td>
                      <td className="num">{fmtChange(r.change, r.a, r.b)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      )}
    </div>
  );
}
