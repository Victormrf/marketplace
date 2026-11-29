# Etapa 8.1 — Proposta do primeiro endpoint para cache

27/11/2026. Documento de decisão para o orquestrador; nenhum código, configuração
ou container foi alterado. Fontes: [análise da baseline](../../nodejs-backend/docs/LOAD_BASELINE_ANALYSIS.md),
[relatório da 5.2](../../nodejs-backend/docs/LOAD_BASELINE_REPORT.md),
[métricas da 6.2](../06-observabilidade/STEP_6_2_BASIC_METRICS_SUMMARY.md),
[fila de deliveries](../../nodejs-backend/docs/DELIVERY_QUEUE.md) e leitura do código.

## 1. Recomendação

Cachear somente o **detalhe de um produto**, `GET /products/:productId` com um único ID,
como **experimento atrás de flag desligada por padrão**. Fica em cache a parte de vitrine
(produto, nome da loja e média de avaliações); o **estoque continua lido do PostgreSQL**
a cada resposta. Armazenamento em um **Redis dedicado ao cache**, separado da fila.
A evidência não prova gargalo: o ganho esperado e mensurável é em consultas evitadas,
não em latência. Se o orquestrador exigir gargalo comprovado, o resultado correto é
não fazer cache agora (seção 6, decisão D1).

## 2. Comparação dos candidatos

Nenhum `EXPLAIN` foi executado: o container `marketplace-postgres-1` (`marketplace_dev`)
estava parado e o handoff proíbe subi-lo só para isso. Custos abaixo vêm da leitura das
consultas Prisma e dos índices do schema; latências são da 5.2 (dataset `small`, 5 GETs).

| Candidato | Público ou por usuário | Custo da consulta (código) | Medido na 5.2 | Volatilidade (escritas) | Risco de dado velho |
| --- | --- | --- | --- | --- | --- |
| Detalhe `GET /products/:productIds` ([productController.ts:196](../../nodejs-backend/src/controllers/productController.ts#L196)) | Público, sem sessão | 2 consultas: `findFirst` com joins de seller e inventory ([productRepository.ts:134](../../nodejs-backend/src/repositories/productRepository.ts#L134)) e `groupBy` de reviews ([productRepository.ts:141](../../nodejs-backend/src/repositories/productRepository.ts#L141)) | Node: p50 12,24 ms (5/5). k6 smoke: p50 10,08 ms | Vitrine: baixa (edição de produto, seller, review). Estoque: alta (cada checkout e reposição) | Vitrine: baixo. Estoque: médio, resolvido lendo-o ao vivo |
| Listagens `GET /products`, `/search`, `/category/:category`, `/seller/:sellerId` ([productController.ts:132-194](../../nodejs-backend/src/controllers/productController.ts#L132)) | Público | 3 consultas: `count`, `findMany` paginado, `groupBy` ([productService.ts:139](../../nodejs-backend/src/services/productService.ts#L139)). `search` usa `contains` insensível sem índice adequado (hipótese de varredura) | k6 smoke: filtered 12,7–14,8 ms, search 13,8 ms, unavailable 18,9 ms | Alta: qualquer produto novo, edição ou mudança de estoque altera páginas e totais; filtro `inStock` depende de estoque | Médio. Invalidação precisa ser ampla (por filtro e página), espaço de chaves grande (busca livre) |
| Reviews `GET /products/:productId/reviews` ([reviewController.ts:117](../../nodejs-backend/src/controllers/reviewController.ts#L117)) | Público | 3 consultas: `count`, `findMany`, `groupBy` por rating ([reviewRepository.ts:145](../../nodejs-backend/src/repositories/reviewRepository.ts#L145)) | Não medido | Baixa: criação e edição de review | Baixo, mas sem evidência de volume ou custo |
| Dashboard summary ([dashboardController.ts:96](../../nodejs-backend/src/controllers/dashboardController.ts#L96)) | Privado por seller | 2 agregações + lookup do seller ([dashboardRepository.ts:37](../../nodejs-backend/src/repositories/dashboardRepository.ts#L37)) | Node: p50 11,79 ms (5/5) | Média: muda quando uma delivery vira `DELIVERED` (worker da fase 7); faixa padrão termina em "agora" ([dashboardService.ts:23](../../nodejs-backend/src/services/dashboardService.ts#L23)) | Alto: chave por seller e período, invalidação vinda do worker, dado financeiro privado |

Escolha do detalhe: é o experimento indicado pela 5.3 para cache, tem chave natural
(um UUID), poucas escritas de vitrine e um caminho de invalidação curto. Listagens
ficam para a 8.3 só se houver ganho medido no detalhe. Dashboard fica fora: privado,
dependente do tempo e com invalidação acoplada ao worker.

## 3. Desenho proposto

### O que fica em cache e o que não fica

| Campo do `ProductReadDto` ([productService.ts:112](../../nodejs-backend/src/services/productService.ts#L112)) | Em cache |
| --- | --- |
| `id`, `sellerId`, `name`, `reference`, `description`, `priceInCents`, `currency`, `category`, `image` | Sim |
| `sellerName` (`seller.storeName`) | Sim |
| `averageRating` | Sim |
| `inventory.onHandQuantity`, `reservedQuantity`, `availableQuantity`, `isAvailable` | **Não**: lido a cada resposta por `inventory.findUnique({ productId })`, índice único |

No acerto, a resposta custa uma consulta por chave única em vez de duas (join + agregação).
Checkout ([checkoutRepository.ts:323](../../nodejs-backend/src/repositories/checkoutRepository.ts#L323)),
carrinho ([cartRepository.ts:108](../../nodejs-backend/src/repositories/cartRepository.ts#L108))
e ajustes de estoque não passam pelo cache e continuam com os locks e verificações atuais.
Nenhum caminho de checkout ou estoque precisa invalidar o cache.

Consequência residual: o estoque exibido é o do instante da leitura, como hoje. Uma
alternativa que cacheia o DTO inteiro (zero consultas no acerto) exibiria estoque velho
por até o TTL: produto esgotado aparece como disponível e a adição ao carrinho ou o
checkout recusa com conflito; produto reposto aparece indisponível. Essa alternativa
exigiria invalidar no checkout depois do commit e fica como decisão D3.

### Escopo do endpoint

- Somente o caminho de um ID ([productController.ts:199](../../nodejs-backend/src/controllers/productController.ts#L199)).
  A variante com vários IDs separados por vírgula e paginação não é cacheada. O frontend
  pede o detalhe com um único ID ([catalog.ts:52](../../nextjs-frontend/services/catalog.ts#L52)),
  então o escopo cobre o uso atual da página de produto.
- 404 não é cacheado: evita esconder um produto recém-criado e não exige invalidar
  em `createProduct` ([productService.ts:220](../../nodejs-backend/src/services/productService.ts#L220)).
- Produto ou seller inativo continua 404 via `buildWhere` no miss ([productRepository.ts:60](../../nodejs-backend/src/repositories/productRepository.ts#L60)).

### Chaves

- Formato: `mkt:cache:v1:product-detail:<productId>`.
- `v1` muda quando o formato do valor mudar; entradas antigas expiram pelo TTL, sem `SCAN`.
- `productId` só vira chave se for UUID válido, em minúsculas; qualquer outro valor vai
  direto ao banco, sem tocar o cache. Isso limita o espaço de chaves a produtos reais.
- Nenhum dado de sessão, usuário ou papel na chave ou no valor: o endpoint é público e
  não lê `req.user`.

### TTL e tolerância

- TTL de **60 s com jitter de ±10%**. Tolerância aceita: nome, preço, descrição, nome da
  loja ou média de avaliações até 60 s defasados quando uma invalidação falhar.
- Preço defasado não afeta cobrança: o checkout recalcula a partir do banco.

### Invalidação

Remoção da chave (`DEL`) no service, **depois** que a escrita retorna (commit concluído).
Falha de invalidação é registrada em log e métrica e não muda a resposta da escrita.

| Escrita | Service e método | Repositório | Commit antes do `DEL` | Invalida |
| --- | --- | --- | --- | --- |
| Edição de produto | `ProductService.updateProduct` ([productService.ts:252](../../nodejs-backend/src/services/productService.ts#L252)) | `updateProduct` ([productRepository.ts:216](../../nodejs-backend/src/repositories/productRepository.ts#L216)) | Sim, instrução única | Chave do produto |
| Desativação de produto | `ProductService.deactivateProduct` ([productService.ts:295](../../nodejs-backend/src/services/productService.ts#L295)) | `deactivateProduct` ([productRepository.ts:223](../../nodejs-backend/src/repositories/productRepository.ts#L223)) | Sim, instrução única | Chave do produto |
| Review de produto criada | `ReviewService.create` ([reviewService.ts:91](../../nodejs-backend/src/services/reviewService.ts#L91)) | `create` ([reviewRepository.ts:98](../../nodejs-backend/src/repositories/reviewRepository.ts#L98)) | Sim | Chave do produto, só quando o alvo é produto |
| Review editada (nota) | `ReviewService.update` ([reviewService.ts:185](../../nodejs-backend/src/services/reviewService.ts#L185)) | `update` ([reviewRepository.ts:108](../../nodejs-backend/src/repositories/reviewRepository.ts#L108)) | Sim | Chave do `productId` da review, se houver |
| Nome da loja alterado | `SellerService.updateSellerProfile` ([sellerService.ts:113](../../nodejs-backend/src/services/sellerService.ts#L113)) | `update` ([sellerRepository.ts:58](../../nodejs-backend/src/repositories/sellerRepository.ts#L58)) | Sim | Todos os produtos do seller (ver abaixo) |
| Seller desativado | `SellerService.deactivateSeller` ([sellerService.ts:124](../../nodejs-backend/src/services/sellerService.ts#L124)) | `deactivate` ([sellerRepository.ts:82](../../nodejs-backend/src/repositories/sellerRepository.ts#L82)) | Sim | Todos os produtos do seller |
| Usuário seller desativado | `UserService.deactivate` ([userService.ts:113](../../nodejs-backend/src/services/userService.ts#L113)) | `deactivateWithSeller` ([userRepository.ts:88](../../nodejs-backend/src/repositories/userRepository.ts#L88)) | Sim, `$transaction` retorna após commit | Todos os produtos do seller |

Não invalidam (estoque fora do cache): reserva no checkout ([checkoutRepository.ts:450](../../nodejs-backend/src/repositories/checkoutRepository.ts#L450)),
reposição e ajuste ([inventoryService.ts:98](../../nodejs-backend/src/services/inventoryService.ts#L98),
[inventoryRepository.ts:106](../../nodejs-backend/src/repositories/inventoryRepository.ts#L106)).
O código atual não tem caminho de liberação, confirmação ou expiração de reserva; se
surgir, também não afetará o cache. Reviews de seller não entram no `averageRating` do produto.

Mudanças por seller afetam N produtos. Primeira versão proposta: **depender do TTL**
(até 60 s), porque checkout e carrinho já recusam seller inativo pelo banco. Alternativa
para D4: um conjunto `mkt:cache:v1:seller-products:<sellerId>` com as chaves gravadas, apagado
junto com seus membros.

Proteção do TTL: qualquer invalidação perdida, e a corrida em que um miss lê o banco antes
de uma escrita e grava o valor velho depois do `DEL`, ficam limitadas a 60 s.

### Armazenamento

| Opção | Conflito com a fila (`noeviction`, 64 MiB) | Avaliação |
| --- | --- | --- |
| Mesma instância e banco lógico da fila | Cache disputa os 64 MiB; cheio, o Redis recusa escritas, inclusive publicações de jobs | Rejeitada |
| Mesma instância, banco lógico separado (`/1`) | `maxmemory` e política são por instância, não por banco: o mesmo conflito | Rejeitada |
| Mesma instância com `volatile-lru` | BullMQ exige `noeviction`; locks de job têm expiração e passariam a ser candidatos a despejo, causando jobs travados ou reprocessados. Também altera o Redis da fila | Rejeitada |
| **Instância Redis dedicada ao cache** | Nenhum: memória e política isoladas | **Recomendada** |
| LRU em memória do processo | Nenhum, sem container | Viável para um processo; na fase 10, com várias instâncias, a invalidação ficaria local a cada uma. Alternativa em D2 |

Configuração sugerida para a instância dedicada (para a 8.2, não implementada): mesma
imagem `redis:7.4.2-alpine` já usada, `127.0.0.1:6382`, `maxmemory 32mb`,
`maxmemory-policy allkeys-lru`, sem AOF/RDB, `mem_limit` próximo de 96 MiB. Cliente
`ioredis`, já presente no lockfile como dependência transitiva do BullMQ; uso direto exige
declará-lo no `package.json`.

### Cache indisponível

- **Fail-open:** erro, timeout ou Redis desconectado levam ao caminho atual no PostgreSQL;
  a resposta não muda nem vira 5xx.
- Timeout curto por comando (ordem de 50–100 ms, a definir na 8.2), sem fila offline do
  cliente, para que um Redis lento não acumule latência.
- Gravação no cache após o miss é melhor esforço e não bloqueia a resposta.
- `/health/ready` **não** depende do cache; a API sobe sem Redis.
- Métrica de erro e log sem chave completa nem payload.

### Stampede

- **Single-flight em processo:** um `Map<chave, Promise>` faz requisições simultâneas pelo
  mesmo produto, no mesmo processo, aguardarem uma única leitura do banco.
- Jitter do TTL evita expiração sincronizada de produtos populares.
- Sem lock distribuído agora. Com N instâncias (fase 10), o pior caso é N leituras
  simultâneas por chave, aceitável para uma consulta de ~10 ms.

## 4. Plano de medição para a 8.3

Métricas novas, no mesmo registry da 6.2 e sem IDs em labels:

| Métrica | Labels |
| --- | --- |
| `marketplace_cache_requests_total` | `cache="product_detail"`, `result="hit" \| "miss" \| "error" \| "bypass"` |
| `marketplace_cache_operation_duration_seconds` | `operation="get" \| "set" \| "del"`, `outcome` |
| `marketplace_cache_invalidations_total` | `reason="product" \| "review" \| "seller"`, `outcome` |
| `marketplace_cache_singleflight_shared_total` | `cache="product_detail"` |

Comparação antes/depois:

- Latência: `marketplace_http_request_duration_seconds` com `route="/products/:productIds"`.
  O template agrega um e vários IDs; a taxa de acerto vem da métrica do cache, não da rota.
- Consultas evitadas: delta de `marketplace_prisma_queries_total` por request com a flag
  desligada e ligada. Esperado: 2 por request sem cache, 1 por acerto.
- Reaproveitar o experimento "produto popular" da fase 5 (`popular-one` em
  [plan.json](../../nodejs-backend/load/plan.json), harness Node), com mesmo produto,
  dataset, pausas e executor, primeiro com a flag desligada e depois ligada. O primeiro
  GET com a flag ligada é miss e deve ser reportado separado dos acertos.
- Medir também o custo de consistência: invalidações bem e malsucedidas e a defasagem
  observada após uma edição.

Exigem autorização própria: qualquer execução em `marketplace_scale`, qualquer rodada do
harness ou do k6, e qualquer número de amostras maior que o da baseline. Sem autorização,
a 8.3 só pode fazer um smoke sequencial curto em `marketplace_dev`, como na 6.2, que
confirma funcionamento mas não sustenta conclusão de latência.

## 5. Riscos e custo de consistência

- **Ganho pode não aparecer na latência.** Com p50 de ~10–12 ms no `small`, 5 amostras e
  máquina compartilhada, a diferença de um acerto (Redis + consulta por chave única) pode
  ficar dentro do ruído. O ganho verificável é em consultas evitadas.
- **Dado de vitrine defasado** por até 60 s quando a invalidação falhar ou na corrida
  miss/escrita. Preço exibido pode divergir do cobrado nesse intervalo; o checkout segue
  o banco.
- **Mudanças por seller** dependem só do TTL na primeira versão: loja desativada pode ter
  produtos visíveis por até 60 s, sem permitir compra.
- **RAM do host.** A 6.3 registrou ~307 MiB livres no menor ponto. Um container a mais é
  pouco, mas compete com PostgreSQL, Redis da fila e observabilidade.
- **Escopo estreito.** Um endpoint só, ID único; a implementação deve ficar isolada
  (decorador no service ou repositório de leitura) e removível desligando a flag.
- **Sem atomicidade PostgreSQL+Redis**, mesma premissa da fase 7.

## 6. Decisões reservadas ao orquestrador

| # | Decisão | Proposta |
| --- | --- | --- |
| D1 | Fazer cache agora sem gargalo comprovado, como experimento medido | Sim, atrás de flag desligada por padrão |
| D2 | Tecnologia: Redis dedicado ou LRU em processo | Redis dedicado |
| D3 | Escopo do valor: vitrine com estoque ao vivo ou DTO inteiro | Vitrine com estoque ao vivo |
| D4 | Invalidação por seller: só TTL ou conjunto de chaves por seller | Só TTL na 8.2 |
| D5 | Novo container e novo arquivo Compose para o cache | Aprovar, porta 6382, sem persistência |
| D6 | Declarar `ioredis` como dependência direta | Aprovar, mesma versão do lockfile (5.11.1) |
| D7 | TTL e jitter | 60 s ± 10% |
| D8 | Nome e padrão da flag | `PRODUCT_DETAIL_CACHE_ENABLED=false` |

## 7. Perguntas em aberto

1. A 8.3 pode reutilizar o experimento de produto popular em `marketplace_scale`, com
   autorização de carga própria, ou deve se limitar a um smoke em `marketplace_dev`?
2. Para a 8.3, vale rodar `EXPLAIN` do `findFirst` e do `groupBy` em `marketplace_dev`
   (exige iniciar o PostgreSQL local), para registrar o plano antes do cache?
3. O Redis do cache deve entrar no Compose de observabilidade ou ter Compose próprio, como
   a fila?
