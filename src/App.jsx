// Estado global da UI: arquivos carregados (metadados — as linhas ficam no worker), seleção, análise ativa,
// máscara, ruído, tema e aba. Toda análise roda na engine (js/pglog-engine.js); aqui só chegam resultados prontos.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createEngineClient } from './lib/engine-client.mjs';
import { createMasker } from './lib/mask.mjs';
import { sortedLogNames, missingHours } from './lib/files.mjs';
import { SEVERITY_ORDER } from './lib/sorting.mjs';
import { storeGet, storeSet, loadThresholds, saveThresholds } from './lib/storage.mjs';
import { makeClock } from './lib/time.mjs';
import { ClockContext, MaskContext, ThemeContext } from './context.js';
import { useToast } from './components/Toaster.jsx';
import ProgressOverlay from './components/ProgressOverlay.jsx';
import Header from './views/Header.jsx';
import Welcome from './views/Welcome.jsx';
import Dashboard from './views/Dashboard.jsx';

const Core = window.PgLogCore;
const engine = createEngineClient({ Core, Structured: window.PgLogStructured, Engine: window.PgLogEngine });
const masker = createMasker(Core.maskText);
const CHUNK_SIZE = 16 * 1024 * 1024;   // 16 MB por pedaço

function initialDark() {
  const saved = storeGet('pgtheme');
  if (saved) return saved === 'dark';
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

export default function App() {
  const toast = useToast();

  // Preferências (localStorage; só a escolha liga/desliga, nunca dado do log)
  const [dark, setDark] = useState(initialDark);
  const [maskOn, setMaskOn] = useState(() => storeGet('pgmask') === '1');
  const [hideNoise, setHideNoise] = useState(() => storeGet('pgnoise') !== '0');
  const [prefix, setPrefix] = useState(() => storeGet('pgprefix') || '');
  const [thresholds, setThresholds] = useState(loadThresholds);
  const [utcTime, setUtcTime] = useState(() => storeGet('pgtz') === 'utc');   // padrão: São Luís (UTC−03:00)

  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }, [dark]);

  const changeDark = (v) => { setDark(v); storeSet('pgtheme', v ? 'dark' : 'light'); };
  const changeMask = (v) => { setMaskOn(v); storeSet('pgmask', v ? '1' : '0'); };
  const changeNoise = (v) => { setHideNoise(v); storeSet('pgnoise', v ? '1' : '0'); };
  const changePrefix = (v) => { setPrefix(v); storeSet('pgprefix', v); };
  const changeThresholds = (obj) => { setThresholds(obj); saveThresholds(obj); };
  const changeUtcTime = (v) => { setUtcTime(v); storeSet('pgtz', v ? 'utc' : 'saoluis'); };

  // Arquivos: name → { id, meta }. Arquivo novo entra selecionado uma vez; recarregar o mesmo nome substitui.
  const [files, setFiles] = useState({});
  const [selected, setSelected] = useState([]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const knownRef = useRef(new Set());
  const nextFileId = useRef(1);
  const [busy, setBusy] = useState(null);   // { label, pct? }

  const loadFiles = useCallback(async (list) => {
    const added = {};
    for (const file of list) {
      const label = `Lendo ${file.name} (${Math.round(file.size / 1048576)} MB)…`;
      setBusy({ label, pct: 0 });
      const fileId = 'f' + (nextFileId.current++);
      try {
        const r = await engine.request(
          { cmd: 'load', fileId, file, prefix, chunkSize: CHUNK_SIZE },
          (pct) => setBusy({ label, pct })
        );
        const old = added[file.name] || filesRef.current[file.name];
        if (old) engine.request({ cmd: 'unload', fileId: old.id }).catch(() => {});
        added[file.name] = { id: fileId, meta: r.meta };
      } catch (err) {
        toast({ tone: 'error', title: `Erro ao ler "${file.name}"`, message: (err && err.message) || 'erro desconhecido' });
      }
    }
    setBusy(null);
    const names = Object.keys(added);
    if (!names.length) return false;
    setFiles((prev) => ({ ...prev, ...added }));
    setSelected((prev) => {
      const next = prev.slice();
      names.forEach((n) => {
        if (knownRef.current.has(n)) return;
        knownRef.current.add(n);
        if (!next.includes(n)) next.push(n);
      });
      return next;
    });
    return true;
  }, [prefix, toast]);

  const removeFile = useCallback((name) => {
    const f = filesRef.current[name];
    if (f) engine.request({ cmd: 'unload', fileId: f.id }).catch(() => {});
    knownRef.current.delete(name);
    setFiles((prev) => { const n = { ...prev }; delete n[name]; return n; });
    setSelected((prev) => prev.filter((x) => x !== name));
  }, []);

  const toggleSelected = useCallback((name, on) => {
    setSelected((prev) => (on ? (prev.includes(name) ? prev : prev.concat(name)) : prev.filter((x) => x !== name)));
  }, []);

  // Análise do conjunto selecionado: { all, clean|null, noise }. O toggle de ruído só alterna entre as duas.
  const orderedSelected = useMemo(
    () => sortedLogNames(selected.filter((n) => files[n]), files),
    [selected, files]
  );
  const idsKey = orderedSelected.map((n) => files[n].id).join(',');
  const [viewCache, setViewCache] = useState(null);
  const analyzeToken = useRef(0);

  useEffect(() => {
    const ids = idsKey ? idsKey.split(',') : [];
    const token = ++analyzeToken.current;
    if (!ids.length) { setViewCache(null); return; }
    setBusy({ label: 'Analisando…' });
    engine.request({ cmd: 'analyze', fileIds: ids }).then((r) => {
      if (token !== analyzeToken.current) return;   // seleção mudou enquanto analisava
      setViewCache({ all: r.all, clean: r.clean || null, noise: r.noise });
    }, (err) => {
      if (token === analyzeToken.current) toast({ tone: 'error', title: 'Erro ao analisar os logs', message: (err && err.message) || 'erro desconhecido' });
    }).then(() => {
      if (token === analyzeToken.current) setBusy(null);
    });
  }, [idsKey, toast]);

  const view = viewCache ? ((hideNoise && viewCache.clean) ? viewCache.clean : viewCache.all) : null;
  const analysis = view ? view.analysis : null;
  const analysisAll = viewCache ? viewCache.all.analysis : null;

  // Botão "Ver no Top Erros" respeita o toggle; as regras usam a análise completa (algumas precisam ver o ruído).
  const errorPatternCount = useMemo(
    () => (analysis ? Core.makeErrorPatternCount(analysis.errorGroups, { includeNoise: !hideNoise }) : () => 0),
    [analysis, hideNoise]
  );
  const ruleErrorCount = useMemo(
    () => (analysisAll ? Core.makeErrorPatternCount(analysisAll.errorGroups) : () => 0),
    [analysisAll]
  );
  const recommendations = useMemo(() => {
    if (!analysisAll) return [];
    const fired = window.evaluateRecommendations(analysisAll, ruleErrorCount, thresholds) || [];
    return fired.slice().sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  }, [analysisAll, ruleErrorCount, thresholds]);

  const missing = useMemo(() => missingHours(orderedSelected), [orderedSelected]);

  const search = useCallback(
    (params) => engine.request({ cmd: 'search', fileIds: idsKey ? idsKey.split(',') : [], ...params }),
    [idsKey]
  );

  // Análise de um conjunto avulso de arquivos (aba Comparar); não mexe na seleção nem na análise ativa.
  const analyzeSet = useCallback((names) => {
    const ordered = sortedLogNames(names.filter((n) => filesRef.current[n]), filesRef.current);
    return engine.request({ cmd: 'analyze', fileIds: ordered.map((n) => filesRef.current[n].id) });
  }, []);

  const mask = useMemo(() => masker.bind(maskOn), [maskOn]);
  const theme = useMemo(() => ({ dark }), [dark]);
  const spanTz = analysisAll && analysisAll.span ? analysisAll.span.tz || '' : '';
  const clock = useMemo(() => makeClock({ logTz: spanTz, utc: utcTime }), [spanTz, utcTime]);

  // Arrastar arquivos para qualquer lugar da página (depois do 1º carregamento).
  const [dragOver, setDragOver] = useState(false);
  const hasFiles = Object.keys(files).length > 0;
  const dragProps = hasFiles ? {
    onDragOver: (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      setDragOver(true);
    },
    onDrop: (e) => {
      e.preventDefault();
      setDragOver(false);
      const list = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (list.length) loadFiles(list);
    }
  } : {};

  return (
    <ThemeContext.Provider value={theme}>
      <ClockContext.Provider value={clock}>
      <MaskContext.Provider value={mask}>
        <div className="app" {...dragProps}>
          <Header
            files={files}
            selected={selected}
            onToggleFile={toggleSelected}
            onRemoveFile={removeFile}
            onAddFiles={loadFiles}
            prefix={prefix}
            onPrefix={changePrefix}
            maskOn={maskOn}
            onMask={changeMask}
            dark={dark}
            onDark={changeDark}
            utcTime={utcTime}
            onUtcTime={changeUtcTime}
            clock={hasFiles && analysisAll ? clock : null}
          />
          <main className="main">
            {hasFiles ? (
              <Dashboard
                files={files}
                orderedSelected={orderedSelected}
                datasetKey={idsKey}
                viewCache={viewCache}
                view={view}
                analysis={analysis}
                hideNoise={hideNoise}
                onHideNoise={changeNoise}
                missing={missing}
                errorPatternCount={errorPatternCount}
                recommendations={recommendations}
                thresholds={thresholds}
                onThresholds={changeThresholds}
                search={search}
                analyzeSet={analyzeSet}
              />
            ) : (
              <Welcome
                onLoad={loadFiles}
                prefix={prefix}
                onPrefix={changePrefix}
                maskOn={maskOn}
                onMask={changeMask}
                hideNoise={hideNoise}
                onHideNoise={changeNoise}
              />
            )}
          </main>
          <ProgressOverlay busy={busy} />
          {dragOver && (
            <div className="drop-overlay" onDragLeave={() => setDragOver(false)}>
              <div className="drop-overlay__card">Solte para adicionar os arquivos à análise</div>
            </div>
          )}
        </div>
      </MaskContext.Provider>
      </ClockContext.Provider>
    </ThemeContext.Provider>
  );
}
