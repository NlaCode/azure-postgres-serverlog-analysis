# CLAUDE.md

Dashboard offline para análise de logs do **Azure Database for PostgreSQL Flexible Server**.
Core/engine/regras em JS puro (ES5, UMD, sem dependências); UI em React (JSX + CSS) empacotada por esbuild.
Ver `README.md` para uso e formatos.

## Comandos

- Testes: `npm test` (= `node --test tests/`). Rodar sempre após mexer em `js/`, `recommendations.js` ou `src/lib/`.
- Build da UI: `npm run build` (`src/` → `dist/app.js` + `dist/app.css`); `npm run watch` durante o desenvolvimento.
  `dist/` não é versionado — rodar o build após mexer em `src/` antes de abrir a página.
- Abrir: `pg_log_dashboard.html` direto do disco (`file://`). Não existe servidor.

## Arquitetura

- `js/pglog-core.js` — toda a lógica testável: `compilePrefix` (log_line_prefix → RegExp), `detectPrefix`,
  `createLogParser` (streaming: `push(texto)` / `end()`; texto, CSV, JSON/NDJSON), `parseFile` (Blob + `TextDecoder` em stream),
  `analyze` (stats, errorGroups, connStats, events de performance, span), `makeErrorPatternCount`, `maskText`, `normalizeQuery`.
- `js/pglog-engine.js` — `createEngine(Core, post)`: load / analyze / search / unload. As linhas do log ficam só aqui.
- `recommendations.js` — `recommendationRules` (`condition(ctx)` como função), `RECOMMENDATION_THRESHOLDS`, `evaluateRecommendations`.
- Os quatro acima e o Chart.js (`vendor/`) são scripts **globais** carregados pelo HTML antes de `dist/app.js`; a UI os lê de `window`.
- `src/` — UI React. `App.jsx` (estado), `views/` (Header, Welcome com o Stepper, Dashboard, `tabs/` uma por aba),
  `components/` (Stepper do React Bits, SpotlightCard, CountUp, GliderTabs, Popover, Toaster, ChartCanvas…),
  `lib/*.mjs` (puras, testadas em `tests/ui-lib.test.mjs`; `engine-client.mjs` monta o Worker via Blob a partir dos
  `factorySource` com fallback na thread principal — watchdog de 3 s: workers de Blob podem ser bloqueados em `file://` sem erro).
- Bundle é IIFE (script clássico), não ES module: `type="module"` não carrega via `file://` no Chrome.
- `legacy/` — UI anterior sem build, só para comparação.

## Regras do projeto

- **As factories de `pglog-core.js`, `pglog-structured.js` e `pglog-engine.js` devem ser autocontidas**: são serializadas
  com `toString()` para o worker. Nada de referência a variáveis fora delas; nada de DOM.
- **Nada de CDN ou chamada de rede**: logs têm IPs, usuários e queries. Dependência de UI entra como devDependency com
  versão exata (`npm install --save-exact`) e vai para o bundle; script global sem npm vai para `vendor/` com versão fixa.
- Componente novo no estilo React Bits: JSX + CSS em `src/components/<Nome>/`, cores via tokens de `src/styles/app.css`
  (claro/escuro por `html[data-theme]`), respeitar `prefers-reduced-motion`.
- O parser precisa produzir **o mesmo resultado para qualquer tamanho de pedaço** (há teste com pedaços de 1 byte).
  Estado entre chunks: `leftover`, `current`, `currentField`, `lastByKey`, estado do CSV.
- Linhas `DETAIL/HINT/CONTEXT/STATEMENT/QUERY/LOCATION` são anexadas ao evento anterior da mesma sessão
  (`session` do `%c` ou `pid`), não viram eventos.
- Regra nova: adicionar em `recommendations.js` com `id` único, `severity` ∈ CRITICAL|WARNING|INFO, `patterns` (botão "Ver no Top Erros"),
  `goto: 'performance'` quando o dado está na aba Performance, `references` verificadas (URL retornando 200).
  Limiar numérico → criar chave em `RECOMMENDATION_THRESHOLDS` (aparece sozinho no painel de thresholds). Cobrir em `tests/recommendations.test.js`.
- Fixtures de teste ficam em `tests/fixtures/` e devem ser **anonimizadas** (IPs 10.x, nomes fictícios).
  O `.gitignore` bloqueia `*.log/*.csv/*.json` fora dessa pasta — nunca versionar log real.
- Dado do log entra no React só como texto (nunca `dangerouslySetInnerHTML`); texto exibido/exportado passa por
  `useMask().shown()` e identificadores por `useMask().pseudo(kind, v)` (respeitam a máscara).
  CSV exportado usa `downloadCsv()`/`csvCell()` de `src/lib/format.mjs` (anti injeção de fórmula).
- Interface e textos em pt-BR.

## Fluxo de análise de um servidor com Claude

Quando o usuário pedir para analisar um servidor (não só o arquivo), combinar o dashboard com as ferramentas instaladas:

1. **Obter os logs** — MCP do Azure (`mcp__plugin_azure_azure__postgres` / `monitor`) ou
   `az postgres flexible-server server-logs list|download -g <rg> -n <servidor>`.
   Alternativa: KQL em `AzureDiagnostics | where Category == "PostgreSQLLogs"` (skills `azure:azure-kusto`, `azure:azure-diagnostics`)
   e exportar CSV. Salvar fora do repositório ou em pasta ignorada.
2. **Parsear sem abrir o navegador** — usar o próprio core no Node:
   `node -e "const C=require('./js/pglog-core.js'); const p=C.createLogParser(); p.push(require('fs').readFileSync(ARQ,'utf8')); const a=C.analyze(p.end().entries); ..."`
   e avaliar as regras com `require('./recommendations.js').evaluateRecommendations(a, C.makeErrorPatternCount(a.errorGroups))`.
   Saída grande → `ctx_execute` (context-mode); imprimir só o resumo.
3. **Cruzar com a configuração real** — parâmetros do servidor via MCP do Azure (`max_connections`, `log_line_prefix`,
   `log_min_duration_statement`, `log_checkpoints`, `log_lock_waits`, `log_temp_files`, `log_autovacuum_min_duration`,
   `idle_session_timeout`, `max_wal_size`, `work_mem`) e, com conexão autorizada, `postgres-mcp`
   (`pg_stat_statements`, `pg_stat_activity`, `pg_replication_slots`, `pg_stat_bgwriter`/`pg_stat_checkpointer`).
   Se um log de performance estiver desligado, dizer que a métrica está indisponível — não que é zero.
4. **Aprofundar queries lentas** — skills `pulse-ia-toolkit:analisar-query` / `pulse-ia-toolkit:agent-postgresql`
   e `postgres-skills:postgresql-best-practices` (EXPLAIN, índices, parâmetros).
5. **Relatório** — achados por prioridade (CRITICAL → INFO), com evidência (contagem, janela, exemplo mascarado) e ação.

Nunca alterar parâmetros do servidor nem executar SQL de escrita sem confirmação explícita do usuário.
Nunca enviar conteúdo de log para serviço externo.
