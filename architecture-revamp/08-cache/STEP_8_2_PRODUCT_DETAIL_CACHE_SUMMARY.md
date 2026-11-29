# Etapa 8.2 — Cache-aside do detalhe de produto

Concluída em 29/11/2026, conforme as decisões D1–D8 da
[proposta da 8.1](STEP_8_1_CACHE_SELECTION_PROPOSAL.md) e o adendo do handoff.
Operação em [PRODUCT_CACHE.md](../../nodejs-backend/docs/PRODUCT_CACHE.md).

## Implementação

- `docker-compose.cache.yml` próprio: Redis 7.4.2 em `127.0.0.1:6382`, 32 MiB,
  `allkeys-lru`, sem persistência e 96 MiB de container. Redis da fila intocado.
- `ioredis` 5.11.1 como dependência direta, mesma versão já resolvida pelo
  BullMQ. O lockfile mudou uma linha.
- Módulo genérico `src/cache/productDetailCache.ts` com `getOrLoad` e
  `invalidate`, injetado no `ProductService` e no `ReviewService` pelo
  construtor. Com a flag desligada, a implementação injetada só chama `load()`.
- `ProductShowcase` em `src/types/product.ts`. A vitrine é montada como objeto
  literal; o valor lido do Redis é validado campo a campo antes do uso.
- Miss com as 2 consultas atuais, acerto com 1 (inventário por `productId`).
  Requisições que compartilham um load em andamento também leem o estoque ao vivo.
- Invalidação por `DEL` depois da escrita em edição e desativação de produto e em
  criação e edição de review de produto. Seller depende só do TTL (D4).
- A invalidação remove a leitura em andamento do single-flight e incrementa uma
  geração da chave; uma leitura iniciada antes dela não grava no Redis.
- Só um UUID recebido já em minúsculas vira chave; qualquer outra forma vai ao
  banco como `bypass`, sem normalização, para a resposta seguir a do PostgreSQL.
- Fail-open com timeout de 75 ms por comando, sem fila offline, reconexão sem
  limite de tentativas com espera exponencial até 30 s e cliente fechado no
  shutdown.
- Quatro métricas novas no registry da 6.2 e três eventos de log, sem IDs ou
  chaves.

## Validação

- `npx tsc --noEmit` e `npm run build` aprovados.
- **Unitários `test:product-cache`: 20/20**, sem Redis real: flag desligada, hit,
  miss, bypass, 404 não cacheado, estoque ao vivo no hit, resposta idêntica com a
  flag ligada e desligada, fail-open por erro e por timeout, valor inválido,
  single-flight com liberação após falha, invalidação após a escrita, falha de
  invalidação sem efeito na escrita, jitter de TTL e métricas. Correções: leitura
  pendente invalidada não grava e uma nova leitura vai ao banco; UUID em
  maiúsculas com o cache preenchido responde como com a flag desligada; reconexão
  sem limite com espera até 30 s.
- **Integração `test:product-cache:integration`: 4/4**, com Redis 6382 e
  `marketplace_dev`: miss seguido de hit, edição de produto invalidando, edição de
  review invalidando e Redis desconectado ou inalcançável (fail-open). Zero chaves
  do prefixo de teste e zero fixtures ao final.
- Integração repetida após as correções: **4/4**.
- Regressões (antes das correções, que só alteram o módulo de cache): catálogo leitura **23/23**, catálogo escrita **19/19**, reviews
  **10/10**, inventário **14/14**, checkout **15/15**, métricas **15/15**,
  tracing **11/11** e logging **20/20**.

## Limitações

- Nenhuma medição comparativa de latência ou carga: fica para a 8.3.
- Criação de review coberta só por teste unitário; a integração exigiria fixture
  de pedido entregue.
- `invalidate` recebe também o motivo (`product` ou `review`), exigido pela métrica
  de invalidação.
- Durante uma queda do Redis, as leituras ficam no PostgreSQL e o cliente tenta
  reconectar indefinidamente, com até 30 s entre tentativas; a volta do cache pode
  levar até esse intervalo depois que o Redis estiver de pé.
- Escritas fora dos services não invalidam; com a flag ligada, a vitrine pode
  ficar até 66 s defasada depois delas.

Sem mudanças em schema, migrations, seed, scripts de escala, carga ou E2E,
frontend ou fila. **Próxima 8.3**, com autorização de carga ainda pendente de
decisão.
