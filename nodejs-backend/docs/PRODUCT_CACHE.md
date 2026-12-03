# Cache do detalhe de produto — etapa 8.2

Cache-aside da vitrine de `GET /products/:productIds` com **um único ID**, atrás de
`PRODUCT_DETAIL_CACHE_ENABLED`, desligado por padrão. Decisões em
[STEP_8_1_CACHE_SELECTION_PROPOSAL.md](../../architecture-revamp/08-cache/STEP_8_1_CACHE_SELECTION_PROPOSAL.md).

## O que fica em cache

| Em cache (`ProductShowcase`) | Fora do cache |
| --- | --- |
| `id`, `sellerId`, `sellerName`, `name`, `reference`, `description`, `priceInCents`, `currency`, `category`, `image`, `averageRating` | `inventory.*` e `isAvailable`, lidos do PostgreSQL em toda resposta |

- Miss: as 2 consultas atuais (`findFirst` com seller e inventory, e média das
  reviews). A vitrine é montada campo a campo para o cache; o estoque do mesmo
  registro vai para a resposta.
- Acerto: 1 consulta, o inventário por `productId` (índice único).
- A resposta é idêntica com a flag ligada ou desligada.
- Não entram em cache: a variante com vários IDs, 404 e qualquer ID que não seja
  um UUID já em minúsculas, como maiúsculas ou espaços (`bypass`). O ID não é
  normalizado: a resposta é sempre a do PostgreSQL para o ID exato recebido.
- Checkout, carrinho e inventário não passam pelo cache.

## Redis dedicado

Compose próprio, isolado do Redis da fila (`noeviction`): `redis:7.4.2-alpine`,
somente `127.0.0.1:6382`, `maxmemory 32mb`, `allkeys-lru`, sem AOF e sem RDB,
container limitado a 96 MiB e 0,5 CPU. Sem volume: parar o container descarta o
cache, o que é esperado.

Na raiz, em PowerShell:

```powershell
docker compose -f docker-compose.cache.yml up -d
```

```powershell
docker compose -f docker-compose.cache.yml down
```

Não usar `FLUSHALL`/`FLUSHDB`. Para descartar entradas, apagar só o prefixo
desejado ou parar o container.

## Variáveis

| Variável | Padrão | Regra |
| --- | --- | --- |
| `PRODUCT_DETAIL_CACHE_ENABLED` | `false` | Só o texto `true` liga o cache |
| `CACHE_REDIS_URL` | — | Obrigatória com a flag ligada; `redis:`/`rediss:`, host e DB 0–15 |
| `CACHE_KEY_PREFIX` | `mkt:cache` | Minúsculas, números, `:` e `-`, até 80 caracteres, sem `:` no fim |

```powershell
$env:PRODUCT_DETAIL_CACHE_ENABLED='true'
$env:CACHE_REDIS_URL='redis://127.0.0.1:6382/0'
```

Configuração inválida com a flag ligada impede a API de iniciar. Redis fora do ar
não impede.

## Chave, TTL e invalidação

- Chave: `<prefixo>:v1:product-detail:<uuid>`, só para UUID recebido já em
  minúsculas. Nenhum dado de sessão, usuário ou papel.
- TTL: 60 s ± 10% (54–66 s), em milissegundos (`PX`). Acerto não renova o TTL.
- `DEL` depois que a escrita retorna, em `ProductService.updateProduct`,
  `ProductService.deactivateProduct`, `ReviewService.create` e
  `ReviewService.update` (só reviews de produto).
- Mudanças de seller (nome da loja, desativação) **não** invalidam: expiram
  pelo TTL.
- Escritas fora dos services (seed, scripts de escala, fixtures de E2E e carga)
  não invalidam. Com a flag ligada, a vitrine pode ficar até 66 s defasada depois
  delas.

## Falhas e concorrência

- **Fail-open:** erro, timeout ou desconexão do Redis levam ao PostgreSQL, sem 5xx.
- Timeout por comando: **75 ms** (`commandTimeout` do ioredis e um limite próprio
  no módulo). Sem fila offline e sem retry por comando.
- Reconexão: **sem limite de tentativas**, com espera exponencial a partir de
  200 ms (200, 400, 800 ms...) até no máximo **30 s** entre tentativas. Enquanto o
  Redis estiver fora, as leituras seguem no PostgreSQL; quando ele volta, o cache
  volta a ser usado sem reiniciar a API. Cada tentativa falha gera um log
  `cache.connection.failed`, no máximo um a cada 30 s em uma queda longa.
- Comandos enviados antes de a conexão ficar pronta falham e caem no PostgreSQL.
- Gravação após o miss é melhor esforço e não atrasa a resposta.
- Single-flight em processo: misses simultâneos do mesmo produto compartilham uma
  leitura do banco; a entrada é liberada em `finally`, inclusive em falha. Uma
  invalidação remove a entrada, então leituras posteriores fazem uma leitura nova.
- `/health/ready` não depende do cache. O shutdown da API fecha o cliente.

## Métricas e logs

No registry da 6.2 (`METRICS_ENABLED=true`), sem IDs nem chaves em labels:

| Métrica | Labels |
| --- | --- |
| `marketplace_cache_requests_total` | `cache=product_detail`, `result=hit\|miss\|error\|bypass` |
| `marketplace_cache_operation_duration_seconds` | `operation=get\|set\|del`, `outcome=success\|error\|timeout` |
| `marketplace_cache_invalidations_total` | `reason=product\|review`, `outcome=success\|error\|timeout` |
| `marketplace_cache_singleflight_shared_total` | `cache=product_detail` |

Logs `cache.operation.failed`, `cache.invalidation.failed` e
`cache.connection.failed`, com códigos `CACHE_UNAVAILABLE`, `CACHE_TIMEOUT` ou
`CACHE_INVALID_VALUE`, sem chave nem payload. Um valor inválido no Redis é
tratado como miss e regravado.

## Testes

| Script | Requisitos |
| --- | --- |
| `npm.cmd run test:product-cache` | Nenhum serviço externo; também roda em `test:all` |
| `npm.cmd run test:product-cache:integration` | Redis do cache em `127.0.0.1:6382` e PostgreSQL `marketplace_dev` em `127.0.0.1:5433` |

A integração usa um prefixo aleatório `test-product-cache-<uuid>`, fixtures
próprias e remove só as chaves desse prefixo. Ela não entra em `test:all`, como os
testes de integração da fila, para não exigir o Redis do cache em toda execução.

## Limites

- Ganho medido em consultas evitadas (ver abaixo); latência em escala ainda não
  foi medida.
- Sem atomicidade PostgreSQL+Redis: uma invalidação perdida fica defasada até o
  TTL. Na mesma instância, um miss que leu o banco antes de uma invalidação não
  grava o valor (geração por chave) e novas leituras não se juntam a ele. Entre
  instâncias diferentes essa corrida continua possível, limitada ao TTL.
- Single-flight é por processo; com várias instâncias, cada uma faz sua leitura.

## Resultados medidos na 8.3

Em `marketplace_dev`, sem carga, uma amostra por caso. Detalhes em
[STEP_8_3_CACHE_MEASUREMENT_SUMMARY.md](../../architecture-revamp/08-cache/STEP_8_3_CACHE_MEASUREMENT_SUMMARY.md).

| Medida | Resultado |
| --- | --- |
| Comandos SQL por request (`marketplace_prisma_queries_total`) | 4 sem cache, 4 no miss e 1 no acerto. As "2 consultas" acima são chamadas Prisma; o `findFirst` com relações emite 3 comandos |
| Edição com o Redis de pé | GET seguinte já com o valor novo |
| Invalidação perdida (escritor sem conexão) | Valor antigo servido por 63,2 s, com 62,3 s de TTL restante na edição |
| Redis parado durante a edição | Nenhuma defasagem: sem persistência, o Redis volta vazio |
| Redis parado durante leituras | Todas as respostas 200; resultado `error` no contador |
| Volta do cache após uma queda de ~5 s | Primeiro acerto 270 ms depois de o Redis ficar saudável |
| Memória do Redis do cache | ~1,1 MiB usados de 32 MiB; container ~4,6 MiB |

Latência, oráculo SQL e recursos em `marketplace_scale` não foram medidos: as rodadas
dependem de uma mudança no harness ainda não aprovada.
