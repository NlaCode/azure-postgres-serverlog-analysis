// CountUp — número que anima do valor anterior até o novo (no estilo do React Bits, sem dependências).
// Escreve direto no DOM a cada frame (sem re-render do React); respeita prefers-reduced-motion.
import { useEffect, useRef } from 'react';

const format = (n, decimals) =>
  Number(n).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

export default function CountUp({ value, decimals = 0, duration = 700, className = '' }) {
  const ref = useRef(null);
  const fromRef = useRef(0);

  useEffect(() => {
    const el = ref.current;
    const to = Number(value);
    if (!el) return undefined;
    if (value === null || value === undefined || Number.isNaN(to)) {
      el.textContent = '—';
      return undefined;
    }
    const from = fromRef.current;
    fromRef.current = to;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || from === to) {
      el.textContent = format(to, decimals);
      return undefined;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);   // easeOutExpo
      el.textContent = format(from + (to - from) * eased, decimals);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      el.textContent = format(to, decimals);
    };
  }, [value, decimals, duration]);

  return <span ref={ref} className={`count-up ${className}`.trim()}>{format(0, decimals)}</span>;
}
