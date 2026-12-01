// Série da linha do tempo: buckets por minuto do core → barras contínuas (≤ ~1440).

const MIN_TS_RE = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/;

// "YYYY-MM-DD HH:MM[:SS]" → minutos desde a época (lido como UTC); null se não casar.
export function tsToMinute(ts) {
  const m = MIN_TS_RE.exec(String(ts || ''));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}

// Minutos → chave 'YYYY-MM-DD HH:MM' (mesmo formato das chaves de bucket do core).
export function minuteKey(min) {
  return new Date(min * 60000).toISOString().slice(0, 16).replace('T', ' ');
}

// withDay=false → "HH:MM"; withDay=true → "DD/MM HH:MM".
export function minuteToLabel(min, withDay) {
  const iso = new Date(min * 60000).toISOString();
  const hm = iso.slice(11, 16);
  return withDay ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + ' ' + hm : hm;
}

const MIN_PER_DAY = 1440;

/**
 * Preenche buracos entre buckets e reagrega (passo > 1 min) para no máximo ~1440 barras.
 * shift: minutos somados só aos rótulos (fuso de exibição). keys/keyEnd ficam no fuso do log (para a busca).
 */
export function buildTimelineSeries(tl, shift = 0) {
  const buckets = (tl && tl.buckets) || [];
  const pts = [];
  for (let i = 0; i < buckets.length; i++) {
    const m = tsToMinute(buckets[i].t);
    if (m !== null) pts.push({ m, b: buckets[i] });
  }
  if (!pts.length) return null;
  let min = Infinity;
  let max = -Infinity;
  pts.forEach((p) => { if (p.m < min) min = p.m; if (p.m > max) max = p.m; });
  const step = Math.max(1, Math.ceil((max - min + 1) / 1440));
  const n = Math.floor((max - min) / step) + 1;
  // Dia no rótulo só quando os logs cobrem mais de uma data (no fuso exibido); senão a hora basta.
  const withDay = Math.floor((min + shift) / MIN_PER_DAY) !== Math.floor((max + shift) / MIN_PER_DAY);
  const s = { min, step, n, withDay, labels: [], keys: [], error: [], fatal: [] };
  for (let k = 0; k < n; k++) {
    s.labels.push(minuteToLabel(min + k * step + shift, withDay));
    s.keys.push(minuteKey(min + k * step));
    s.error.push(0);
    s.fatal.push(0);
  }
  pts.forEach((p) => {
    const idx = Math.floor((p.m - min) / step);
    s.error[idx] += p.b.error || 0;
    s.fatal[idx] += p.b.fatal || 0;
  });
  return s;
}

// Janela de busca [from, to) do índice i da série, no fuso do log.
export function bucketRange(series, i) {
  return { from: series.keys[i], to: minuteKey(series.min + (i + 1) * series.step) };
}
