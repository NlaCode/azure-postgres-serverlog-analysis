// Comparação entre dois períodos (análises do core). Taxas por hora: as janelas podem ter tamanhos diferentes.

export const CHANGE_THRESHOLD = 0.5;   // ±50% na taxa por hora = aumentou/diminuiu
export const STATUS_ORDER = { new: 0, up: 1, gone: 2, down: 3, same: 4 };
export const KPI_KEYS = [['error', 'ERROR'], ['fatal', 'FATAL/PANIC'], ['warning', 'WARNING'], ['slow', 'Queries lentas']];

export function groupKey(g) {
  return [g.level, g.db || '-', g.noise || '', g.pattern].join('||');
}

function hoursOf(a) {
  const h = a && a.span && a.span.hours;
  return h > 0 ? h : 1;
}

// Variação relativa da taxa (b vs a); null quando a = 0.
export function rateChange(aRate, bRate) {
  return aRate > 0 ? (bRate - aRate) / aRate : null;
}

export function changeStatus(aCount, bCount, change) {
  if (!aCount && bCount) return 'new';
  if (aCount && !bCount) return 'gone';
  if (change >= CHANGE_THRESHOLD) return 'up';
  if (change <= -CHANGE_THRESHOLD) return 'down';
  return 'same';
}

/**
 * a, b: resultados de PgLogCore.analyze() (A = antes, B = depois).
 * → { hours, kpis[], rows[], counts }   rows: { key, level, db, noise, sqlstate, pattern, a, b, aRate, bRate, change, status, sample }
 */
export function compareAnalyses(a, b) {
  const ha = hoursOf(a);
  const hb = hoursOf(b);
  const map = new Map();
  const add = (groups, side) => {
    Object.values(groups || {}).forEach((g) => {
      const k = groupKey(g);
      let r = map.get(k);
      if (!r) {
        r = { key: k, level: g.level, db: g.db || '-', noise: g.noise || '', sqlstate: g.sqlstate || '', pattern: g.pattern, a: 0, b: 0, sample: null };
        map.set(k, r);
      }
      r[side] += g.count || 0;
      if (side === 'b' || !r.sample) r.sample = (g.samples && g.samples[0]) || r.sample;
    });
  };
  add(a.errorGroups, 'a');
  add(b.errorGroups, 'b');

  const counts = { new: 0, up: 0, gone: 0, down: 0, same: 0 };
  const rows = [...map.values()].map((r) => {
    const aRate = r.a / ha;
    const bRate = r.b / hb;
    const change = rateChange(aRate, bRate);
    const status = changeStatus(r.a, r.b, change);
    counts[status]++;
    return { ...r, aRate, bRate, change, status };
  });
  rows.sort((x, y) => (STATUS_ORDER[x.status] - STATUS_ORDER[y.status]) ||
    (Math.abs(y.bRate - y.aRate) - Math.abs(x.bRate - x.aRate)));

  const kpis = KPI_KEYS.map(([key, label]) => {
    const av = (a.stats && a.stats[key]) || 0;
    const bv = (b.stats && b.stats[key]) || 0;
    return { key, label, a: av, b: bv, aRate: av / ha, bRate: bv / hb, change: rateChange(av / ha, bv / hb) };
  });
  return { hours: { a: ha, b: hb }, kpis, rows, counts };
}
