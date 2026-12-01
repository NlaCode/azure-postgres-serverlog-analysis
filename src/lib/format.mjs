// Formatação e export. Funções puras (exceto downloadCsv, que usa o DOM).

export function fmt(n, dec) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const d = dec || 0;
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtDowntime(s) {
  if (s === null || s === undefined || Number.isNaN(Number(s))) return '—';
  const r = Math.round(s);
  if (r < 60) return r + ' s';
  return Math.floor(r / 60) + ' min ' + (r % 60) + ' s';
}

export function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + ' KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1073741824).toFixed(2) + ' GB';
}

// Evita injeção de fórmula (também com espaços/quebra de linha antes).
export function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^(?:[\t\r\n]|\s*[=+\-@])/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function buildCsv(rows) {
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
}

export function downloadCsv(filename, rows) {
  const url = URL.createObjectURL(new Blob([buildCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}
