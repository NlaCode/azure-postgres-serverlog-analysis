// Peças pequenas e reutilizáveis da UI. Todo texto vindo do log entra como filho de texto do React
// (escapado automaticamente) — nunca via dangerouslySetInnerHTML.
import { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import { useMask } from '../context.js';

export function Button({ variant = 'ghost', size = 'md', icon, children, className = '', ...rest }) {
  return (
    <button type="button" className={`btn btn--${variant} btn--${size} ${className}`.trim()} {...rest}>
      {icon && <Icon icon={icon} size={size === 'sm' ? 14 : 16} />}
      {children !== undefined && children !== null && <span>{children}</span>}
    </button>
  );
}

export function Switch({ checked, onChange, label, title, id }) {
  return (
    <label className="switch" title={title}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        className="switch__track"
        data-on={checked ? '' : undefined}
        onClick={() => onChange(!checked)}
      >
        <span className="switch__knob" />
      </button>
      {label && <span className="switch__label">{label}</span>}
    </label>
  );
}

export function Badge({ tone = 'neutral', children, title }) {
  return <span className={`badge badge--${tone}`} title={title}>{children}</span>;
}

export function NoiseBadge({ kind }) {
  if (!kind) return null;
  return (
    <span className="noise-badge" title="Evento de ruído (monitoramento/plataforma)">
      {kind === 'platform' ? 'plataforma' : 'monitoramento'}
    </span>
  );
}

export function Panel({ title, icon, tone, subtitle, count, actions, children, className = '', bodyClassName = '' }) {
  return (
    <section className={`panel ${className}`.trim()}>
      {(title || actions) && (
        <header className="panel__head">
          <div className="panel__title-wrap">
            <h3 className="panel__title">
              {icon && <span className="panel__icon" data-tone={tone || undefined}><Icon icon={icon} size={16} /></span>}
              <span>{title}</span>
              {count !== undefined && count !== null && <span className="pill">{count}</span>}
            </h3>
            {subtitle && <p className="panel__subtitle">{subtitle}</p>}
          </div>
          {actions && <div className="panel__actions">{actions}</div>}
        </header>
      )}
      <div className={`panel__body ${bodyClassName}`.trim()}>{children}</div>
    </section>
  );
}

export function EmptyRow({ cols, children }) {
  return (
    <tr className="empty-row">
      <td colSpan={cols}>{children}</td>
    </tr>
  );
}

export function EmptyState({ icon, title, children }) {
  return (
    <div className="empty-state">
      {icon && <span className="empty-state__icon"><Icon icon={icon} size={22} /></span>}
      {title && <strong>{title}</strong>}
      {children && <p>{children}</p>}
    </div>
  );
}

// Query com resumo em uma linha e texto completo expansível (ambos pela máscara).
export function QueryCell({ query }) {
  const mask = useMask();
  if (!query) return <td className="mono muted">—</td>;
  return (
    <td className="mono">
      <details className="query">
        <summary className="query__summary">{mask.shown(String(query).replace(/\s+/g, ' '))}</summary>
        <pre className="query__full">{mask.shown(query)}</pre>
      </details>
    </td>
  );
}

// Popover ancorado no gatilho; fecha com clique fora ou Escape.
export function Popover({ trigger, children, align = 'end', placement = 'bottom', className = '' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={`popover ${className}`.trim()} ref={ref}>
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div className="popover__panel" data-align={align} data-placement={placement} role="dialog">
          {typeof children === 'function' ? children({ close: () => setOpen(false) }) : children}
        </div>
      )}
    </div>
  );
}

export function KpiGrid({ children }) {
  return <div className="kpi-grid">{children}</div>;
}
