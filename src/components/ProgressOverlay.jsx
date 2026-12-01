// Overlay de progresso (leitura em pedaços e análise no worker).
export default function ProgressOverlay({ busy }) {
  if (!busy) return null;
  const pct = typeof busy.pct === 'number' ? Math.max(0, Math.min(100, Math.round(busy.pct))) : null;
  return (
    <div className="overlay" role="alertdialog" aria-busy="true" aria-label={busy.label}>
      <div className="overlay__card">
        <span className="spinner" aria-hidden="true" />
        <strong className="overlay__label">{busy.label}</strong>
        {pct !== null && (
          <>
            <div className="progress"><div className="progress__bar" style={{ width: pct + '%' }} /></div>
            <span className="overlay__pct">{pct}%</span>
          </>
        )}
      </div>
    </div>
  );
}
