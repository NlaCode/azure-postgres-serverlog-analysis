# PostgreSQL Log Analyzer — Azure Flexible Server

Dashboard **offline** (um HTML, sem servidor) para analisar logs do
Azure Database for PostgreSQL Flexible Server. Nenhum dado do log sai da máquina:
Chart.js está em `vendor/`, a interface React é empacotada localmente em `dist/` e todo o processamento roda no
navegador, em um Web Worker persistente. A página traz uma Content-Security-Policy restritiva (sem rede, sem script/handler inline).

## Uso

0. Na primeira vez (e após atualizar o repositório): `npm install && npm run build` — gera `dist/` (precisa de Node >= 20).
1. Abra `pg_log_dashboard.html` no navegador (duplo clique funciona — `file://`).
2. O assistente inicial tem 4 passos: **Arquivos** (solte ou escolha vários), **Formato** (`log_line_prefix`; vazio = auto-detecção,
   o padrão do Azure `%t-%c-` é reconhecido sozinho), **Privacidade** (máscara e ruído) e **Revisão** → **Analisar**.
   Depois, **Adicionar logs** no topo (ou arrastar arquivos para a página) inclui mais arquivos; selecione/combine no seletor "Logs".
   O `log_line_prefix` também fica em **Avançado**. Os arquivos horários do Azure
   (`postgresql_YYYY_MM_DD_HH_00_00.txt`) são ordenados pelo nome/horário e o dashboard avisa quando faltam horas no intervalo.
4. Ative **Mascarar dados** antes de compartilhar prints ou CSVs. Além de ocultar IPs, e-mails, literais SQL e valores de
   `Key (...)=(...)` (statement, detail, hint, context, query, evidências das recomendações), a máscara **pseudonimiza** os
   identificadores: usuário → `user1`, database → `db1`, aplicação → `app1`, client/host → `host1`, tabelas/objetos
   (autovacuum, locks, mensagens com `table "x"`) → `obj1`. O mapeamento é estável enquanto a página estiver aberta e vale
   em todas as abas, gráficos, tooltips, amostras, CSVs e detalhes. Nomes de sistema (`azuresu`, `azure_sys`, `azure_maintenance`,
   `postgres`, `template0/1`) são mantidos. Nada é gravado em disco além da preferência liga/desliga.

### Abas

| Aba | Conteúdo |
|---|---|
| Visão Geral | KPIs (FATAL/PANIC, ERROR, WARNING, indisponibilidade, queries lentas), linha do tempo de ERROR e FATAL/PANIC (clique numa barra → Log Finder naquela janela), erros por database (clique → Top Erros filtrado) e **Cobertura do log**: tipos de evento ausentes, o parâmetro que os liga e o comando `az postgres flexible-server parameter set` para copiar (só mostra; nunca altera o servidor) |
| Top Erros | Padrões normalizados, primeira e última ocorrência, selo "novo" (1ª ocorrência depois de 25% da janela, janelas ≥ 1 h), amostras cruas com DETAIL / HINT / STATEMENT / CONTEXT separados, coluna SQLSTATE só quando existir, filtro por database, export CSV |
| Conexões | Conexões / desconexões / erros SSL por database × app × usuário (enriquecidos pela sessão) e sessões: quantidade, duração média/máxima, sessões curtas (<1s), sessões abertas sem desconexão |
| Performance | Queries lentas agrupadas, checkpoints (com marca "pós-recovery"), autovacuum, arquivos temporários, esperas de lock, **Indisponibilidade** (episódios de crash/restart) e ciclo de vida |
| Log Finder | Busca textual literal (sem diferenciar maiúsculas) em todos os eventos, feita no worker; mostra até 5000 linhas e o total de ocorrências. Filtro por severidade (inclui "ERROR + FATAL/PANIC" e "Somente ruído"), janela de tempo vinda da linha do tempo, badge de ruído |
| Comparar | Dois conjuntos de logs carregados (A = antes, B = depois) analisados à parte: taxas por hora de ERROR, FATAL/PANIC, WARNING e queries lentas, e padrões de erro **novos / que sumiram / aumentaram / diminuíram** (±50% na taxa por hora), com export CSV |
| Recomendações | Regras do "DBA Virtual" com thresholds ajustáveis; cada cartão lista as **evidências** (contagens, processos mortos, query culpada), referências (documentação, MCP, fóruns) e o painel "Onde buscar ajuda" |

**Fuso horário:** horários de gráficos e tabelas aparecem por padrão em **UTC−03:00 (São Luís/MA)**; o interruptor **UTC**
no topo mostra como o Azure grava. As linhas cruas do log continuam como gravadas. Fuso do log não reconhecido (ex.: `BRT`) → sem conversão.

### Formato do Azure e enriquecimento

O log baixado do Azure usa o prefixo fixo `%t-%c-` (sem database/usuário/app em cada linha) e traz
DETAIL, HINT, STATEMENT etc. **na mesma linha**, como fragmentos JSON escapados após a mensagem.
O core separa e desescapa esses campos. Database, usuário, aplicação e client são recuperados pela
sessão (`%c`) a partir de `connection received/authorized` e `disconnection`; se a sessão começou antes do
arquivo e não há essas linhas, o campo fica vazio (o gráfico "Erros por database" avisa e se esconde se nada foi identificado —
carregue também a hora anterior ou habilite `log_connections`).

### Ruído (monitoramento / plataforma)

Eventos do agente de monitoramento (ex.: Datadog: `service='datadog-agent'`, `datadog.*`, erros de `pg_stat_statements`)
e da plataforma Azure (`[pg-availability]`, `pgms_*`, `query_store.`, usuário `azuresu`, dbs `azure_sys`/`azure_maintenance`)
são classificados como **ruído**. O interruptor **Ocultar ruído** (padrão: ligado) aparece abaixo da barra de informações,
com o contador de eventos de ruído; ele afeta KPIs, Top Erros, gráficos, conexões e Log Finder.
As **Recomendações** sempre usam a análise completa (algumas regras de monitoramento precisam do ruído).
O worker calcula as duas análises (com e sem ruído) de uma vez por conjunto de arquivos; o interruptor só alterna entre elas,
sem recalcular, e apenas a aba visível é redesenhada (as outras são desenhadas ao abrir).

### Indisponibilidade (OOM / crash / restart)

O core agrupa a sequência de crash (`terminated by signal 9`, `terminating any other active server processes`,
recovery automático, `ready to accept connections`) em **episódios**: início, fim, downtime, causa (OOM killer em sinal 9),
processo/PID, query que estava rodando (mascarável) e FATAL de "not yet accepting connections" durante a janela.
Aparecem na aba Performance e no KPI "Indisponibilidade" da Visão Geral. O checkpoint de fim de recovery é marcado como "pós-recovery";
duração de `write` alta em checkpoint não é tratada como alarme (`checkpoint_completion_target` = 0,9).

### Arquitetura em tempo de execução

As linhas do log ficam **somente no Web Worker** (por arquivo carregado); a thread principal nunca recebe o array de eventos,
apenas metadados, as análises prontas e resultados de busca limitados. Protocolo de mensagens (`postMessage`):

| Comando (UI → worker) | Resposta |
|---|---|
| `load {fileId, file, prefix}` | `progress {pct}` e `result {meta}` (formato, prefixo, linhas, registros, não reconhecidas, 1ª/última data) |
| `analyze {fileIds[]}` | `result {all, clean, noise}`: análises com e sem ruído, contagem de erros por database e totais de ruído |
| `search {fileIds[], text, level, noiseMode, limit, from?, to?}` | `result {total, entries[]}` (até `limit` linhas; `from`/`to` = janela `[from, to)` em `YYYY-MM-DD HH:MM` no fuso do log) |
| `unload {fileId}` | libera a memória do arquivo |

O worker é montado a partir de um Blob com o módulo estruturado, o core e a engine (`js/pglog-engine.js`, todos via `factorySource`),
por isso funciona em `file://`.
Se o navegador bloquear o worker (sem o aviso `ready` em 3 s), a mesma engine roda na thread principal (mais lento, mesmo resultado).

## Formatos suportados

**Texto** (arquivos de `az postgres flexible-server server-logs download` ou da aba Logs do portal).
O prefixo é detectado entre:

| `log_line_prefix` | Observação |
|---|---|
| `%t-%c-` | padrão do Azure Flexible Server |
| `%t [%p]: db=%d,user=%u,app=%a,client=%h ` | e variante com `%m` |
| `%t:%r:%u@%d:[%p]:[%x]:` | e variante com `%m` |
| `%t [%p]: [%l-1] user=%u,db=%d,app=%a,client=%h ` | recomendado pelo pgBadger (e `%m`) |
| `%m [%p] ` / `%t [%p] ` | padrão do PostgreSQL community |

Qualquer outro prefixo funciona se for informado em **Avançado**
(escapes suportados: `%t %m %n %s %p %P %c %l %x %v %e %Q %u %d %a %h %r %L %b %i %q %%`).
O fuso horário pode ser qualquer um (`UTC`, `-03`, `BRT`...).

**Exportações estruturadas do Azure** (modo avançado, via `js/pglog-structured.js`)

- CSV do Log Analytics (`AzureDiagnostics`, categoria `PostgreSQLLogs`) — colunas
  `Message`, `TimeGenerated`, `errorLevel_s`, `processId_d`, `sqlerrcode_s`...
- JSON de Diagnostic Settings → Storage (`{"records": [...]}`), NDJSON ou array JSON.

Se a coluna `Message` trouxer o prefixo, ele é parseado; senão os campos estruturados são usados.
JSON que não é NDJSON é lido inteiro na memória — para arquivos muito grandes prefira texto ou CSV.

## Configuração recomendada no servidor

Para a aba Performance ter dados (Server parameters no portal):

| Parâmetro | Sugestão |
|---|---|
| `log_min_duration_statement` | `1000` (ms) |
| `log_checkpoints` | `on` |
| `log_autovacuum_min_duration` | `10s` |
| `log_lock_waits` | `on` |
| `log_temp_files` | `10240` (kB) |
| `log_connections` / `log_disconnections` | `on` (aba Conexões) |

## Desenvolvimento

A interface é React (JSX + CSS) em `src/`, empacotada pelo esbuild num script clássico (IIFE) em `dist/`.
IIFE e não ES module porque `<script type="module">` não carrega via `file://` no Chrome. `dist/` não é versionado.

```
npm install       # devDependencies com versão fixa (esbuild, react, react-dom, @hugeicons/*)
npm run build     # src/ → dist/app.js + dist/app.css (minificado)
npm run watch     # rebuild a cada alteração (React em modo desenvolvimento)
npm test          # node --test (Node >= 20): core, engine, regras e libs puras da UI
```

| Arquivo | Papel |
|---|---|
| `js/pglog-core.js` | parser em streaming, detecção de formato/prefixo, enriquecimento por sessão, ruído, episódios, timeline, agregação, máscara (UMD: browser, worker, Node) |
| `js/pglog-structured.js` | leitura de CSV do Log Analytics, JSON e NDJSON (carregado antes do core; embutido no Worker via `factorySource`) |
| `js/pglog-engine.js` | engine do Web Worker (`createEngine`: load / analyze / search / unload); as linhas do log vivem só aqui |
| `recommendations.js` | regras (`condition(ctx)`) e `RECOMMENDATION_THRESHOLDS` |
| `src/App.jsx` | estado da UI (arquivos, seleção, análise ativa, máscara, ruído, tema) |
| `src/views/` | `Header`, `Welcome` (assistente de carga com o Stepper), `Dashboard` e uma view por aba em `tabs/` |
| `src/components/` | Stepper (React Bits), SpotlightCard, CountUp, GliderTabs, Popover, Switch, Toaster, Dropzone, ChartCanvas |
| `src/lib/` | funções puras testadas em Node (`.mjs`): máscara/pseudonimização, ordenação de arquivos, timeline, CSV, cliente da engine |
| `tests/` | testes do core, engine, regras e libs da UI + fixtures anonimizadas |
| `vendor/` | Chart.js 4.4.0 e chartjs-plugin-datalabels 2.2.0 (globais, carregados pelo HTML) |
| `legacy/` | UI anterior (HTML + `dashboard.js` sem build), mantida só para comparação |
