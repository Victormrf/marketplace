# Escala horizontal — estado em processo e conexões com o banco (etapa 10.1)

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
instâncias, e o rate limiting, que ainda não existe.

### Proposta de rate limiting (não implementada, E4)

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
2. Se nenhuma vagar, o Prisma lança `P2024`. O checkout registra
   `DATABASE_TIMEOUT` e responde 500; as demais rotas respondem 500. Os workers
   tratam `P2024` como transitório e o job é repetido.
3. O readiness usa `maxWait` de 1 s. Com o pool cheio, ele responde 503 antes das
   requisições comuns falharem, e um load balancer com health check tira a
   instância da rotação até o pool aliviar.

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
| CORS | As origens estão fixas em `src/server.ts`; iguais por construção. |

Podem variar por processo: `PORT`, `DATABASE_CONNECTION_LIMIT`,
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
