// GliderTabs — abas segmentadas com um "glider" que desliza até a aba ativa (mesmo desenho do Stepper).
import { useLayoutEffect, useRef } from 'react';
import Icon from '../Icon.jsx';
import './GliderTabs.css';

const SPRING = 'cubic-bezier(0.34, 1.3, 0.64, 1)';

export default function GliderTabs({ items, value, onChange, className = '' }) {
  const trackRef = useRef(null);
  const gliderRef = useRef(null);
  const btnRefs = useRef({});
  const placed = useRef(false);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const glider = gliderRef.current;
    if (!track || !glider) return undefined;
    const place = (animate) => {
      const btn = btnRefs.current[value];
      if (!btn) { glider.style.opacity = '0'; return; }
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      glider.style.transition = animate && !reduced
        ? `transform 480ms ${SPRING}, width 480ms ${SPRING}, opacity 200ms ease`
        : 'none';
      glider.style.transform = `translateX(${btn.offsetLeft}px)`;
      glider.style.width = `${btn.offsetWidth}px`;
      glider.style.height = `${btn.offsetHeight}px`;
      glider.style.opacity = '1';
    };
    place(placed.current);
    placed.current = true;
    const ro = new ResizeObserver(() => place(false));
    ro.observe(track);
    return () => ro.disconnect();
  }, [value, items.length]);

  const onKey = (e) => {
    const idx = items.findIndex((t) => t.id === value);
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + items.length) % items.length;
    if (next < 0) return;
    e.preventDefault();
    onChange(items[next].id);
    const btn = btnRefs.current[items[next].id];
    if (btn) btn.focus();
  };

  return (
    <div className={`glider-tabs ${className}`.trim()} role="tablist" ref={trackRef} onKeyDown={onKey}>
      <span className="glider-tabs__glider" ref={gliderRef} aria-hidden="true" />
      {items.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => { btnRefs.current[t.id] = el; }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            className="glider-tabs__tab"
            data-active={active ? '' : undefined}
            onClick={() => onChange(t.id)}
          >
            {t.icon && <Icon icon={t.icon} size={16} />}
            <span>{t.label}</span>
            {t.count !== undefined && t.count !== null && (
              <span className="glider-tabs__count" data-tone={t.countTone || undefined}>{t.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
