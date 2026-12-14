# Etapa 10.1 — estado local da API e conexões com o banco

Data: 13/12/2026. Branch: `feat/step-10-1-stateless-api-and-db-pool`.

## Resultado

- **Inventário:** nenhum estado em processo impede várias instâncias da API ou
  dos workers. Os pontos por instância são aceitáveis e ficaram documentados
  (categoria B): breaker, single-flight e geração do cache, ledger do simulador,
  registry de métricas, coletor do PostgreSQL e cache do readiness. Não há item
  na categoria C. O rate limiting não existe e ficou como achado, com proposta
  (E4).
- **Pool explícito (E2):** cada processo usa `DATABASE_CONNECTION_LIMIT` (padrão
  10) e `DATABASE_POOL_TIMEOUT_S` (padrão 10). Parâmetros já presentes na
  `DATABASE_URL` têm prioridade. Antes, o padrão do Prisma dava 25 conexões por
  processo nesta máquina.
- **Opt-in do simulador (E3):** com `NODE_ENV=production`, o simulador só sobe
  com `PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true`, inclusive com `success`. O
  harness de carga passa a definir a variável. A pendência transversal que
  bloqueava deploy está resolvida.

Detalhes: [HORIZONTAL_SCALING.md](../../nodejs-backend/docs/HORIZONTAL_SCALING.md).

## Inventário (resumo)

| Categoria | Itens |
| --- | --- |
| A | JWT (com o mesmo `JWT_SECRET`), upload no Cloudinary, contexto por requisição, idempotência do checkout no banco, workers de progressão e descoberta (Redis), job de reconciliação, cliente Redis do cache |
| B | Breaker por provider, single-flight e geração do cache, ledger e sequência do simulador, registry de `/metrics`, coletor do PostgreSQL (agregar com `max`), cache do readiness |
| C | Nenhum |
| Achado | Rate limiting inexistente; proposta de contador compartilhado no Redis para a 10.2 |

## Orçamento de conexões

Valores recomendados: API 10, progressão concorrência + 1 (5), descoberta 2,
reconciliação 2, migrate 2, ferramentas 5.

| Banco | Teto com 20% de margem | 2 instâncias | 3 instâncias |
| --- | --- | --- | --- |
| `marketplace_dev` | 80 | 36 | 46 |
| `marketplace_scale` | 80 | 36 | 46 |
| `marketplace_load_test` (harness, 5 por API + 4) | 16 | 14 | 19: não cabe; usar `connection_limit=4` |

Quando o pool se esgota, a requisição espera 10 s e falha com `P2024`, que vira
500. O readiness, com `maxWait` de 1 s, responde 503 antes disso.

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:database-pool` (novo) | 7/7 |
| `test:database-pool:integration` (novo, `marketplace_dev`) | 3/3; picos medidos 3, 2 e 10 |
| `test:load-api-start` (novo) | 2/2 |
| `test:provider-scenarios` | 19/19 (17 → 19) |
| `test:provider-resilience` | 26/26 |
| `test:provider-resilience:http` | 7/7 |
| `test:provider-reconciliation` | 25/25 |
| `test:provider-reconciliation:integration` | 20/20 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:metrics` | 15/15 |
| `test:tracing` | 11/11 |
| `test:load-plan` | 8/8 |
| `test:load-reference` | 3/3 |
| `test:load-write-executor` | 5/5 |

`npx tsc --noEmit` e `npm run build` passaram. Nenhuma carga foi executada e
`marketplace_scale` não foi acessado.

Um teste da 9.1 mudou, porque garantia o oposto da E3: que o cenário `success`
subia em produção sem nenhuma variável. Ele agora passa o opt-in.

## Propostas para decisão

- **Rate limiting** no Redis, como descrito na documentação (E4, 10.2).
- **Geração do cache no Redis**, se o cache for ligado com várias instâncias.
- **Pool do harness com 3 instâncias:** `connection_limit=4` no banco de
  fixtures, que tem `max_connections=20`.
- **PgBouncer** em modo transação, se a escala passar de 3 instâncias ou se o
  pool da API precisar crescer. Seria um container novo.

## Limitações

- A análise e os testes usam uma instância (E5). O comportamento com várias
  instâncias foi deduzido do código, não medido.
- O Prisma Studio e o `prisma migrate` não passam por `src/config/db.ts`. O pool
  deles depende de `connection_limit` na URL.
- O orçamento supõe os valores recomendados nos workers. Sem
  `DATABASE_CONNECTION_LIMIT`, cada worker abre até 10 conexões.
- O `max_connections` de produção não é conhecido; ele entra na fase 11.
