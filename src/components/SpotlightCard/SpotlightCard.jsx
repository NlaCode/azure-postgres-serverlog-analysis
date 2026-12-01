// SpotlightCard — cartão com brilho radial que segue o cursor (no estilo do React Bits).
import { useRef } from 'react';
import './SpotlightCard.css';

export default function SpotlightCard({
  children,
  className = '',
  spotlightColor = 'var(--spotlight)',
  as: Tag = 'div',
  style,
  ...rest
}) {
  const ref = useRef(null);

  const onMove = (e) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mouse-x', `${e.clientX - r.left}px`);
    el.style.setProperty('--mouse-y', `${e.clientY - r.top}px`);
  };

  return (
    <Tag
      {...rest}
      ref={ref}
      onMouseMove={onMove}
      className={`spotlight-card ${className}`.trim()}
      style={{ '--spotlight-color': spotlightColor, ...style }}
    >
      {children}
    </Tag>
  );
}
