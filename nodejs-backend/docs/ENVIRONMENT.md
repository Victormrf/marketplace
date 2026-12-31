# Variáveis de ambiente e secrets — etapa 11.1

Todas as variáveis do backend, onde são obrigatórias e como cada processo as
valida ao subir. O frontend está em [Frontend](#frontend).

## Ambientes

`NODE_ENV` define o ambiente. Aceita só três nomes; ausente ou vazio vale
`development`, e qualquer outro valor impede a subida.

| Ambiente | Arquivo de exemplo | Uso |
| --- | --- | --- |
| `development` | [`.env.example`](../.env.example) | Máquina local, com os containers do projeto |
| `test` | [`.env.test.example`](../.env.test.example) | Testes automatizados e bancos descartáveis |
| `production` | [`.env.production.example`](../.env.production.example) | Produção e homologação |

O único arquivo lido pela aplicação é `nodejs-backend/.env`. Copie o exemplo para
esse nome: `.env.production` ou `.env.test` não são lidos. O git ignora todos os
arquivos `.env*` do backend, exceto os exemplos (`.env*.example`).

Um valor já definido no processo sempre vence o do arquivo, mesmo vazio.

## Validação na subida

Cada processo importa `src/config/bootstrap.ts` antes de qualquer outro módulo.
Ele carrega o `.env` e chama `src/config/env.ts`, que reúne os validadores já
existentes. Com algum problema, o processo escreve todos no stderr, só com nome
da variável e motivo, e sai com código 1 sem abrir a porta:

```text
[env] api not started: 2 configuration problem(s)
[env] - JWT_SECRET is required when NODE_ENV=production
[env] - RATE_LIMIT_ENABLED=true requires TRUST_PROXY_HOPS of at least 1 when NODE_ENV=production
```

A validação central roda só quando o arquivo compilado (ou `src/server.ts`, no
`npm run dev`) é o processo principal. Quem importa a aplicação, como os testes,
`scripts/api-instances.js` e o harness de carga, não passa por ela. Nesses casos
continuam valendo os validadores que cada módulo já executa ao carregar.

### O que cada processo valida

| Processo | Comando | Banco | Outras regras |
| --- | --- | --- | --- |
| API | `npm start`, `npm run dev` | Sim | JWT, CORS, rate limit, proxy, cache, providers, porta, encerramento |
| Worker de progressão | `worker:deliveries` | Sim | Fila |
| Worker de descoberta | `worker:deliveries:discovery` | Sim | Fila |
| Publicador | `job:deliveries:publish` | Sim | Fila |
| Configurar descoberta | `schedule:deliveries:configure` | Não | Fila e intervalo |
| Consultar ou remover | `queue:deliveries:status`, `schedule:deliveries:status`, `schedule:deliveries:remove` | Não | Fila |
| Atualizador de status | `job:deliveries` | Sim | — |
| Reconciliação | `job:providers:reconcile` | Sim | Reconciliação e providers |
| Cancelamento de pedidos não pagos | `job:orders:cancel-unpaid` | Sim | — |
| Catálogo de demonstração | `job:demo:catalog` | Sim | Senha das lojas |

Os formatos do pool (`DATABASE_*`) são conferidos em todos, porque todos carregam
o cliente do banco.

### Regras só de produção

- **`JWT_SECRET`** (API): obrigatório, com pelo menos 32 caracteres e diferente dos
  valores publicados no repositório (`PUBLIC_JWT_SECRETS` em `src/config/env.ts`).
  Fora de produção, a falta dele só gera um aviso.
- **Rate limit** (API): `RATE_LIMIT_ENABLED=true` exige `TRUST_PROXY_HOPS` de pelo
  menos 1 e `FRONTEND_PROXY_SECRET`. Sem o primeiro, todos os clientes atrás do
  proxy dividiriam o mesmo contador; sem o segundo, todos os visitantes do frontend.
- **Banco** (quem abre conexões): `DATABASE_URL` e limite de conexões explícito, em
  `DATABASE_CONNECTION_LIMIT` ou no `connection_limit` da URL.
- **Simulador** (API e reconciliação): ver a seção seguinte.

### Simulador em produção

Ainda não existe provider real de pagamento. Com `NODE_ENV=production`, a API e a
reconciliação só sobem com `PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true`, e então
registram um aviso.

Por isso o `.env.production.example` **sozinho não sobe a API**. A variável fica
fora dele de propósito, para ninguém copiar para um deploy real uma configuração
que aprova pagamentos sem cobrar. Um ambiente de homologação define a variável
fora do arquivo, na plataforma ou no comando que sobe o processo.

## Variáveis do backend

**Processos:** *banco* são todos os que abrem conexões, e *fila*, os workers e jobs
de delivery que usam o Redis da fila. **Obrigatória:** `—` significa que o padrão
serve em todos os ambientes.

| Variável | Processos | Obrigatória em | Padrão | Secret | Para que serve |
| --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | Todos | — | `development` | Não | Ambiente; muda cookies, `/docs` e as regras acima |
| `PORT` | API | — | `8000` | Não | Porta HTTP |
| `LOG_LEVEL` | Todos | — | `info` | Não | `debug`, `info`, `warn` ou `error`; inválido vira `info` |
| `SHUTDOWN_TIMEOUT_MS` | API | — | `15000` | Não | Espera pelas requisições em andamento ao encerrar (1000–120000) |
| `INSTANCE_ID` | API | — | sem cabeçalho | Não | Nome da instância em `X-Instance-Id` |
| `DATABASE_URL` | Banco | produção; workers de delivery, publicador, cancelamento e catálogo em todos | — | **Sim** (senha) | Conexão com o PostgreSQL |
| `DATABASE_CONNECTION_LIMIT` | Banco | produção, se a URL não tiver `connection_limit` | `10` | Não | Tamanho do pool do processo (1–100); a URL vence |
| `DATABASE_POOL_TIMEOUT_S` | Banco | — | `10` | Não | Espera por uma conexão livre, em segundos (1–120) |
| `JWT_SECRET` | API | produção | — | **Sim** | Assina e confere a sessão; igual em todas as instâncias |
| `CORS_ALLOWED_ORIGINS` | API | — | `http://localhost:3000`; nenhuma em produção | Não | Origens exatas separadas por vírgula |
| `TRUST_PROXY_HOPS` | API | produção, com rate limit ligado | `0` | Não | Proxies confiáveis à frente da API (0–5) |
| `FRONTEND_PROXY_SECRET` | API | produção, com rate limit ligado | — | **Sim** | Prova que o IP do visitante veio do Next.js; igual nos dois, com 32 caracteres ou mais |
| `CLOUDINARY_CLOUD_NAME` | API | — | — | Não | Conta do Cloudinary; sem ela só o upload falha |
| `CLOUDINARY_API_KEY` | API | — | — | **Sim** | Chave do Cloudinary |
| `CLOUDINARY_API_SECRET` | API | — | — | **Sim** | Secret do Cloudinary |
| `CACHE_REDIS_URL` | API | com cache ou rate limit ligado | — | **Sim** (senha) | Redis do cache e do rate limit |
| `PRODUCT_DETAIL_CACHE_ENABLED` | API | — | `false` | Não | Liga o cache do detalhe de produto; só `true` liga |
| `CACHE_KEY_PREFIX` | API | — | `mkt:cache` | Não | Prefixo das chaves do cache |
| `RATE_LIMIT_ENABLED` | API | — | `false` | Não | Liga o rate limit |
| `RATE_LIMIT_KEY_PREFIX` | API | — | `mkt:rl` | Não | Prefixo dos contadores |
| `RATE_LIMIT_WINDOW_MS` | API | — | `60000` | Não | Janela do contador (1000–3600000) |
| `RATE_LIMIT_LOGIN_MAX` | API | — | `10` | Não | Logins por IP em cada janela |
| `RATE_LIMIT_REGISTER_MAX` | API | — | `10` | Não | Cadastros por IP em cada janela |
| `RATE_LIMIT_CHECKOUT_MAX` | API | — | `20` | Não | Checkouts por usuário em cada janela |
| `RATE_LIMIT_PAYMENT_MAX` | API | — | `20` | Não | Tentativas de pagamento por usuário em cada janela |
| `DELIVERY_REDIS_URL` | Fila; API confere que não é o Redis do rate limit | fila: todos | — | **Sim** (senha) | Redis da fila de deliveries |
| `DELIVERY_QUEUE_PREFIX` | Fila | — | `marketplace-delivery` | Não | Prefixo das filas |
| `DELIVERY_WORKER_CONCURRENCY` | Fila | — | `1` | Não | Jobs simultâneos por worker (1–4) |
| `DELIVERY_DISCOVERY_INTERVAL_MS` | Configurar descoberta | — | `300000` | Não | Intervalo entre descobertas (60000–86400000) |
| `PROVIDER_TIMEOUT_MS` | API, reconciliação | — | `3000` | Não | Prazo de cada chamada ao provider |
| `PROVIDER_MAX_ATTEMPTS` | API, reconciliação | — | `3` | Não | Tentativas por chamada (1–5) |
| `PROVIDER_RETRY_BASE_DELAY_MS` | API, reconciliação | — | `200` | Não | Espera inicial entre tentativas |
| `PROVIDER_RETRY_MAX_DELAY_MS` | API, reconciliação | — | `2000` | Não | Espera máxima entre tentativas |
| `PROVIDER_BREAKER_FAILURE_THRESHOLD` | API, reconciliação | — | `5` | Não | Falhas seguidas que abrem o circuito |
| `PROVIDER_BREAKER_OPEN_MS` | API, reconciliação | — | `30000` | Não | Tempo com o circuito aberto |
| `PAYMENT_PROVIDER_SCENARIO` | API, reconciliação | — | `success` | Não | Cenário do simulador de pagamento; produção só aceita `success` |
| `REFUND_PROVIDER_SCENARIO` | API, reconciliação | — | `success` | Não | Cenário do simulador de refund; produção só aceita `success` |
| `PROVIDER_SIMULATED_LATENCY_MS` | API, reconciliação | — | `2000` | Não | Demora do cenário `slow` |
| `PROVIDER_SIMULATED_HANG_MS` | API, reconciliação | — | `300000` | Não | Demora do cenário `hang` |
| `PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES` | API, reconciliação | — | `10000` | Não | Identidades que o simulador lembra |
| `PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION` | API, reconciliação | produção, enquanto não houver provider real | `false` | Não | Permite o simulador; nunca num deploy real |
| `RECONCILE_MIN_AGE_MS` | Reconciliação | — | `60000` | Não | Idade mínima de um registro para ser tratado |
| `RECONCILE_STALE_AFTER_MS` | Reconciliação | — | `43200000` | Não | Idade a partir da qual vai para revisão manual |
| `RECONCILE_BATCH_SIZE` | Reconciliação | — | `100` | Não | Registros por lote (1–1000) |
| `DEMO_SELLER_PASSWORD` | Catálogo de demonstração | todos | — | **Sim** | Senha inicial das duas lojas; de 12 caracteres a 72 bytes, diferente dos valores publicados no repositório |
| `METRICS_ENABLED` | Todos (o endpoint é só da API) | — | `false` | Não | Liga as métricas; só `true` liga |
| `METRICS_DB_INTERVAL_MS` | API | — | `30000` | Não | Intervalo da coleta do PostgreSQL; inválido usa o padrão |
| `METRICS_DB_TIMEOUT_MS` | API | — | `2000` | Não | Prazo dessa coleta; inválido usa o padrão |
| `METRICS_REMOTE_ADDRESSES` | API | — | nenhum | Não | IPs que podem ler `/metrics` de fora, com o token |
| `METRICS_REMOTE_TOKEN_FILE` | API | — | nenhum | **Sim** (conteúdo) | Caminho do arquivo com o token de `/metrics` |
| `TRACING_ENABLED` | API | — | `false` | Não | Liga os traces; só `true` liga |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | API | — | `http://127.0.0.1:4318/v1/traces` | Não | Destino dos traces |

`tests/env.test.js` falha se uma variável lida em `src/` não estiver nesta tabela
ou nos exemplos. Fora de `src/`, `scripts/api-instance-entry.js` ainda lê
`API_INSTANCE_HOST` para uso local.

## Secrets

- Os exemplos trazem só placeholder ou vazio. A única credencial aceita é a do
  PostgreSQL local do Docker Compose, no `.env.example`.
- Em produção, os valores vêm da plataforma de deploy. O projeto não usa um cofre
  próprio.
- Um secret novo para o JWT pode ser gerado assim:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
```

- **`JWT_SECRET` precisa ser igual em todas as instâncias**: um token emitido por
  uma é conferido pelas outras. Trocar o valor encerra todas as sessões.
- **`FRONTEND_PROXY_SECRET` precisa ser igual na API e no Next.js.** Serve o mesmo
  comando de geração, com outro valor. Se os dois diferirem, a API ignora o IP
  enviado e conta os visitantes pelo endereço do servidor Next.js.
- O token usa HS256 e dura 1 hora, o mesmo prazo do cookie da API. Os dois saem de
  `SESSION_DURATION_SECONDS`, em `src/utils/jwt.ts`.

## Jobs de pedidos não pagos e de demonstração

**`job:orders:cancel-unpaid`** cancela os pedidos em `PENDING_PAYMENT` cujas reservas
já venceram (15 minutos depois do checkout) e devolve a quantidade reservada.

- Um pedido com tentativa em andamento ou capturada não é cancelado.
- A última linha da saída traz só contagens: `cancelled`, `skipped` e `failed`.
- Sai com 1 se algum pedido falhar ou se o banco estiver indisponível.
- No deploy, roda no workflow `Scheduled jobs`, depois da reconciliação.

**`job:demo:catalog`** cria 2 lojas fictícias com 12 produtos em estoque.

- Só inclui o que falta. Nunca atualiza nem apaga: senha, preço, estoque e edições
  feitas pela tela ficam como estão.
- Mudar `DEMO_SELLER_PASSWORD` depois **não** troca a senha das contas já criadas.
- As lojas entram com `vila-moringa@demo.invalid` e `rota-do-cerrado@demo.invalid`.
- Se um desses e-mails for de outro usuário, nada é gravado e o código é
  `DEMO_CATALOG_EMAIL_CONFLICT`.
- Em produção, roda pelo workflow manual `Create demo catalog`. Antes, o responsável
  cria o secret `DEMO_SELLER_PASSWORD` no environment `production`.

## Orçamento de conexões

Cada processo abre o próprio pool. Antes de definir `DATABASE_CONNECTION_LIMIT`,
confira a conta da etapa 10.1:

```text
instâncias da API × connection_limit + conexões dos workers, jobs e ferramentas
  ≤ 80% de max_connections (margem de 20%)
```

Exemplo com 3 instâncias:

| Processo | Conexões |
| --- | --- |
| API: 3 × 10 | 30 |
| Worker de progressão | 5 |
| Worker de descoberta | 2 |
| Reconciliação | 2 |
| `prisma migrate` | 2 |
| Prisma Studio e `psql` | 5 |
| **Total** | **46** |

Num PostgreSQL com `max_connections=100`, o teto é 80, então 46 cabe. Os detalhes
estão em
[Orçamento de conexões](HORIZONTAL_SCALING.md#orçamento-de-conexões).

## CORS

O navegador fala só com o servidor Next.js, que chama a API. Por isso produção não
libera nenhuma origem por padrão. Se um cliente de navegador precisar chamar a API
direto, inclua a origem exata em `CORS_ALLOWED_ORIGINS`, como
`https://loja.example`. São recusados `*`, caminho, query e barra final.

## Frontend

O exemplo está em
[`nextjs-frontend/.env.example`](../../nextjs-frontend/.env.example). Copie para
`.env.local`, que o git ignora.

| Variável | Obrigatória em | Padrão | Secret | Para que serve |
| --- | --- | --- | --- | --- |
| `BACKEND_API_URL` | Todos | — | Não | Endereço da API usado pelo servidor Next.js, em HTTP ou HTTPS |
| `FRONTEND_PROXY_SECRET` | Vercel | — | **Sim** | O mesmo valor da API; acompanha o IP do visitante |
| `NEXT_PUBLIC_DEMO_NOTICE` | — | `false` | Não | `true` mostra em todas as páginas que os pagamentos são simulados |

As duas primeiras são lidas a cada requisição por `lib/server/route-proxy.ts`. Sem
`BACKEND_API_URL`, as rotas `/api` respondem 502. Não use o prefixo `NEXT_PUBLIC_`
em nenhuma delas, porque ele as exporia no navegador.

`NEXT_PUBLIC_DEMO_NOTICE` é lida no build: mudar o valor exige um build novo.

### IP do visitante

O navegador fala com o Next.js, e o Next.js fala com a API. Para a API, portanto,
todos os visitantes chegam do mesmo endereço, e dividiriam a mesma cota de login e
cadastro. Por isso o Next.js envia dois cabeçalhos:

| Cabeçalho | Conteúdo |
| --- | --- |
| `X-Client-IP` | IP do visitante, lido de `x-vercel-forwarded-for`, que a Vercel define |
| `X-Proxy-Secret` | `FRONTEND_PROXY_SECRET` |

- **Só na Vercel** (`VERCEL=1`, definido por ela). Em qualquer outro lugar o
  cabeçalho de origem poderia ser forjado, então nenhum dos dois é enviado.
- A API usa `X-Client-IP` só com o segredo certo e um IP válido. Em qualquer outro
  caso conta por `req.ip`, como antes.
- Cabeçalhos com esses nomes enviados pelo navegador nunca são repassados.

## Deploy: variáveis de cada serviço

O que definir em cada plataforma. Os valores nunca entram no repositório.

**Render (API).** O [`render.yaml`](../../render.yaml) já traz as fixas e gera o
`JWT_SECRET`. Faltam estas, preenchidas no painel:

| Variável | Observação |
| --- | --- |
| `DATABASE_URL` | Neon **com pool** (host com `-pooler`), com `pgbouncer=true` e `connect_timeout=15` |
| `CACHE_REDIS_URL` | Upstash, com `rediss://` |
| `FRONTEND_PROXY_SECRET` | O mesmo valor da Vercel |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Sem elas, só o upload falha |

**Vercel (frontend).** A pasta do projeto é `nextjs-frontend`.

| Variável | Observação |
| --- | --- |
| `BACKEND_API_URL` | Endereço `https://` da API no Render |
| `FRONTEND_PROXY_SECRET` | O mesmo valor do Render |
| `NEXT_PUBLIC_DEMO_NOTICE` | `true`; é lida no build |

**GitHub Actions.** Os secrets ficam no environment `production`; a variável, no
repositório.

| Nome | Tipo | Observação |
| --- | --- | --- |
| `MIGRATION_DATABASE_URL` | Secret | Neon por conexão **direta**, sem `-pooler` nem `pgbouncer=true` |
| `DATABASE_URL` | Secret | A mesma URL com pool do Render, usada pelos jobs |
| `DEMO_SELLER_PASSWORD` | Secret | Senha das lojas de demonstração, usada só pelo workflow `Create demo catalog` |
| `SCHEDULED_JOBS_ENABLED` | Variável | `true` liga o agendamento; a execução manual não depende dela |

A migration precisa da conexão direta porque o Prisma usa um advisory lock de
sessão, que o pool em modo de transação não garante.

## Imagem do backend

O [`Dockerfile`](../Dockerfile) gera uma imagem só. O comando define o processo:

| Processo | Comando |
| --- | --- |
| API (padrão) | `node dist/server.js` |
| Migration | `./node_modules/.bin/prisma migrate deploy` |
| Avanço de deliveries | `node dist/jobs/deliveryStatusUpdater.js` |
| Reconciliação | `node dist/jobs/providerReconciliationJob.js` |
| Cancelamento de pedidos não pagos | `node dist/jobs/unpaidOrderCancellationJob.js` |
| Catálogo de demonstração | `node dist/jobs/demoCatalogJob.js` |
| Worker de progressão | `node dist/jobs/deliveryQueueWorker.js` |
| Worker de descoberta | `node dist/jobs/deliveryDiscoveryRunner.js worker` |
| Configurar descoberta | `node dist/jobs/deliveryDiscoveryRunner.js configure` |

Para subir banco, migration e API localmente, na raiz do repositório, com
`APP_POSTGRES_PASSWORD`, `APP_JWT_SECRET` e `APP_FRONTEND_PROXY_SECRET` definidas no
terminal (o comando da seção [Secrets](#secrets) gera cada valor):

```powershell
docker compose -f docker-compose.app.yml up --build --wait
```

A API responde em `http://127.0.0.1:8070`. O banco fica em memória e some com o
container.
