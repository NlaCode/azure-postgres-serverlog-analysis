// Wrapper do Chart.js (vendor/, global window.Chart). makeConfig() é recalculado quando deps mudam.
import { useEffect, useRef } from 'react';

export default function ChartCanvas({ makeConfig, deps, height = 260, label }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const Chart = window.Chart;
    const canvas = canvasRef.current;
    if (!Chart || !canvas) return undefined;
    const config = makeConfig();
    if (!config) return undefined;
    const chart = new Chart(canvas.getContext('2d'), config);
    return () => chart.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return (
    <div className="chart-box" style={{ height }}>
      <canvas ref={canvasRef} role="img" aria-label={label} />
    </div>
  );
}
