import { useMemo, useRef } from 'react';
import {
  AlertCircleIcon, Alert02Icon, Flag02Icon, Timer02Icon, Activity01Icon, DatabaseIcon
} from '@hugeicons/core-free-icons';
import Kpi from '../../components/Kpi.jsx';
import ChartCanvas from '../../components/ChartCanvas.jsx';
import { KpiGrid, Panel } from '../../components/primitives.jsx';
import { useClock, useMask, useTheme } from '../../context.js';
import { buildTimelineSeries, bucketRange } from '../../lib/timeline.mjs';
import { fmtDowntime } from '../../lib/format.mjs';
import LogCoverage from './LogCoverage.jsx';

export const SERIES = { error: '#fb923c', fatal: '#f87171', conn: '#2dd4bf', log: '#60a5fa', warning: '#fbbf24' };

export function chartTheme(dark) {
  return {
    text: dark ? '#e4e4e7' : '#27272a',
    muted: dark ? '#a1a1aa' : '#71717a',
    grid: dark ? 'rgba(255,255,255,0.08)' : 'rgba(24,24,27,0.08)'
  };
}

// Callback sempre atual dentro da config do Chart.js (recriada só quando deps mudam).
function useLatest(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  return ref;
}

const pointer = (evt, els, chart) => { chart.canvas.style.cursor = els.length ? 'pointer' : 'default'; };

function TimelineChart({ analysis, onWindow }) {
  const { dark } = useTheme();
  const clock = useClock();
  const series = useMemo(() => buildTimelineSeries(analysis.timeline, clock.shift), [analysis, clock.shift]);
  const cb = useLatest(onWindow);
  if (!series) return null;
  const step = series.step > 1 ? series.step + ' min' : 'minuto';

  return (
    <Panel
      icon={Activity01Icon}
      tone="red"
      title="Linha do tempo"
      subtitle={`ERROR e FATAL/PANIC por ${step} (${clock.zone}) — clique numa barra para ver as linhas no Log Finder`}
    >
      <ChartCanvas
        label="Linha do tempo de erros"
        deps={[series, dark]}
        makeConfig={() => {
          const tc = chartTheme(dark);
          return {
            type: 'bar',
            data: {
              labels: series.labels,
              datasets: [
                { type: 'bar', label: 'ERROR', data: series.error, backgroundColor: SERIES.error, stack: 's', yAxisID: 'y', borderRadius: 2 },
                { type: 'bar', label: 'FATAL/PANIC', data: series.fatal, backgroundColor: SERIES.fatal, stack: 's', yAxisID: 'y', borderRadius: 2 }
              ]
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              animation: false,
              interaction: { mode: 'index', intersect: false },
              onHover: pointer,
              onClick: (evt, els, chart) => {
                const col = chart.getElementsAtEventForMode(evt, 'index', { intersect: false }, false);
                if (!col.length || !cb.current) return;
                // Barra atingida → só aquele nível; clique na coluna → ERROR + FATAL/PANIC.
                const hit = chart.getElementsAtEventForMode(evt, 'nearest', { intersect: true }, false);
                const level = hit.length ? (hit[0].datasetIndex === 0 ? 'ERROR' : 'FATAL') : 'ERRORS';
                cb.current(bucketRange(series, col[0].index), level);
              },
              plugins: {
                legend: { labels: { color: tc.text, usePointStyle: true, pointStyle: 'rectRounded' } },
                datalabels: { display: false }
              },
              scales: {
                x: { stacked: true, ticks: { color: tc.muted, maxTicksLimit: 12, maxRotation: 0 }, grid: { display: false } },
                y: {
                  stacked: true, beginAtZero: true, ticks: { color: tc.muted, precision: 0 }, grid: { color: tc.grid },
                  title: { display: true, text: 'erros', color: tc.muted }
                }
              }
            }
          };
        }}
      />
    </Panel>
  );
}

function DbErrorsChart({ dbCounts, onDb }) {
  const { dark } = useTheme();
  const mask = useMask();
  const cb = useLatest(onDb);
  const keys = Object.keys(dbCounts);
  if (!keys.length) return null;   // sem ERROR/FATAL no log: nada a mostrar
  const known = keys.filter((k) => k !== '[unknown]');
  const sorted = keys.sort((a, b) => dbCounts[b].total - dbCounts[a].total).slice(0, 10);

  return (
    <Panel
      icon={DatabaseIcon}
      tone="purple"
      title="Erros por database"
      subtitle="ERROR e FATAL/PANIC empilhados (top 10) — clique para filtrar o Top Erros"
    >
      {!known.length ? (
        <p className="note note--warn">
          O log não identifica o database desses erros: o prefixo não traz database e as sessões não têm
          "connection authorized" nos arquivos carregados. Carregar também a hora anterior pode recuperar o database.
        </p>
      ) : (
        <ChartCanvas
          label="Erros por database"
          deps={[dbCounts, dark, mask.on]}
          makeConfig={() => {
            const tc = chartTheme(dark);
            return {
              type: 'bar',
              data: {
                labels: sorted.map((d) => mask.pseudo('db', d)),
                datasets: [
                  { label: 'ERROR', data: sorted.map((d) => dbCounts[d].error), backgroundColor: SERIES.error, borderRadius: 4 },
                  { label: 'FATAL/PANIC', data: sorted.map((d) => dbCounts[d].fatal), backgroundColor: SERIES.fatal, borderRadius: 4 }
                ]
              },
              options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                onHover: pointer,
                onClick: (evt, els, chart) => {
                  const col = chart.getElementsAtEventForMode(evt, 'index', { intersect: false }, false);
                  // '[unknown]' do gráfico = '-' nos grupos de erro do core
                  if (col.length && cb.current) cb.current(sorted[col[0].index] === '[unknown]' ? '-' : sorted[col[0].index]);
                },
                plugins: {
                  legend: { labels: { color: tc.text, usePointStyle: true, pointStyle: 'rectRounded' } },
                  datalabels: {
                    display: (ctx) => ctx.dataset.data[ctx.dataIndex] > 0,
                    color: '#fff',
                    backgroundColor: 'rgba(0,0,0,0.35)',
                    borderRadius: 4,
                    font: { size: 11, weight: 'bold' },
                    padding: { top: 2, bottom: 2, left: 6, right: 6 }
                  }
                },
                scales: {
                  x: { stacked: true, ticks: { color: tc.text, font: { size: 12 }, autoSkip: false, maxRotation: 45 }, grid: { display: false } },
                  y: { stacked: true, beginAtZero: true, ticks: { color: tc.muted, precision: 0 }, grid: { color: tc.grid } }
                }
              }
            };
          }}
        />
      )}
    </Panel>
  );
}

export default function Overview({ analysis, dbCounts, onWindow, onDb }) {
  const s = analysis.stats;
  const eps = (analysis.events && analysis.events.episodes) || [];
  const downtime = eps.reduce((t, e) => t + (e.downtimeS || 0), 0);
  // Severidades sempre (zero erro também é um fato do log); os demais só quando o log tem o evento.
  return (
    <>
      <KpiGrid>
        <Kpi tone="red" icon={AlertCircleIcon} label="FATAL / PANIC" value={s.fatal} sub="Sessões ou servidor abortados" />
        <Kpi tone="orange" icon={Alert02Icon} label="ERROR" value={s.error} sub="Queries ou permissões negadas" />
        <Kpi tone="purple" icon={Flag02Icon} label="WARNING" value={s.warning} sub="Avisos do engine" />
        {eps.length > 0 && (
          <Kpi tone="red" icon={Activity01Icon} label="Indisponibilidade" value={eps.length} sub={`episódio(s) · ${fmtDowntime(downtime)} fora`} />
        )}
        {s.slow > 0 && <Kpi tone="orange" icon={Timer02Icon} label="Queries lentas" value={s.slow} sub='Eventos "duration:"' />}
      </KpiGrid>
      <div className="grid-overview">
        <TimelineChart analysis={analysis} onWindow={onWindow} />
        <DbErrorsChart dbCounts={dbCounts} onDb={onDb} />
      </div>
      <LogCoverage logSettings={analysis.logSettings} />
    </>
  );
}
