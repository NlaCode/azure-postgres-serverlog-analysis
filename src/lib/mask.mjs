// Máscara + pseudonimização: identificador → user1, db1, app1, host1, obj1.
// O mapeamento é estável enquanto a página estiver aberta (mesma tabela para abas, gráficos, CSVs e detalhes).
// maskText vem do core (PgLogCore.maskText): IPs, e-mails, literais SQL e valores de Key (...)=(...).

const PSEUDO_SAFE = {
  azuresu: 1, azure_sys: 1, azure_maintenance: 1, postgres: 1, template0: 1, template1: 1,
  '[unknown]': 1, '[local]': 1, '-': 1
};
const RE_KV_SIMPLE = /\b(user|database|db|client|host)=("?)([^\s",;\]\)]+)/g;
const RE_KV_APP = /\b(application_name|app)=([^\r\n]*?)(?= SSL |,|$)/g;
const RE_REL_QUOTED = /\b(table|relation|index|sequence|view) "([^"]{1,200})"/g;
const KV_KIND = { user: 'user', database: 'db', db: 'db', client: 'host', host: 'host' };

export function createMasker(maskText) {
  const maps = { user: new Map(), db: new Map(), app: new Map(), host: new Map(), obj: new Map() };

  function pseudo(on, kind, value) {
    if (value === null || value === undefined) return '';
    const v = String(value);
    if (!on || v === '' || PSEUDO_SAFE[v]) return v;
    const map = maps[kind];
    if (!map) return maskText(v);
    if (!map.has(v)) map.set(v, kind + (map.size + 1));
    return map.get(v);
  }

  function shown(on, s) {
    if (s === null || s === undefined) return '';
    if (!on) return String(s);
    let t = String(s);
    if (t.length < 100000) {
      t = t.replace(RE_KV_SIMPLE, (m, k, q, v) => k + '=' + q + pseudo(true, KV_KIND[k], v))
        .replace(RE_KV_APP, (m, k, v) => k + '=' + pseudo(true, 'app', v))
        .replace(RE_REL_QUOTED, (m, k, v) => k + ' "' + pseudo(true, 'obj', v) + '"');
    }
    return maskText(t);
  }

  // Funções ligadas ao estado atual da máscara (uso nos componentes).
  function bind(on) {
    return {
      on,
      shown: (s) => shown(on, s),
      pseudo: (kind, v) => pseudo(on, kind, v)
    };
  }

  return { pseudo, shown, bind };
}
