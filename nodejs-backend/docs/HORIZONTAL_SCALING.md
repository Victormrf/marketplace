# Escala horizontal — estado, conexões, load balancer, falhas e comparação (etapas 10.1 a 10.4)

Preparação para rodar várias instâncias da API e dos workers (fase 10). Esta
etapa não sobe várias instâncias: a análise foi feita pelo código e por testes
com uma instância. Subir as instâncias atrás de um load balancer é a 10.2.

## Inventário de estado em processo

Categorias (decisão E1):

- **A** — sem estado, ou estado já compartilhado (PostgreSQL, Redis, Cloudinary).
- **B** — estado por instância aceitável; só precisa estar documentado.
- **C** — estado que quebra várias instâncias e precisa de correção ou proposta.

| Ponto | Onde | Categoria | Efeito com duas ou mais instâncias | O que fazer |
| --- | --- | --- | --- | --- |
| Circuit breaker por provider | `src/providers/providerResilienceRuntime.ts` | B | Cada instância tem o seu breaker e abre depois de 5 falhas próprias. Com N instâncias, o provider recebe até 5×N falhas antes de todas abrirem, e cada uma fecha no seu tempo. `marketplace_provider_circuit_state` passa a ter um valor por instância. | Aceitar. Nos painéis, ler o estado por instância. Um breaker compartilhado (Redis) só se o provider real exigir. |
| Single-flight do cache | `src/cache/productDetailCache.ts` (`inFlight`) | B | Misses simultâneos do mesmo produto viram até N leituras do banco, uma por instância. | Aceitar; já documentado em `PRODUCT_CACHE.md`. |
| Geração por chave do cache | `src/cache/productDetailCache.ts` (`generations`) | B | Uma leitura que começou antes de uma invalidação **em outra instância** ainda pode gravar o valor antigo, que fica até o TTL de 60 s. Na mesma instância isso não acontece. | Aceitar enquanto o cache estiver desligado por padrão (8.3). Se for ligado com várias instâncias, a proposta é guardar a geração no Redis (`INCR` na invalidação, comparada antes do `SET`). |
| Cliente Redis do cache | `src/cache/productDetailCache.ts` | A | Uma conexão por instância, com o Redis compartilhado. | Contar nas conexões do Redis (uma por instância). |
| Ledger e sequência do simulador | `src/providers/simulatedScenarios.ts` | B | Cada instância tem o seu ledger e a sua sequência de cenários. A idempotência simulada só vale dentro da instância. A referência é derivada do id (sha256), então duas instâncias gravam a mesma referência e o banco continua consistente. | Aceitar: é só simulador. Em produção ele exige o opt-in (abaixo); um provider real guarda o registro do lado dele. |
| Registry de métricas e `/metrics` | `src/observability/metrics.ts` | B | Cada instância expõe os seus contadores. O Prometheus precisa coletar cada instância, não o load balancer. | Na 10.2, um alvo de scrape por instância, com label de instância; agregar com `sum by`. |
| Coletor do PostgreSQL | `src/observability/postgresMetrics.ts` | B | Cada instância consulta `pg_stat_activity` a cada 30 s. O valor é do banco inteiro, então N instâncias publicam o mesmo número: somar dá N vezes o real. Usa o pool da própria instância, sem conexão extra. | Agregar com `max`, nunca `sum`. N consultas leves a cada 30 s são aceitáveis. |
| Cache do readiness | `src/observability/health.ts` | B | Cada instância guarda a resposta por 1 s e tem o seu single-flight. | Aceitar: o readiness é por instância por natureza. |
| Sessão e autenticação | `src/middlewares/authMiddleware.ts`, `src/services/authService.ts`, `src/utils/jwt.ts` | A | O JWT é sem estado (1 h) e o usuário é relido no banco a cada requisição. Não há sessão em memória nem afinidade de instância. | Exige o mesmo `JWT_SECRET` em todas as instâncias. |
| Upload de imagens | `src/config/multerConfig.ts` | A | O multer grava direto no Cloudinary, sem disco local. | Nada. |
| Contexto da requisição | `src/utils/requestContext.ts` | A | `AsyncLocalStorage` por requisição. | Nada. |
| Idempotência do checkout | `src/repositories/checkoutRepository.ts` | A | A chave `Idempotency-Key` é verificada no banco; a repetição em outra instância é reconhecida. | Nada. |
| Worker de progressão | `src/jobs/deliveryQueueWorker.ts` | A | BullMQ no Redis, `jobId` determinístico e transições condicionais no banco. Vários workers dividem a fila. A concorrência (até 4) é por worker. | Contar o pool (abaixo). |
| Scheduler e worker de descoberta | `src/jobs/deliveryDiscovery.ts` | A | O scheduler fica no Redis e `setGlobalConcurrency(1)` vale para todos os processos com o mesmo prefixo. | Usar o mesmo `DELIVERY_QUEUE_PREFIX` em todos. |
| Job de reconciliação | `src/jobs/providerReconciliationJob.ts` | A | Processo curto; duas execuções simultâneas já foram provadas seguras na 9.3. O breaker é por execução. | Nada. |
| Rate limiting | — | Achado (E4) | **Não existe.** Hoje nenhuma instância limita requisições. Um limite em memória, se fosse criado, valeria por instância: N instâncias deixariam passar N vezes o limite. | Proposta abaixo; decisão na 10.2. |
| Variáveis de configuração | todo `src/` | A, com condição | Configuração divergente entre instâncias produz comportamento divergente (tabela abaixo). | Mesmo conjunto de variáveis em todas as instâncias. |

Nenhum item ficou na categoria C. Os dois pontos que podem virar problema
dependem de decisões futuras: a geração do cache, se ele for ligado com várias
instâncias. O rate limiting foi implementado na 10.2 (ver
[Rate limiting compartilhado](#rate-limiting-compartilhado-102-f3-e-f4)).

### Proposta de rate limiting (10.1, E4; implementada na 10.2)

- **Contador compartilhado no Redis**, janela fixa por chave:
  `INCR mkt:rl:<rota>:<identidade>:<janela>` com `PEXPIRE` na primeira
  incrementação, numa única chamada (`MULTI` ou script Lua). Acima do limite,
  responde `429` com `Retry-After` igual ao fim da janela.
- **Identidade:** o `sub` do JWT nas rotas autenticadas e o IP nas públicas. O IP
  só é confiável atrás do load balancer com `trust proxy` configurado (10.2).
- **Rotas primeiro:** login e cadastro (força bruta), checkout e pagamentos
  (escrita cara), depois a listagem de produtos.
- **Falha do Redis:** liberar a requisição e contar numa métrica (fail open), como
  o cache já faz. Bloquear tudo por causa do limitador seria pior que não limitar.
- Usar uma conexão própria, com prefixo próprio, separada da fila e do cache.
  Uma biblioteca pronta seria uma dependência nova, que exige decisão.

## Pool de conexões por processo (E2)

Cada processo (API, worker ou job) cria **um** `PrismaClient` em
`src/config/db.ts`, com um pool próprio. Antes desta etapa o tamanho vinha do
padrão do Prisma: `num_cpus × 2 + 1`, ou 25 nesta máquina de 12 CPUs. Agora ele
é explícito.

| Variável | Valores | Padrão |
| --- | --- | --- |
| `DATABASE_CONNECTION_LIMIT` | Inteiro de 1 a 100 | 10 |
| `DATABASE_POOL_TIMEOUT_S` | Inteiro de 1 a 120 | 10 |

- Os valores entram na `DATABASE_URL` como `connection_limit` e `pool_timeout`
  **só quando a URL não os traz**. Um parâmetro na URL sempre vence. É o caso do
  harness de carga (`connection_limit=5&pool_timeout=10`), que continua com
  prioridade.
- Valor inválido, na variável ou na URL, impede o processo de subir. A mensagem
  nunca repete a URL.
- No início, a API, os dois workers e o job de reconciliação registram
  `database.pool.configured` com `connectionLimit`, `poolTimeoutS` e a origem de
  cada valor (`url`, `env` ou `default`). Nunca registram a URL, o usuário ou o
  host.
- O Prisma Studio e o `prisma migrate` **não** usam `src/config/db.ts`. Eles leem a
  `DATABASE_URL` direto e ficam com o padrão do Prisma, salvo se a URL trouxer
  `connection_limit`.

### Quando o pool se esgota

1. A requisição espera até `pool_timeout` (10 s) por uma conexão livre.
2. Se nenhuma vagar, o Prisma lança `P2024`. Desde a 10.2 a API responde **503
   com `Retry-After: 2`** e corpo `{"error": "Service temporarily unavailable"}`,
   pelo helper `respondPoolExhausted` (`src/controllers/databaseErrorResponse.ts`).
   Ele roda no tratamento de erro de cada controller, logo antes do 500
   genérico, e no `authMiddleware`, que antes respondia 401 para qualquer erro.
   O checkout continua registrando `DATABASE_TIMEOUT` no log e na métrica. Os
   demais erros continuam 500. Os workers tratam `P2024` como transitório e o job
   é repetido.
3. O readiness usa `maxWait` de 1 s e responde 503 com o pool cheio. O Nginx da
   10.2 só tem health check passivo (falha de conexão ou timeout) e não consulta
   o readiness; um 503 da API não tira a instância da rotação.

Com 10 conexões e requisições que duram dezenas de milissegundos, o pool só
esgota com consultas lentas ou com o banco degradado. Nesse caso, aumentar o pool
só desloca a fila para dentro do PostgreSQL.

## Orçamento de conexões

Conexões que cada processo pode abrir, com os valores recomendados para a 10.2:

| Processo | Instâncias | Pool recomendado | Conexões |
| --- | --- | --- | --- |
| API (inclui o coletor de métricas do PostgreSQL e o readiness, que usam o mesmo pool) | 2 ou 3 | 10 | 20 ou 30 |
| Worker de progressão (`DELIVERY_WORKER_CONCURRENCY` até 4) | 1 | concorrência + 1 = 5 | 5 |
| Worker de descoberta (concorrência global 1) | 1 | 2 | 2 |
| Job de reconciliação (sequencial) | 1 por vez | 2 | 2 |
| `prisma migrate` (deploy) | eventual | 2 na URL | 2 |
| Ferramentas: Prisma Studio, `psql` | eventual | Studio com `connection_limit=3` na URL, 2 de `psql` | 5 |
| **Total com 2 instâncias da API** | | | **36** |
| **Total com 3 instâncias da API** | | | **46** |

Sem o `connection_limit` na URL, um único Prisma Studio abriria até 25 conexões
nesta máquina. É o maior risco isolado do orçamento.

Comparação com cada PostgreSQL do projeto, com margem de 20% (uso máximo de 80%
de `max_connections`):

| Banco | `max_connections` | Teto com margem | 2 instâncias (36) | 3 instâncias (46) |
| --- | --- | --- | --- | --- |
| `marketplace_dev` (`docker-compose.yml`) | 100 (padrão; conferido com `SHOW`) | 80 | Cabe (45% do total) | Cabe (58%) |
| `marketplace_scale` (`docker-compose.scale.yml`) | 100 (padrão; não definido no compose) | 80 | Cabe | Cabe |
| `marketplace_load_test` (`docker-compose.load-test.yml`) | 20 | 16 | **Não cabe** com o pool de 10 | **Não cabe** |

O banco de fixtures de carga tem só 20 conexões, e o harness já usa a URL: 5 por
API e 4 do controlador de fixtures. Nele, com a margem de 20%:

| Instâncias da API (harness) | Conexões | Cabe em 16? |
| --- | --- | --- |
| 1 × 5 + 4 | 9 | Sim |
| 2 × 5 + 4 | 14 | Sim |
| 3 × 5 + 4 | 19 | Não; usar `connection_limit=4` (16, no limite) ou 3 (13) |

Notas:

- O usuário da aplicação nos três bancos é superusuário (é o `POSTGRES_USER` da
  imagem), então as 3 conexões reservadas a superusuários não protegem uma sessão
  administrativa. A margem de 20% é o que sobra para isso.
- Os workers e o job, se rodarem sem `DATABASE_CONNECTION_LIMIT`, ficam com 10
  cada. O orçamento acima supõe os valores recomendados. Sem eles, o total com 3
  instâncias seria 30 + 10 + 10 + 10 + 2 + 5 = 67, ainda dentro de 80 no dev e no
  scale.

### Recomendação para a 10.2

- API: `DATABASE_CONNECTION_LIMIT=10`, `DATABASE_POOL_TIMEOUT_S=10` (os padrões).
- Worker de progressão: `DATABASE_CONNECTION_LIMIT` igual à concorrência + 1.
- Worker de descoberta e job de reconciliação: `DATABASE_CONNECTION_LIMIT=2`.
- Prisma Studio, quando usado contra um banco compartilhado:
  `connection_limit=3` na URL.
- Medição de carga com 3 instâncias no banco de fixtures: `connection_limit=4`
  na URL do harness. Mudar o harness é decisão da 10.2.
- Acima de 3 instâncias, ou se o pool da API precisar crescer, o próximo passo é
  um pooler (PgBouncer em modo transação) e não um `max_connections` maior. Isso é
  um container novo e exige decisão.

## Load balancer local (10.2)

```text
cliente ──► nginx 127.0.0.1:8060 ──least_conn──► api-1 127.0.0.1:8061
            (docker-compose.api-lb.yml)      ├─► api-2 127.0.0.1:8062
                                             └─► api-3 127.0.0.1:8063
```

- **Nginx** (`nginx:1.27.3-alpine`) em `docker-compose.api-lb.yml`, publicado só
  em `127.0.0.1:8060`. A configuração versionada fica em
  `infra/nginx/api-lb.conf`. Ele alcança as instâncias pelo
  `host.docker.internal`.
- **Balanceamento:** `least_conn`, com health check passivo
  (`max_fails=1 fail_timeout=10s`). Só uma falha de conexão passa para a próxima
  instância (`proxy_next_upstream error`); uma requisição já enviada, inclusive um
  POST, nunca é repetida.
- **Timeouts (F7):** `proxy_connect_timeout 2s`, `proxy_send_timeout` e
  `proxy_read_timeout` de 15 s, acima dos 9,6 s do pior caso de uma chamada ao
  provider.
- **Cabeçalhos (F6):** o Nginx substitui o `X-Forwarded-For` recebido pelo
  endereço que ele viu, então um cliente não consegue forjar o próprio IP. Ele
  repassa um `X-Request-ID` em formato UUID ou gera um a partir do
  `$request_id`. O `/metrics` responde 404 no balanceador, e as métricas são
  coletadas direto em cada instância.
- **Instâncias (F2):** `node scripts/api-instances.js --count 3 [--log-dir <pasta>]`
  sobe de 1 a 3 processos a partir de `dist/`, nas portas 8061 a 8063, com o
  mesmo ambiente. Só `PORT` e `INSTANCE_ID` (`api-1`, `api-2`, `api-3`) mudam. Se
  `JWT_SECRET` faltar, o script gera um segredo e o passa a todas. Ctrl+C,
  SIGTERM ou a mensagem IPC `{type: "stop"}` encerram todas. Desde a 10.3, uma
  instância que morre não derruba as outras, e cada uma pode ser parada, morta
  ou religada sozinha (ver [Falhas, reinícios e encerramento](#falhas-reinícios-e-encerramento-103)).
- **`X-Instance-Id`:** com `INSTANCE_ID` definido, toda resposta traz o nome da
  instância. Nenhum outro detalhe interno é exposto.

### Subir localmente

```powershell
docker compose -f docker-compose.cache.yml up -d
```

```powershell
docker compose -f docker-compose.api-lb.yml up -d
```

```powershell
npm run build; $env:TRUST_PROXY_HOPS = "1"; node scripts/api-instances.js --count 3
```

### IP real do cliente (`TRUST_PROXY_HOPS`, F6)

`TRUST_PROXY_HOPS` diz ao Express quantos proxies à frente da API são
confiáveis para ler o `X-Forwarded-For` (`app.set("trust proxy", n)`). O padrão é
0: sem confiança, e o `req.ip` é o endereço da conexão. Aceita inteiros de 0 a 5.
Atrás do Nginx local o valor é **1**. Com 1 e a API acessada direto, o cliente
escolheria o próprio IP; por isso as instâncias escutam só em `127.0.0.1`.

O evento `http.completed` registra o `clientIp` (validado com `net.isIP`), e o
rate limiting de login usa o mesmo `req.ip`.

### Resolução só por IPv4 (10.3)

No Docker Desktop, `host.docker.internal` tem um endereço IPv4 e um IPv6 no
`/etc/hosts` do contêiner. Resolvendo o nome na carga da configuração, o Nginx
criava **dois servidores por instância**, e os do IPv6 falham com
`Network unreachable`. Quando as duas tentativas (`proxy_next_upstream_tries 2`)
caíam no IPv6, o cliente recebia 502. Essa era a causa do teste intermitente da
10.2.

A configuração agora pergunta ao DNS do Docker (`resolver 127.0.0.11 ipv6=off`)
e usa `resolve` em cada `server`, com `zone` no upstream (recurso do Nginx OSS
desde a 1.27.3). Fica um servidor IPv4 por instância. O algoritmo, `max_fails`,
`fail_timeout` e `keepalive` não mudaram.

| `test:api-load-balancer`, 10 execuções seguidas | Falhas | 502/504 no Nginx |
| --- | --- | --- |
| Antes (servidores IPv4 + IPv6) | 3 de 10 | 502 por `Network unreachable` |
| Depois, 1ª série | 1 de 10 | um 504 por timeout de conexão (2 s) numa rajada de 24 requisições |
| Depois, 2ª série | 0 de 10 | nenhum erro no log do Nginx |

## Falhas, reinícios e encerramento (10.3)

### Desligamento gracioso da API (G2)

Ao receber o pedido de parada, a API:

1. passa o readiness para **503** `{"status": "draining"}`, sem consultar o
   banco;
2. fecha o listener (conexões novas são recusadas) e responde as requisições em
   andamento com `Connection: close`, para o Nginx não reaproveitar a conexão;
3. espera as requisições em andamento por até `SHUTDOWN_TIMEOUT_MS` (padrão
   15 000, de 1 000 a 120 000, acima do pior caso de 9,6 s), fechando conexões
   keep-alive assim que ficam ociosas;
4. fecha o coletor do PostgreSQL, o tracing, o cache, o rate limiting e o
   Prisma, e sai com código **0**.

Se o prazo estourar, registra `server.shutdown.timeout` (`SHUTDOWN_TIMEOUT`,
com o número de requisições abandonadas), fecha as conexões restantes, dá 1 s
para os recursos e sai com código **3**. Os eventos são `server.stopping`,
`server.stopped` (com a duração) e `server.shutdown.timeout`.

### Como parar no Windows e no Linux (G3)

- **Parada graciosa:** pela mensagem IPC `{type: "stop"}`, que o
  `api-instances.js` envia a cada instância. No Linux, `SIGTERM` e `SIGINT`
  seguem o mesmo caminho. No Windows, um sinal enviado por outro processo
  encerra a instância **sem** passar pelo handler, por isso o caminho gracioso
  local é o IPC (ou Ctrl+C no console da própria API).
- **Queda abrupta:** matar o processo (`SIGKILL`, ou qualquer sinal no Windows).

Controle de uma instância pelo supervisor, por IPC ou por uma linha no stdin
quando rodado no terminal:

| Ação | IPC | stdin |
| --- | --- | --- |
| Parada graciosa | `{type: "stop-instance", index, mode: "graceful"}` | `stop <index>` |
| Queda abrupta | `{type: "stop-instance", index, mode: "kill"}` | `kill <index>` |
| Religar | `{type: "start-instance", index}` | `start <index>` |
| Parar todas | `{type: "stop"}` | `quit` |

O `index` começa em 0 (`api-1`, porta 8061). As respostas IPC são
`instance-ready`, `instance-stopped`, `instance-exited` (queda não pedida) e
`instance-error`.

### Workers de deliveries (G5)

A lógica não mudou. O `closeDeliveryWorker` já espera o job em andamento por até
15 s antes de fechar, e os comandos da fase 7 (`worker:deliveries` e
`worker:deliveries:discovery`) usam esse caminho em `SIGINT`/`SIGTERM`. Como no
caso da API, no Windows só o Ctrl+C no console do worker chega ao handler. Um
worker morto no meio de um job deixa o job `active` até o lock do BullMQ
(30 s) expirar; a verificação de jobs parados de outro worker o devolve à fila
(`maxStalledCount` 1).

### Gerador de tráfego controlado (G1 e G6)

`node scripts/controlled-traffic.js --config <arquivo.json>`. Aceita só
`http://127.0.0.1` ou `localhost` nas portas 8060 a 8069, no máximo **20
requisições por segundo** e **60 s**. A mistura padrão é catálogo 2, carrinho 2
e checkout 1. Cada checkout adiciona um item ao carrinho e cria o pedido com uma
`Idempotency-Key`. Um checkout que recebe 502 ou perde a conexão é repetido com a
**mesma** chave, até 3 vezes. Cada resposta é registrada com status, instância
(`X-Instance-Id`) e duração.

### Resultados medidos (3 instâncias, 15 req/s)

| Cenário | Resultado |
| --- | --- |
| Parada graciosa | O checkout em andamento terminou com 201 na instância que parava (1,27 s de drenagem, código 0). Nenhum 5xx e nenhuma conexão perdida em 280 requisições; nenhuma requisição chegou à instância depois da parada |
| Queda abrupta | Só a requisição em andamento perdeu a conexão. Repetida pelo Nginx com a mesma chave: 201 e um único pedido. Nenhum 502 começou depois da queda em 280 requisições |
| Reinício | Processo pronto em 0,7 s; de volta à rotação em 6,9 s, limitado pelo `fail_timeout` de 10 s. Nenhum 5xx em 400 requisições |
| Prazo de desligamento | Com `SHUTDOWN_TIMEOUT_MS=2000` e uma requisição presa, o processo saiu em 3,0 s com código 3 |
| Workers concorrentes | 3 de progressão e 2 de descoberta, 3 execuções de descoberta e jobs duplicados: 8 deliveries avançaram uma vez cada (16 jobs, nenhum falhou) |
| Worker morto no meio do job | Job reprocessado 60 s depois da queda (`stalledCounter` 1), um único avanço |
| Worker parado com cuidado | O fechamento esperou o job em andamento e devolveu sucesso |
| Integridade | 240 chaves de checkout, 240 pedidos no banco, 240 confirmados ao cliente; reservas e histórico conferem |

## Comparação 1 × 3 instâncias (10.4)

Leituras de produto e catálogo com 2, 5 e 10 VUs em `marketplace_scale`, com 1
instância (8051) e com 3 atrás do Nginx (8060):

- **Sem ganho de vazão nesta carga.** Com 2 VUs, 3 instâncias ficaram 2 a 4 ms
  mais lentas no p50 por causa do salto pelo Nginx (produto: 12,5 contra 10,5
  ms).
- Com 10 VUs e 1 instância, a API usou no máximo 9% de um núcleo e o
  PostgreSQL, 9%. Não há saturação para dividir.
- As consultas por request (produto 4, catálogo 5) são iguais nas duas
  configurações.
- 6 das 12 leituras foram interrompidas por paradas de vários segundos nas
  conexões locais (Docker/loopback), não pela aplicação.
- Os dois checkouts de referência deram o resultado esperado nas duas
  configurações: um pedido e um conflito; uma criação e um replay.
- O cache (H4) não foi medido.

Números, causa das interrupções e hipóteses no
[resumo da 10.4](../../architecture-revamp/10-escala-horizontal/STEP_10_4_SCALE_COMPARISON_SUMMARY.md).

O harness ficou pronto para as rodadas:

- `load:instances` sobe as 3 instâncias em `marketplace_scale` para o Nginx em
  8060;
- cada rodada é escolhida pelo ID do seu ticket em `load/plan.json`;
- o Prometheus (`observability/prometheus.yml`) coleta 8061, 8062 e 8063.

Os comandos estão no [LOAD_TEST_PLAN.md](LOAD_TEST_PLAN.md).

Ao ler os números, lembre que o `read.k6.js` faz 1 s de pausa por iteração:
10 VUs pedem no máximo cerca de 10 req/s. Nesse volume, a diferença entre 1 e
3 instâncias tende a aparecer na latência, não na vazão. Comparar a vazão
máxima exigiria outra carga e outra autorização.

## Rate limiting compartilhado (10.2, F3 e F4)

- **Desligado por padrão** (`RATE_LIMIT_ENABLED=false`). Com `true`, a API
  exige `CACHE_REDIS_URL` e conta no **Redis do cache** (porta 6382), com o prefixo
  próprio `RATE_LIMIT_KEY_PREFIX` (padrão `mkt:rl`). A configuração recusa uma URL
  que aponte para o mesmo host e porta do `DELIVERY_REDIS_URL`.
- **Janela fixa:** `INCR` e `PEXPIRE` numa única transação `MULTI`. A chave é
  `<prefixo>:v1:<rota>:<sha256 da identidade>:<janela>` e expira no fim da janela.
  A identidade nunca fica em claro no Redis.
- **Rotas e identidade:**

| Rota | Identidade | Limite padrão por janela |
| --- | --- | --- |
| `POST /users/login` | IP do visitante (ver abaixo) | `RATE_LIMIT_LOGIN_MAX=10` |
| `POST /users/register` (11.1B) | IP do visitante (ver abaixo) | `RATE_LIMIT_REGISTER_MAX=10` |
| `POST /checkout` | `sub` do JWT | `RATE_LIMIT_CHECKOUT_MAX=20` |
| `POST /orders/:orderId/payment-attempts` | `sub` do JWT | `RATE_LIMIT_PAYMENT_MAX=20` |

  O IP do visitante é o `X-Client-IP` enviado pelo Next.js, quando acompanhado do
  segredo certo, e `req.ip` nos demais casos (11.2). Detalhes em
  [IP do visitante](ENVIRONMENT.md#ip-do-visitante).

  A janela é `RATE_LIMIT_WINDOW_MS` (padrão 60 000, de 1 000 a 3 600 000). Os
  limites vão de 1 a 10 000. Um valor inválido para o carregamento da API.
- **Resposta:** acima do limite, `429` com `Retry-After` igual aos segundos que
  faltam para a janela acabar e corpo `{"error": "Too many requests"}`.
- **Sem token válido**, o checkout e o pagamento não são contados, e a própria
  rota responde 401. O JWT é verificado sem consulta ao banco.
- **Fail open:** se o Redis falha ou passa de 75 ms, a requisição segue. A métrica
  `marketplace_rate_limit_requests_total{route, outcome}` conta `allowed`,
  `blocked` e `error`. O evento `rate_limit.store.failed` (warn,
  `RATE_LIMIT_UNAVAILABLE` ou `RATE_LIMIT_TIMEOUT`) sai no máximo uma vez a cada
  10 s por rota. O cliente reconecta sozinho, com backoff até 30 s.

## Simulador de provider em produção (E3)

Com `NODE_ENV=production`, o simulador de pagamento e refund só sobe com
`PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true`, **inclusive com `success`**. Sem a
variável, a API e o job de reconciliação param no carregamento com uma mensagem
que explica como ativá-la. Os workers de delivery não carregam os providers e não
são afetados. Os cenários de falha continuam recusados em produção mesmo
com o opt-in. O valor aceita só `true` ou `false`.

O harness de carga (`load/control.js` e `load/write-executor.js`) define a
variável ao subir a API. **Um deploy real nunca a define**: até existir um
provider real (fase 11), a API em produção não sobe sem ela.

## Variáveis que precisam ser iguais em todas as instâncias

A lista completa, com padrões e regras por ambiente, está em
[ENVIRONMENT.md](ENVIRONMENT.md).

| Variável | Por quê |
| --- | --- |
| `JWT_SECRET` | Um token emitido por uma instância precisa ser aceito pelas outras. |
| `DATABASE_URL` (banco e usuário) | Todas leem e escrevem o mesmo banco. O pool pode variar por tipo de processo. |
| `DELIVERY_REDIS_URL`, `DELIVERY_QUEUE_PREFIX` | A fila, o scheduler e a concorrência global da descoberta dependem do mesmo Redis e prefixo. |
| `PRODUCT_DETAIL_CACHE_ENABLED`, `CACHE_REDIS_URL`, `CACHE_KEY_PREFIX` | Com valores diferentes, uma instância invalidaria chaves que outra não lê, e valores velhos ficariam até o TTL. |
| `NODE_ENV`, `PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION` | Mesmo comportamento de providers, cookies (`secure`, `sameSite`) e rotas de documentação. |
| `PAYMENT_PROVIDER_SCENARIO`, `REFUND_PROVIDER_SCENARIO` | Num ambiente com simulador, cenários diferentes por instância dariam respostas diferentes à mesma operação. |
| Variáveis de resiliência dos providers (`PROVIDER_*` da 9.2) | Timeout, tentativas e breaker iguais, para o mesmo pior caso por requisição. |
| `RECONCILE_*` | O prazo de revisão manual precisa ser o mesmo para qualquer processo que rode o job. |
| `METRICS_ENABLED`, `CLOUDINARY_*`, `LOG_LEVEL` | Observabilidade e upload consistentes. |
| `RATE_LIMIT_*` | O contador é um só; limites ou janelas diferentes dariam respostas diferentes à mesma identidade. |
| `TRUST_PROXY_HOPS` | Com valores diferentes, a mesma requisição seria contada por IPs diferentes. |
| `CORS_ALLOWED_ORIGINS` | Com origens diferentes, o navegador seria aceito por uma instância e recusado por outra. |

Podem variar por processo: `PORT`, `INSTANCE_ID`, `DATABASE_CONNECTION_LIMIT`,
`DATABASE_POOL_TIMEOUT_S` e `DELIVERY_WORKER_CONCURRENCY`.

## Testes

```powershell
npm run test:database-pool
```

```powershell
npm run test:database-pool:integration
```

```powershell
npm run test:load-api-start
```

- `test:database-pool`: 7 testes unitários. Cobrem o padrão aplicado à URL,
  as variáveis, a prioridade da URL (inclusive mista), os valores inválidos sem
  ecoar a URL, a ausência de `DATABASE_URL`, o log sem credenciais e a falha no
  carregamento.
- `test:database-pool:integration`: 3 testes com `marketplace_dev`. Cada um
  dispara 12 consultas de 300 ms em paralelo pelo cliente real e conta as
  conexões abertas em `pg_stat_activity`. Pico medido: 3 com o limite 3 pela
  variável, 2 com o limite 2 na URL (e 8 na variável) e 10 com o padrão.
- `test:load-api-start`: confere que os dois lançadores do harness passam o
  opt-in e sobe `load/api-entry.js` com `NODE_ENV=production`. A API fica pronta
  com o opt-in e para com a mensagem explicativa sem ele. Nenhuma carga é gerada.
- `test:provider-scenarios` ganhou 2 testes do opt-in: configuração e
  carregamento real do módulo em produção.

### Testes da 10.2

```powershell
npm run test:rate-limit
```

```powershell
npm run test:api-load-balancer
```

- `test:rate-limit`: 13 testes unitários. Cobrem a configuração (desligada por
  padrão, valores inválidos, Redis da fila recusado), a contagem, a janela, o
  `429` com `Retry-After`, as identidades, o fail open com log limitado, o
  helper do `P2024`, o `TRUST_PROXY_HOPS` e o `INSTANCE_ID`.
- `test:api-load-balancer`: 9 testes com 3 instâncias atrás do Nginx, contra
  `marketplace_dev` e o Redis do cache. Exige o PostgreSQL de dev, o Redis do
  cache e o Nginx já de pé. O teste sobe e encerra as instâncias, e para o Redis
  do cache por alguns segundos para checar o fail open. Não fica no
  `run-all-tests`, porque depende do Nginx.

### Testes da 10.3

```powershell
npm run test:instance-shutdown
```

```powershell
npm run test:instance-failures
```

- `test:instance-shutdown`: 7 testes unitários. Cobrem `SHUTDOWN_TIMEOUT_MS`, o
  readiness 503 durante o encerramento, a drenagem que espera uma requisição e
  recusa conexões novas, a drenagem que desiste no prazo, e a validação, o ciclo
  de operações e o resumo do gerador de tráfego.
- `test:instance-failures`: 8 cenários com 3 instâncias atrás do Nginx, contra
  `marketplace_dev` e o Redis da fila (6381, db 15). Exige o PostgreSQL de dev, o
  Redis da fila e o Nginx de pé; leva cerca de 3 minutos (o worker morto espera o
  lock de 30 s do BullMQ). Recusa rodar a descoberta se houver deliveries abertas
  fora das fixtures, porque a descoberta lê o banco inteiro. Não fica no
  `run-all-tests`.
