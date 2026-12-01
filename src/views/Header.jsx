import { useRef } from 'react';
import {
  Settings02Icon, ArrowDown01Icon, Delete02Icon, Upload04Icon, Sun03Icon, Moon02Icon, File01Icon, DatabaseIcon
} from '@hugeicons/core-free-icons';
import Icon from '../components/Icon.jsx';
import { Button, Popover, Switch } from '../components/primitives.jsx';
import { ACCEPT } from '../components/Dropzone.jsx';
import { sortedLogNames } from '../lib/files.mjs';
import { fmt } from '../lib/format.mjs';
import { DISPLAY_TZ } from '../lib/time.mjs';

function LogSelector({ files, selected, onToggle, onRemove }) {
  const names = sortedLogNames(Object.keys(files), files);
  if (!names.length) return null;
  const active = names.filter((n) => selected.includes(n)).length;
  return (
    <Popover
      trigger={({ open, toggle }) => (
        <Button variant="soft" icon={File01Icon} onClick={toggle} aria-expanded={open} title="Selecionar/combinar logs carregados">
          Logs {active}/{names.length}
          <Icon icon={ArrowDown01Icon} size={14} className={open ? 'rot-180' : ''} />
        </Button>
      )}
    >
      <div className="log-list">
        <div className="log-list__head">Logs carregados — marque para combinar na análise</div>
        {names.map((n) => {
          const meta = files[n].meta || {};
          return (
            <div key={n} className="log-list__row">
              <label className="check">
                <input type="checkbox" checked={selected.includes(n)} onChange={(e) => onToggle(n, e.target.checked)} />
                <span className="log-list__name" title={n}>{n}</span>
              </label>
              <span className="log-list__meta">{fmt(meta.count)} ev.</span>
              <button type="button" className="icon-btn icon-btn--danger" title="Remover arquivo da memória" aria-label={`Remover ${n}`} onClick={() => onRemove(n)}>
                <Icon icon={Delete02Icon} size={15} />
              </button>
            </div>
          );
        })}
      </div>
    </Popover>
  );
}

// Fuso de exibição: São Luís (UTC−03:00) por padrão; o interruptor troca para UTC.
function TimeZoneSwitch({ clock, utcTime, onUtcTime }) {
  if (!clock) return null;
  const title = clock.available
    ? `Horários de gráficos e tabelas em ${clock.utc ? 'UTC' : DISPLAY_TZ.name + ' (UTC−03:00)'}. Ligue para ver em UTC (como o Azure grava). As linhas cruas do log continuam como gravadas.`
    : `O log usa o fuso "${clock.zone}", que não sei converter: os horários aparecem como gravados.`;
  return (
    <div className="tz-switch" title={title}>
      <Switch checked={utcTime && clock.available} onChange={(v) => clock.available && onUtcTime(v)} label="UTC" />
      <span className="pill mono">{clock.zone}</span>
    </div>
  );
}

export default function Header({
  files, selected, onToggleFile, onRemoveFile, onAddFiles, prefix, onPrefix, maskOn, onMask, dark, onDark,
  utcTime, onUtcTime, clock
}) {
  const inputRef = useRef(null);
  const hasFiles = Object.keys(files).length > 0;

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand__mark"><Icon icon={DatabaseIcon} size={18} strokeWidth={2} /></span>
        <div className="brand__text">
          <strong>PostgreSQL Log Analyzer</strong>
          <span>Azure Flexible Server · offline</span>
        </div>
      </div>

      <div className="topbar__actions">
        <LogSelector files={files} selected={selected} onToggle={onToggleFile} onRemove={onRemoveFile} />

        <Popover
          trigger={({ open, toggle }) => (
            <Button variant="ghost" icon={Settings02Icon} onClick={toggle} aria-expanded={open} title="Opções avançadas de leitura">
              Avançado
            </Button>
          )}
        >
          <div className="adv">
            <label htmlFor="prefixInput" className="field-label">
              log_line_prefix <span className="muted">(vazio = auto-detecção; Azure usa <code>%t-%c-</code>)</span>
            </label>
            <input
              id="prefixInput"
              className="input mono"
              placeholder="auto (Azure: %t-%c-)"
              value={prefix}
              onChange={(e) => onPrefix(e.target.value)}
              title="log_line_prefix do servidor. Vale para os próximos arquivos carregados."
            />
            <p className="hint">
              Vale para os próximos arquivos carregados. CSV do Log Analytics, JSON e NDJSON também são aceitos:
              o formato é detectado automaticamente.
            </p>
          </div>
        </Popover>

        <TimeZoneSwitch clock={clock} utcTime={utcTime} onUtcTime={onUtcTime} />

        <Switch
          checked={maskOn}
          onChange={onMask}
          label="Mascarar dados"
          title="Pseudonimiza usuários, databases, apps, hosts e objetos; oculta IPs, e-mails, literais SQL e valores de chave na tela e nos CSVs"
        />

        <button
          type="button"
          className="icon-btn"
          onClick={() => onDark(!dark)}
          title={dark ? 'Tema claro' : 'Tema escuro'}
          aria-label={dark ? 'Ativar tema claro' : 'Ativar tema escuro'}
        >
          <Icon icon={dark ? Sun03Icon : Moon02Icon} size={18} />
        </button>

        {hasFiles && (
          <>
            <Button variant="primary" icon={Upload04Icon} onClick={() => inputRef.current.click()}>
              Adicionar logs
            </Button>
            <input
              ref={inputRef}
              type="file"
              accept={ACCEPT}
              multiple
              hidden
              onChange={(e) => {
                const list = Array.from(e.target.files || []);
                e.target.value = '';   // permite recarregar o mesmo arquivo
                if (list.length) onAddFiles(list);
              }}
            />
          </>
        )}
      </div>
    </header>
  );
}
