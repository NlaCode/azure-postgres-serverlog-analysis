// Cobertura do log (Visão geral): o que aparece no log e, para o que falta, o parâmetro e o comando `az` para ligar.
// Só mostra o comando; nunca altera o servidor.
import { CheckmarkCircle02Icon, AlertCircleIcon, Copy01Icon, Radar01Icon } from '@hugeicons/core-free-icons';
import Icon from '../../components/Icon.jsx';
import { Button, Panel } from '../../components/primitives.jsx';
import { useToast } from '../../components/Toaster.jsx';
import { azParamCommand, coverageOf } from '../../lib/coverage.mjs';

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // file:// sem Clipboard API: cópia via seleção temporária
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
}

function MissingItem({ item }) {
  const toast = useToast();
  const cmd = azParamCommand(item.param, item.value);
  const copy = async () => {
    const ok = await copyText(cmd);
    toast(ok
      ? { tone: 'success', title: 'Comando copiado', message: 'Troque <resource-group> e <servidor> antes de rodar.' }
      : { tone: 'error', title: 'Não foi possível copiar', message: 'Selecione o comando e copie manualmente.' });
  };
  return (
    <details className="cov__missing">
      <summary>
        <Icon icon={AlertCircleIcon} size={15} />
        <span><b>{item.label}</b> — sem eventos no log: métrica indisponível (o parâmetro pode estar desligado)</span>
      </summary>
      <div className="cov__body">
        <p className="hint">
          Alimenta: {item.feeds}. Parâmetro <code>{item.param}</code> = <code>{item.value}</code>
          {item.note ? ` (${item.note})` : ''}. Revise antes de aplicar: aumenta o volume de log.
        </p>
        <div className="cov__cmd">
          <code>{cmd}</code>
          <Button size="sm" variant="soft" icon={Copy01Icon} onClick={copy}>Copiar</Button>
        </div>
      </div>
    </details>
  );
}

export default function LogCoverage({ logSettings }) {
  const items = coverageOf(logSettings);
  if (!items) return null;
  const missing = items.filter((i) => !i.present);
  return (
    <Panel
      icon={Radar01Icon}
      tone={missing.length ? 'orange' : 'green'}
      title="Cobertura do log"
      subtitle={missing.length
        ? `${missing.length} tipo(s) de evento não aparecem no log: sem eles a métrica fica indisponível, não zerada`
        : 'Todos os tipos de evento usados pelo dashboard aparecem no log'}
    >
      <div className="cov__chips">
        {items.map((i) => (
          <span key={i.key} className="cov__chip" data-ok={i.present ? '' : undefined} title={i.param}>
            <Icon icon={i.present ? CheckmarkCircle02Icon : AlertCircleIcon} size={14} /> {i.label}
          </span>
        ))}
      </div>
      {missing.length > 0 && <div className="cov__list">{missing.map((i) => <MissingItem key={i.key} item={i} />)}</div>}
    </Panel>
  );
}
