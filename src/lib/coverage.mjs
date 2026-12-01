// Cobertura do log: quais tipos de evento aparecem (analysis.logSettings) e o parâmetro que os liga no servidor.
// Ausência de evento ≠ zero: o parâmetro pode estar desligado — a métrica fica indisponível.

export const COVERAGE = [
  { key: 'slowQueries', label: 'Queries lentas', param: 'log_min_duration_statement', value: '1000',
    note: 'em ms; registra queries acima de 1 s', feeds: 'Performance → Top queries lentas' },
  { key: 'lockWaits', label: 'Esperas de lock', param: 'log_lock_waits', value: 'on',
    note: 'registra esperas acima de deadlock_timeout', feeds: 'Performance → Esperas de lock' },
  { key: 'tempFiles', label: 'Arquivos temporários', param: 'log_temp_files', value: '10240',
    note: 'em kB; registra arquivos acima de 10 MB', feeds: 'Performance → Maiores arquivos temporários' },
  { key: 'checkpoints', label: 'Checkpoints', param: 'log_checkpoints', value: 'on',
    note: '', feeds: 'Performance → Checkpoints' },
  { key: 'autovacuum', label: 'Autovacuum', param: 'log_autovacuum_min_duration', value: '60000',
    note: 'em ms; registra execuções acima de 1 min', feeds: 'Performance → Autovacuum mais longos' },
  { key: 'connections', label: 'Conexões', param: 'log_connections', value: 'on',
    note: '', feeds: 'Conexões' },
  { key: 'disconnections', label: 'Desconexões', param: 'log_disconnections', value: 'on',
    note: 'traz a duração das sessões', feeds: 'Conexões → Sessões' }
];

// Placeholders de propósito: o painel não conhece (nem guarda) o nome do servidor.
export function azParamCommand(param, value) {
  return `az postgres flexible-server parameter set --resource-group <resource-group> --server-name <servidor> --name ${param} --value ${value}`;
}

// → [{ ...item, present }] na ordem de COVERAGE; logSettings ausente (análise antiga) → null.
export function coverageOf(logSettings) {
  if (!logSettings) return null;
  return COVERAGE.map((c) => ({ ...c, present: !!logSettings[c.key] }));
}
