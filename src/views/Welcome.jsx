// Tela inicial: assistente de carga em 4 passos (Stepper do React Bits).
import { useState } from 'react';
import {
  File01Icon, Delete02Icon, SecurityLockIcon, Settings02Icon, FolderOpenIcon, Analytics01Icon, CheckmarkCircle02Icon
} from '@hugeicons/core-free-icons';
import Stepper, { Step } from '../components/Stepper/Stepper.jsx';
import Dropzone from '../components/Dropzone.jsx';
import Icon from '../components/Icon.jsx';
import { Switch } from '../components/primitives.jsx';
import { useTheme } from '../context.js';
import { fmtSize } from '../lib/format.mjs';
import { sortedLogNames, missingHours } from '../lib/files.mjs';

const ACCENT = { light: '#4f46e5', dark: '#818cf8' };

function kindOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (ext === 'csv') return 'CSV';
  if (ext === 'json' || ext === 'ndjson') return ext.toUpperCase();
  return 'Texto';
}

export default function Welcome({ onLoad, prefix, onPrefix, maskOn, onMask, hideNoise, onHideNoise }) {
  const { dark } = useTheme();
  const [step, setStep] = useState(1);
  const [pending, setPending] = useState([]);   // File[] (sem nomes repetidos: o último vence)

  const addFiles = (list) => {
    setPending((prev) => {
      const byName = new Map(prev.map((f) => [f.name, f]));
      list.forEach((f) => byName.set(f.name, f));
      return Array.from(byName.values());
    });
  };
  const removePending = (name) => setPending((prev) => prev.filter((f) => f.name !== name));

  const names = sortedLogNames(pending.map((f) => f.name), {});
  const byName = new Map(pending.map((f) => [f.name, f]));
  const totalSize = pending.reduce((s, f) => s + f.size, 0);
  const gaps = missingHours(names);

  const start = async () => {
    setStep(5);
    const ok = await onLoad(pending);
    if (!ok) setStep(4);   // nenhum arquivo lido: volta para a revisão (o erro aparece no aviso)
  };

  return (
    <div className="welcome">
      <div className="welcome__intro">
        <span className="eyebrow"><Icon icon={SecurityLockIcon} size={14} /> 100% local · nenhum dado sai da máquina</span>
        <h1>Raio-X dos logs do seu PostgreSQL</h1>
        <p>
          Carregue os logs do Azure Database for PostgreSQL Flexible Server e veja erros agrupados, conexões,
          queries lentas, checkpoints, crashes e recomendações do DBA Virtual — tudo processado no navegador.
        </p>
      </div>

      <Stepper
        step={step}
        onStepChange={setStep}
        onFinalStepCompleted={start}
        theme={dark ? 'dark' : 'light'}
        accentColor={dark ? ACCENT.dark : ACCENT.light}
        width={680}
        linear
        backButtonText="Voltar"
        nextButtonText="Continuar"
        completeButtonText="Analisar"
        nextButtonProps={{ disabled: step === 1 && pending.length === 0 }}
        completedContent={
          <div className="wizard-done">
            <span className="spinner" aria-hidden="true" />
            <strong>Lendo e analisando {pending.length} arquivo(s)…</strong>
            <span className="muted">Arquivos grandes são lidos em pedaços de 16 MB num Web Worker.</span>
          </div>
        }
      >
        <Step title="Arquivos" icon={<Icon icon={FolderOpenIcon} size={14} />}>
          <div className="wizard-step">
            <h3>Quais logs vamos analisar?</h3>
            <p className="muted">
              Arquivos horários do Azure (<code>postgresql_YYYY_MM_DD_HH_00_00.txt</code>) são ordenados pelo horário
              e o dashboard avisa quando faltam horas no intervalo.
            </p>
            <Dropzone onFiles={addFiles} compact={pending.length > 0} />
            {pending.length > 0 && (
              <ul className="file-list">
                {names.map((n) => (
                  <li key={n}>
                    <Icon icon={File01Icon} size={16} className="muted" />
                    <span className="file-list__name" title={n}>{n}</span>
                    <span className="tag">{kindOf(n)}</span>
                    <span className="file-list__size">{fmtSize(byName.get(n).size)}</span>
                    <button type="button" className="icon-btn icon-btn--danger" aria-label={`Remover ${n}`} onClick={() => removePending(n)}>
                      <Icon icon={Delete02Icon} size={15} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Step>

        <Step title="Formato" icon={<Icon icon={Settings02Icon} size={14} />}>
          <div className="wizard-step">
            <h3>Como as linhas começam?</h3>
            <p className="muted">
              Deixe vazio para auto-detecção — o padrão do Azure (<code>%t-%c-</code>) é reconhecido sozinho.
              Informe o <code>log_line_prefix</code> só se o servidor usa um prefixo customizado.
            </p>
            <label htmlFor="wizPrefix" className="field-label">log_line_prefix</label>
            <input
              id="wizPrefix"
              className="input mono"
              placeholder="auto (Azure: %t-%c-)"
              value={prefix}
              onChange={(e) => onPrefix(e.target.value)}
            />
            <div className="chips">
              <span className="tag">Texto .log / .txt</span>
              <span className="tag">CSV do Log Analytics</span>
              <span className="tag">JSON / NDJSON</span>
            </div>
          </div>
        </Step>

        <Step title="Privacidade" icon={<Icon icon={SecurityLockIcon} size={14} />}>
          <div className="wizard-step">
            <h3>Antes de compartilhar prints ou CSVs</h3>
            <div className="option">
              <Switch checked={maskOn} onChange={onMask} label="Mascarar dados" />
              <p className="muted">
                Usuário → <code>user1</code>, database → <code>db1</code>, app → <code>app1</code>, host → <code>host1</code>,
                tabela → <code>obj1</code>; IPs, e-mails, literais SQL e valores de chave ocultos em todas as abas e exports.
              </p>
            </div>
            <div className="option">
              <Switch checked={hideNoise} onChange={onHideNoise} label="Ocultar ruído de monitoramento e plataforma" />
              <p className="muted">
                Datadog, <code>pg-availability</code>, <code>pgms_*</code>, <code>azuresu</code>… saem dos KPIs, gráficos e tabelas.
                As recomendações sempre usam a análise completa.
              </p>
            </div>
          </div>
        </Step>

        <Step title="Revisão" icon={<Icon icon={Analytics01Icon} size={14} />}>
          <div className="wizard-step">
            <h3>Tudo pronto</h3>
            <dl className="summary">
              <dt>Arquivos</dt>
              <dd>{pending.length} · {fmtSize(totalSize)}</dd>
              <dt>Prefixo</dt>
              <dd className="mono">{prefix || 'auto-detecção'}</dd>
              <dt>Máscara</dt>
              <dd>{maskOn ? 'ligada' : 'desligada'}</dd>
              <dt>Ruído</dt>
              <dd>{hideNoise ? 'oculto' : 'exibido'}</dd>
            </dl>
            {gaps.length > 0 ? (
              <p className="note note--warn">
                Faltam {gaps.length} hora(s) no intervalo ({gaps.slice(0, 4).join(', ')}{gaps.length > 4 ? '…' : ''}).
                A análise funciona, mas terá lacunas.
              </p>
            ) : (
              <p className="note"><Icon icon={CheckmarkCircle02Icon} size={15} /> Processamento local, num Web Worker, sem rede.</p>
            )}
          </div>
        </Step>
      </Stepper>
    </div>
  );
}
