// Ordem e lacunas dos arquivos carregados.
// Ordem: hora do nome (postgresql_YYYY_MM_DD_HH_00_00) → timestamp da 1ª entrada → nome.

const FILE_HOUR_RE = /(\d{4})_(\d{2})_(\d{2})_(\d{2})/;

export function fileHourKey(name) {
  const m = FILE_HOUR_RE.exec(name);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) / 3600000;
}

// files: { [name]: { meta: { first } } }. Ordem total e estável.
export function sortedLogNames(names, files) {
  const firstTs = (n) => {
    const f = files && files[n];
    return f && f.meta ? String(f.meta.first || '') : '';
  };
  return names.slice().sort((a, b) => {
    const ka = fileHourKey(a);
    const kb = fileHourKey(b);
    if ((ka !== null) !== (kb !== null)) return ka !== null ? -1 : 1;
    if (ka !== null && ka !== kb) return ka - kb;
    const ta = firstTs(a);
    const tb = firstTs(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a < b ? -1 : (a > b ? 1 : 0);
  });
}

// Horas ausentes entre o primeiro e o último arquivo (só nomes no padrão horário do Azure; janela ≤ 62 dias).
export function missingHours(names) {
  const keys = Object.create(null);
  let min = Infinity;
  let max = -Infinity;
  names.forEach((n) => {
    const k = fileHourKey(n);
    if (k === null) return;
    keys[k] = true;
    if (k < min) min = k;
    if (k > max) max = k;
  });
  const out = [];
  if (min === Infinity || max - min > 24 * 62) return out;
  for (let h = min; h <= max; h++) {
    if (!keys[h]) out.push(new Date(h * 3600000).toISOString().slice(0, 13).replace('T', ' ') + ':00');
  }
  return out;
}
