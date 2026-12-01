// Ordenação das tabelas: databases de sistema primeiro, depois por nome e volume.

export const SYS_DBS = { azure_sys: 1, azure_maintenance: 2, postgres: 3, template1: 4 };

export function sortErrorGroups(errorGroups) {
  const groups = Object.keys(errorGroups || {}).map((k) => errorGroups[k]);
  groups.sort((a, b) => {
    const sa = SYS_DBS[a.db] || 99;
    const sb = SYS_DBS[b.db] || 99;
    if (sa !== sb) return sa - sb;
    if (a.db !== b.db) return String(a.db || '').localeCompare(String(b.db || ''));
    return b.count - a.count;
  });
  return groups;
}

// col: 'default' | 'conn' | 'disconn' | 'sslerr'
export function sortConnStats(connStats, col, asc) {
  const items = Object.keys(connStats || {}).map((k) => connStats[k]);
  items.sort((a, b) => {
    if (col === 'default') {
      const sa = SYS_DBS[a.db] || 99;
      const sb = SYS_DBS[b.db] || 99;
      if (sa !== sb) return sa - sb;
      if (a.db !== b.db) return String(a.db).localeCompare(String(b.db));
      return (b.conn + b.disconn) - (a.conn + a.disconn);
    }
    const va = a[col] || 0;
    const vb = b[col] || 0;
    if (va === vb) return a.db !== b.db ? String(a.db).localeCompare(String(b.db)) : 0;
    return asc ? va - vb : vb - va;
  });
  return items;
}

export const SEVERITY_ORDER = { CRITICAL: 0, WARNING: 1, INFO: 2 };

export function levelTone(level) {
  if (level === 'ERROR') return 'error';
  if (level === 'WARNING') return 'warn';
  if (level === 'SSL_ERR' || level === 'LOG') return 'info';
  return 'fatal';
}
