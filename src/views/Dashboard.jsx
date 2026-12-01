import { useEffect, useState } from 'react';
import {
  DashboardSquare01Icon, Alert02Icon, Link01Icon, Timer02Icon, Search01Icon, BulbIcon, FilterIcon, AlertCircleIcon,
  GitCompareIcon
} from '@hugeicons/core-free-icons';
import GliderTabs from '../components/GliderTabs/GliderTabs.jsx';
import Icon from '../components/Icon.jsx';
import { EmptyState, Switch } from '../components/primitives.jsx';
import { useClock } from '../context.js';
import { fmt } from '../lib/format.mjs';
import Compare from './tabs/Compare.jsx';
import Overview from './tabs/Overview.jsx';
import Errors from './tabs/Errors.jsx';
import Connections from './tabs/Connections.jsx';
import Performance from './tabs/Performance.jsx';
import LogFinder from './tabs/LogFinder.jsx';
import Recommendations from './tabs/Recommendations.jsx';

function ParseInfo({ files, orderedSelected, analysis, missing }) {
  const clock = useClock();
  let warn = false;
  const rows = orderedSelected.map((name) => {
    const inf = files[name].meta || {};
    let prefixNode;
    if (inf.prefixDetected) prefixNode = <>log_line_prefix <code>{inf.prefix}</code></>;
    else if (inf.format === 'text') {
      warn = true;
      prefixNode = <b>prefixo não reconhecido — informe o log_line_prefix em "Avançado" e recarregue</b>;
    } else prefixNode = 'mensagens sem prefixo (campos estruturados)';
    const unparsedHigh = inf.unparsed > 0 && inf.unparsed > (inf.count || 0) * 0.05;
    if (unparsedHigh) warn = true;
    return (
      <li key={name}>
        <b className="info__file" title={name}>{name}</b>
        <span>formato <code>{inf.format}</code></span>
        <span>{prefixNode}</span>
        <span>{fmt(inf.count || 0)} eventos</span>
        {inf.unparsed > 0 && <span className={unparsedHigh ? 'warn-text' : ''}>{fmt(inf.unparsed)} linhas não reconhecidas</span>}
      </li>
    );
  });
  if (missing.length) warn = true;

  return (
    <div className="info" data-warn={warn ? '' : undefined}>
      <ul className="info__files">{rows}</ul>
      {analysis && analysis.span && analysis.span.first && (
        <div className="info__span">
          janela <code>{clock.fmt(analysis.span.first)}</code> → <code>{clock.fmt(analysis.span.last)}</code> {clock.zone} ({Number(analysis.span.hours || 0).toFixed(1)} h)
        </div>
      )}
      {missing.length > 0 && (
        <div className="info__gap">
          <Icon icon={AlertCircleIcon} size={15} />
          <span>
            <b>Horas ausentes no intervalo:</b> {missing.slice(0, 12).join(', ')}
            {missing.length > 12 ? ` … (+${missing.length - 12})` : ''} — carregue os arquivos horários faltantes para não ter lacunas na análise.
          </span>
        </div>
      )}
    </div>
  );
}

function NoiseBar({ noise, hideNoise, onHideNoise }) {
  const total = noise ? noise.monitoring + noise.platform : 0;
  if (!total) return null;
  return (
    <div className="noise-bar">
      <Icon icon={FilterIcon} size={16} className="muted" />
      <Switch
        checked={hideNoise}
        onChange={onHideNoise}
        label="Ocultar ruído (monitoramento/plataforma)"
        title="Oculta eventos do agente de monitoramento (ex.: Datadog) e da plataforma Azure (pg-availability, pgms_*, azuresu)"
      />
      <span className="muted">
        {fmt(total)} eventos de ruído (monitoramento: {fmt(noise.monitoring)}, plataforma: {fmt(noise.platform)}) — {hideNoise ? 'ocultos' : 'exibidos'}
      </span>
    </div>
  );
}

export default function Dashboard({
  files, orderedSelected, datasetKey, viewCache, view, analysis, hideNoise, onHideNoise, missing,
  errorPatternCount, recommendations, thresholds, onThresholds, search, analyzeSet
}) {
  const [tab, setTab] = useState('overview');
  const [highlight, setHighlight] = useState(null);   // { text, n } — destaque em Top Erros vindo das recomendações
  // Log Finder: range = { from, to } no fuso do log (clique na linha do tempo). Sobrevive à troca de aba.
  const [finder, setFinder] = useState({ text: '', level: 'ALL', range: null });
  const [errDb, setErrDb] = useState(null);   // filtro de database no Top Erros (clique em "Erros por database")

  useEffect(() => { window.scrollTo({ top: 0 }); }, [tab]);
  // Filtros de clique valem para o conjunto de logs em que foram feitos.
  useEffect(() => { setErrDb(null); setFinder((f) => (f.range ? { ...f, range: null } : f)); }, [datasetKey]);

  const goToError = (text) => { setErrDb(null); setHighlight({ text, n: Date.now() }); setTab('errors'); };
  const goToPerformance = () => setTab('performance');
  const goToWindow = (range, level) => { setFinder({ text: '', level, range }); setTab('samples'); };
  const goToDb = (db) => { setErrDb(db); setTab('errors'); };

  const critical = recommendations.some((r) => r.severity === 'CRITICAL');
  const tabs = [
    { id: 'overview', label: 'Visão Geral', icon: DashboardSquare01Icon },
    { id: 'errors', label: 'Top Erros', icon: Alert02Icon },
    { id: 'connections', label: 'Conexões', icon: Link01Icon },
    { id: 'performance', label: 'Performance', icon: Timer02Icon },
    { id: 'samples', label: 'Log Finder', icon: Search01Icon },
    { id: 'compare', label: 'Comparar', icon: GitCompareIcon },
    {
      id: 'recommendations', label: 'Recomendações', icon: BulbIcon,
      count: analysis ? recommendations.length : undefined, countTone: critical ? 'critical' : undefined
    }
  ];

  return (
    <div className="dashboard">
      {orderedSelected.length > 0 && (
        <ParseInfo files={files} orderedSelected={orderedSelected} analysis={analysis} missing={missing} />
      )}
      <NoiseBar noise={viewCache && viewCache.noise} hideNoise={hideNoise} onHideNoise={onHideNoise} />

      <nav className="tabs-row" aria-label="Seções">
        <GliderTabs items={tabs} value={tab} onChange={setTab} />
      </nav>

      {tab === 'compare' ? (
        // Comparar usa os arquivos carregados (não a seleção): fica montada fora do key do conjunto ativo.
        <div className="tab-page" role="tabpanel">
          <Compare files={files} analyzeSet={analyzeSet} hideNoise={hideNoise} />
        </div>
      ) : !analysis ? (
        <EmptyState icon={Search01Icon} title={orderedSelected.length ? 'Analisando…' : 'Nenhum log selecionado'}>
          {orderedSelected.length ? null : 'Marque ao menos um arquivo no seletor "Logs" do topo.'}
        </EmptyState>
      ) : (
        <div className="tab-page" key={datasetKey + ':' + tab} role="tabpanel">
          {tab === 'overview' && (
            <Overview analysis={analysis} dbCounts={view.dbCounts || {}} onWindow={goToWindow} onDb={goToDb} />
          )}
          {tab === 'errors' && (
            <Errors
              analysis={analysis} highlight={highlight} onHighlightDone={() => setHighlight(null)}
              dbFilter={errDb} onClearDb={() => setErrDb(null)}
            />
          )}
          {tab === 'connections' && <Connections analysis={analysis} />}
          {tab === 'performance' && <Performance analysis={analysis} />}
          {tab === 'samples' && (
            <LogFinder
              search={search} hideNoise={hideNoise} datasetKey={datasetKey} finder={finder} onFinder={setFinder}
              stats={analysis.stats}
              noiseTotal={viewCache && viewCache.noise ? viewCache.noise.monitoring + viewCache.noise.platform : 0}
            />
          )}
          {tab === 'recommendations' && (
            <Recommendations
              recommendations={recommendations}
              errorPatternCount={errorPatternCount}
              thresholds={thresholds}
              onThresholds={onThresholds}
              onGoToError={goToError}
              onGoToPerformance={goToPerformance}
            />
          )}
        </div>
      )}
    </div>
  );
}
