// Cartões do "DBA Virtual" (recommendations.js) + painel de thresholds.
// Recomendações usam a análise completa; título/descrição são texto fixo das regras, evidências são dado de log (máscara).
import { useLayoutEffect, useRef, useState } from 'react';
import {
  BulbIcon, Settings02Icon, Search01Icon, Timer02Icon, Book02Icon, LinkSquare02Icon, ArrowDown01Icon, CheckmarkCircle02Icon,
  HelpCircleIcon, McpServerIcon, UserGroupIcon
} from '@hugeicons/core-free-icons';
import SpotlightCard from '../../components/SpotlightCard/SpotlightCard.jsx';
import Icon from '../../components/Icon.jsx';
import { Button, EmptyState, Panel, Popover } from '../../components/primitives.jsx';
import { useMask } from '../../context.js';
import { hostOf } from '../../lib/format.mjs';

const SEV_LABEL = { CRITICAL: 'Crítico', WARNING: 'Atenção', INFO: 'Info' };
const SPOT = { CRITICAL: 'rgba(239,68,68,0.14)', WARNING: 'rgba(245,158,11,0.14)', INFO: 'rgba(99,102,241,0.14)' };

function ThresholdInput({ def, value, onCommit }) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const v = parseFloat(draft);
    onCommit(Number.isNaN(v) ? def.value : v);
    if (Number.isNaN(v)) setDraft(String(def.value));
  };
  return (
    <input
      type="number"
      min="0"
      className="input input--num"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
    />
  );
}

function Thresholds({ thresholds, onThresholds }) {
  const defs = window.RECOMMENDATION_THRESHOLDS;
  const [rev, setRev] = useState(0);   // remonta os inputs ao restaurar padrões
  const changed = Object.keys(thresholds).length;

  const commit = (key, v) => {
    const next = { ...thresholds };
    if (v === defs[key].value) delete next[key]; else next[key] = v;
    onThresholds(next);
  };

  return (
    <details className="thresholds">
      <summary>
        <Icon icon={Settings02Icon} size={16} />
        <span>Ajustar thresholds das regras</span>
        {changed > 0 && <span className="pill">{changed} alterado(s)</span>}
        <Icon icon={ArrowDown01Icon} size={14} className="chev" />
      </summary>
      <div className="thresholds__grid" key={rev}>
        {Object.keys(defs).map((key) => (
          <label key={key} className="thresholds__item">
            <span>{defs[key].label}</span>
            <ThresholdInput def={defs[key]} value={key in thresholds ? thresholds[key] : defs[key].value} onCommit={(v) => commit(key, v)} />
          </label>
        ))}
      </div>
      <div className="thresholds__foot">
        <Button size="sm" variant="soft" onClick={() => { onThresholds({}); setRev((r) => r + 1); }} disabled={!changed}>
          Restaurar padrões
        </Button>
      </div>
    </details>
  );
}

// Tipos de referência (recommendations.js: kind ausente = 'doc').
const REF_KINDS = [
  ['doc', 'Documentação', Book02Icon],
  ['mcp', 'Servidores MCP', McpServerIcon],
  ['forum', 'Fóruns e comunidade', UserGroupIcon]
];

function RefGroup({ label, icon, refs }) {
  return (
    <div className="refs__group">
      <div className="refs__head"><Icon icon={icon} size={14} /> {label}</div>
      {refs.map((r) => (
        <a key={r.url} className="refs__item" href={r.url} target="_blank" rel="noopener noreferrer">
          <Icon icon={LinkSquare02Icon} size={15} className="muted" />
          <span>
            {r.title}
            <small>{hostOf(r.url)}</small>
          </span>
        </a>
      ))}
    </div>
  );
}

function RefList({ refs }) {
  return (
    <div className="refs">
      {REF_KINDS.map(([kind, label, icon]) => {
        const list = refs.filter((r) => (r.kind || 'doc') === kind);
        return list.length ? <RefGroup key={kind} label={label} icon={icon} refs={list} /> : null;
      })}
    </div>
  );
}

function References({ refs }) {
  if (!refs || !refs.length) return null;
  if (refs.length === 1) {
    return (
      <a className="link" href={refs[0].url} target="_blank" rel="noopener noreferrer">
        <Icon icon={Book02Icon} size={15} /> Ver referência
      </a>
    );
  }
  return (
    <Popover
      align="start"
      placement="top"
      trigger={({ open, toggle }) => (
        <button type="button" className="link" onClick={toggle} aria-expanded={open}>
          <Icon icon={Book02Icon} size={15} /> Ver referências ({refs.length})
        </button>
      )}
    >
      <RefList refs={refs} />
    </Popover>
  );
}

// Documentação, MCP e fóruns gerais (recommendations.js → RECOMMENDATION_RESOURCES), independentes do log.
function Resources() {
  const res = window.RECOMMENDATION_RESOURCES;
  if (!res) return null;
  return (
    <Panel
      icon={HelpCircleIcon}
      tone="blue"
      title="Onde buscar ajuda"
      subtitle="Azure Database for PostgreSQL Flexible Server: documentação, servidores MCP e fóruns. Não cole trechos de log em fóruns: eles têm IPs, usuários e queries."
    >
      <div className="resources">
        {REF_KINDS.map(([kind, label, icon]) => (res[kind] && res[kind].length
          ? <div key={kind} className="refs"><RefGroup label={label} icon={icon} refs={res[kind]} /></div>
          : null))}
      </div>
    </Panel>
  );
}

// Colunas independentes (masonry): cada cartão mantém a própria altura em vez de esticar até o maior da linha.
// Distribuição em rodízio (i % colunas) preserva a ordem de severidade da esquerda para a direita.
const MIN_COL = 300;
const GAP = 14;

function Masonry({ children }) {
  const ref = useRef(null);
  const [cols, setCols] = useState(3);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setCols(Math.max(1, Math.floor((el.clientWidth + GAP) / (MIN_COL + GAP))));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const items = Array.isArray(children) ? children : [children];
  const columns = Array.from({ length: cols }, () => []);
  items.forEach((child, i) => columns[i % cols].push(child));

  return (
    <div className="masonry" ref={ref} style={{ gap: GAP }}>
      {columns.map((col, i) => (
        <div key={i} className="masonry__col" style={{ gap: GAP }}>{col}</div>
      ))}
    </div>
  );
}

// Descrição limitada a 4 linhas, com "Ler mais" só quando o texto passa disso.
function Description({ text }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return undefined;
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open]);

  return (
    <div>
      <p ref={ref} className="rec__desc" data-open={open ? '' : undefined}>{text}</p>
      {(overflows || open) && (
        <button type="button" className="rec__more" onClick={() => setOpen((o) => !o)}>
          {open ? 'Mostrar menos' : 'Ler mais'}
        </button>
      )}
    </div>
  );
}

function RecCard({ rule, errorPatternCount, onGoToError, onGoToPerformance }) {
  const mask = useMask();
  const evidence = rule.evidence || [];
  const pattern = (rule.patterns || []).find((p) => errorPatternCount(p) > 0);
  return (
    <SpotlightCard className="rec" data-sev={rule.severity} spotlightColor={SPOT[rule.severity]}>
      <div className="rec__head">
        <h4 className="rec__title">{rule.title}</h4>
        <span className="rec__sev" data-sev={rule.severity}>{SEV_LABEL[rule.severity] || rule.severity}</span>
      </div>
      <Description text={rule.description} />
      {evidence.length > 0 && (
        <ul className="rec__evidence">
          {evidence.map((item, i) => <li key={i}>{mask.shown(item)}</li>)}
        </ul>
      )}
      <div className="rec__actions">
        <References refs={rule.references} />
        <span className="spacer" />
        {pattern && (
          <Button size="sm" variant="soft" icon={Search01Icon} onClick={() => onGoToError(pattern)}>Ver no Top Erros</Button>
        )}
        {rule.goto === 'performance' && (
          <Button size="sm" variant="soft" icon={Timer02Icon} onClick={onGoToPerformance}>Ver em Performance</Button>
        )}
      </div>
    </SpotlightCard>
  );
}

export default function Recommendations({
  recommendations, errorPatternCount, thresholds, onThresholds, onGoToError, onGoToPerformance
}) {
  const counts = { CRITICAL: 0, WARNING: 0, INFO: 0 };
  recommendations.forEach((r) => { counts[r.severity] = (counts[r.severity] || 0) + 1; });

  return (
    <div className="stack">
      <Panel
        icon={BulbIcon}
        tone="orange"
        title="Recomendações ativas"
        count={recommendations.length}
        subtitle="Ações sugeridas pelo DBA Virtual a partir das anomalias dos logs selecionados (sempre com o ruído incluído)"
        actions={
          <div className="sev-summary">
            {counts.CRITICAL > 0 && <span data-sev="CRITICAL">{counts.CRITICAL} crítica(s)</span>}
            {counts.WARNING > 0 && <span data-sev="WARNING">{counts.WARNING} atenção</span>}
            {counts.INFO > 0 && <span data-sev="INFO">{counts.INFO} info</span>}
          </div>
        }
      >
        <Thresholds thresholds={thresholds} onThresholds={onThresholds} />
      </Panel>

      {recommendations.length === 0 ? (
        <EmptyState icon={CheckmarkCircle02Icon} title="Nenhuma anomalia grave detectada">
          O servidor parece saudável nos logs selecionados.
        </EmptyState>
      ) : (
        <Masonry>
          {recommendations.map((rule) => (
            <RecCard
              key={rule.id}
              rule={rule}
              errorPatternCount={errorPatternCount}
              onGoToError={onGoToError}
              onGoToPerformance={onGoToPerformance}
            />
          ))}
        </Masonry>
      )}

      <Resources />
    </div>
  );
}
