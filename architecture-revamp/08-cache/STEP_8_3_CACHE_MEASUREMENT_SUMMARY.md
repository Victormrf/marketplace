# Etapa 8.3 — Medição do cache do detalhe de produto

01/12/2026. Medição parcial. As duas rodadas autorizadas em `marketplace_scale`
**não foram executadas**: o harness não consegue registrar os dois tickets da 8.3
sem mudanças em `load/`, que dependem de aprovação (seção 6). Tudo o que foi medido
veio de `marketplace_dev`, sem carga. Base: [proposta da 8.1](STEP_8_1_CACHE_SELECTION_PROPOSAL.md),
[resumo da 8.2](STEP_8_2_PRODUCT_DETAIL_CACHE_SUMMARY.md) e
[PRODUCT_CACHE.md](../../nodejs-backend/docs/PRODUCT_CACHE.md).

## 1. Resultado

- **Medido:** o cache reduz as consultas por request de **4 para 1** no acerto; o
  miss mantém as 4 de hoje. O valor esperado no handoff (2/2/1) contava chamadas
  Prisma; o contador conta comandos SQL, e o `findFirst` com relações emite 3.
- **Não medido:** ganho de latência em escala. Em `marketplace_dev` (3 produtos) as
  consultas levam menos de 0,1 ms no banco, e as poucas latências HTTP observadas
  (8–16 ms) não permitem separar ganho de ruído.
- Consistência dentro do esperado: invalidação imediata, defasagem máxima medida de
  63,2 s após invalidação perdida e fail-open sem nenhum 5xx.

## 2. Antes e depois

| Medida | Flag desligada | Flag ligada: miss | Flag ligada: acerto | Origem |
| --- | --- | --- | --- | --- |
| Consultas SQL por request (`marketplace_prisma_queries_total`) | **4** | **4** | **1** | Medido, dev |
| Latência HTTP | — | 165 ms (1 amostra, primeira chamada do processo) | 12 ms (1 amostra) | Medido, dev; não comparável |
| Resultado no cache | — | `miss` | `hit` | Medido, dev |
| Respostas válidas (oráculo SQL) | Não executado | Não executado | Não executado | Rodadas bloqueadas |
| p50, mínimo e máximo em escala | Não executado | Não executado | Não executado | Rodadas bloqueadas |

Os 165 ms do miss incluem a primeira consulta do processo (conexão do Prisma); a
baseline da 5.2 já registrava essa primeira chamada mais lenta. Não é custo do cache.

## 3. Planos de consulta (`EXPLAIN (ANALYZE, BUFFERS)`, marketplace_dev)

SQL capturado dos eventos do Prisma para o produto do seed
`00000000-0000-0000-0000-000000000401`. Dataset: 3 produtos, 2 sellers, 3
inventários, 2 reviews.

| Leitura | Comandos SQL | Plano | Execução no banco |
| --- | --- | --- | --- |
| `findFirst` (produto com seller e inventory) | 3: produto com join de seller para o filtro `isActive`; `seller` por `id IN`; `inventory` por `productId IN` | Nested Loop com Seq Scan em `product` e `seller`; depois Seq Scan em `seller` e em `inventory` | 0,042 + 0,008 + 0,009 ms; 1–2 buffers por comando, todos em cache |
| `groupBy` da média de reviews | 1 | GroupAggregate sobre Seq Scan em `review` | 0,036 ms; 1 buffer |
| `inventory.findUnique` (acerto) | 1 | Limit sobre Seq Scan em `inventory` | 0,009 ms; 1 buffer |

O que os planos indicam:
- Com 3 linhas por tabela, o planejador prefere Seq Scan; os índices únicos de
  `product.id` e `inventory.productId` não aparecem. **Hipótese:** em escala, os
  planos mudam para Index Scan, e só uma rodada em `marketplace_scale` mostraria o
  custo real.
- O acerto troca 4 comandos (3 do `findFirst` + 1 do `groupBy`) por 1 leitura por
  chave única. O ganho medido é em número de comandos e idas ao banco, não em tempo
  de execução no PostgreSQL.

## 4. Custo de consistência (marketplace_dev, flag ligada)

API compilada em processo, HTTP real, prefixo `measure-8-3-<uuid>` e fixtures próprias
(1 seller, 1 produto, 1 inventário), removidas ao final, com zero chaves restantes.

| Cenário | Resultado medido |
| --- | --- |
| Edição com o Redis de pé | O GET seguinte já trouxe o valor novo; o seguinte foi acerto com 1 consulta |
| Invalidação perdida: escritor com o cliente Redis desconectado; o `DEL` não chega | Chave intacta. Valor antigo servido por **63,2 s** (62 leituras com 1 s de intervalo); o TTL restante na edição era de 62,3 s. Dentro do limite de ~66 s |
| Redis pausado (`docker pause`) durante a edição | O cliente registrou falha após 75 ms, mas o `DEL` já estava no socket e o Redis o executou ao voltar. Nenhuma leitura defasada; não simula perda real |
| Redis parado durante a edição | Edição concluída em 10 ms, com a falha de invalidação registrada. Sem persistência, o Redis voltou vazio: **nenhuma defasagem** |
| Redis parado durante 5 leituras (5 s) | 5 respostas **200**, 8,8–15,9 ms, 5 `error` no contador; nenhum 5xx |
| Recuperação após religar o Redis | Primeiro acerto **270 ms** após o container ficar saudável, no 2º GET. A queda durou ~5 s, então a espera da reconexão ainda era curta |

Em quedas mais longas, a espera entre tentativas cresce até 30 s, e a volta do cache
pode levar até esse intervalo depois que o Redis estiver de pé. Isso decorre do
código; não foi medido.

## 5. Recursos

| Medida | Valor | Origem |
| --- | --- | --- |
| Memória do Redis do cache | `used_memory` 1,07 MiB (pico 1,07 MiB) de `maxmemory` 32 MiB; container 4,6 MiB de 96 MiB | Medido, dev, após os cenários |
| PostgreSQL `marketplace_dev` | 39,7 MiB | Medido, dev |
| Memória livre do host | Oscilou entre 0,31 e 1,85 GiB durante a sessão | Medido com `os.freemem` |
| CPU e memória durante as rodadas em escala | Não medido | Rodadas bloqueadas |

Com 0,31–1,03 GiB livres em parte da sessão, uma rodada em escala teria sido
bloqueada também pela guarda de início de 1,25 GiB.

## 6. Recomendação para a fase

- **Manter a flag desligada por padrão.** A redução de 4 para 1 consulta por acerto
  está comprovada, e o custo de consistência ficou dentro do desenho. Ainda assim,
  não há evidência de ganho de latência nem de gargalo que justifique ligar o cache
  por padrão.
- **Não expandir** para outro endpoint: sem as rodadas em escala, nenhum candidato
  tem evidência nova.
- Antes de decidir ligar a flag, executar as duas rodadas autorizadas depois que a
  mudança mínima do harness (seção 6 deste resumo) for aprovada.

## 7. Bloqueio das rodadas em escala e mudança mínima proposta

Como o harness registra uma leitura autorizada:

- `load:read -- product popular-one reference` só usa o executor Node mínimo no
  estágio `reference` (`load/run-read.js`, função `main`).
- A autorização vem de `currentAuthorization.singleReads` em `load/plan.json`.
  `assertAuthorizedRead` (`load/rules.mjs`) escolhe a **primeira** entrada com o mesmo
  cenário, variante, estágio e endpoint, e no estágio `reference` exige
  `reducedBaseline.enabled=true`.
- O ticket consumido é `load/.local/<id>.consumed.json`, criado antes dos GETs.

Por que não dá para registrar os dois tickets só com dados:

1. A entrada da 5.2 (`product`, `popular-one`, `reference`) já existe e seria escolhida
   primeiro. Ela está consumida, então qualquer nova entrada com a mesma seleção falha
   com "already consumed".
2. As duas entradas da 8.3 teriam a mesma seleção; a segunda nunca seria escolhida.
3. Ligar `reducedBaseline.enabled` aplica ao estágio `reference` os pisos de memória da
   exceção da 5.2 (zero), o que o handoff proíbe.

Mudança mínima proposta, para aprovação, sem tocar nas guardas existentes:

- `load/rules.mjs`, `assertAuthorizedRead`: aceitar um id de ticket explícito e
  escolher a entrada por esse id, exigindo também que cenário, variante e estágio
  coincidam. Sem o id, o comportamento atual continua igual.
- `load/rules.mjs`, `memoryPolicy`: para entradas marcadas com
  `"memory": "readSmoke"`, usar `readSmokeMemory` (início 1,25 GiB e interrupção abaixo
  de 1 GiB), sem depender de `reducedBaseline.enabled`, que continua `false`.
- `load/run-read.js` e `load/minimal-read.js`: repassar o id do ticket e gravá-lo no
  relatório da rodada, junto com um rótulo `cacheFlag` (`off` ou `on`) vindo da
  entrada.
- `load/plan.json`: duas entradas `8.3-popular-one-flag-off` e
  `8.3-popular-one-flag-on`, com `"memory": "readSmoke"`.
- Testes em `tests/load-reference.test.js` ou `tests/load-minimal.test.js`: seleção por
  id, recusa de ticket consumido e política de memória da nova entrada.

Sem mudança de código: a API 8051 já repassa o `process.env`, então
`PRODUCT_DETAIL_CACHE_ENABLED`, `CACHE_REDIS_URL` e `METRICS_ENABLED` chegam a ela. O
delta de `/metrics` seria coletado por leitura em loopback antes e depois de cada rodada.
Expectativa por request: 4 consultas sem cache, 4 no miss e 1 no acerto.

## 8. Testes pendentes da 8.2

Com `marketplace_dev` e o Redis do cache de pé:

| Suíte | Resultado |
| --- | --- |
| `test:product-cache:integration` | 4/4 |
| `test:catalog` | 23/23 |
| `test:catalog-write` | 19/19 |
| `test:reviews` | 10/10 |
| `test:inventory` | 14/14 |
| `test:checkout` | 15/15 |
| `test:metrics` | 15/15 |
| `test:tracing` | 11/11 |
| `test:product-cache` | 20/20 |

`npx tsc --noEmit` e `npm run build` aprovados; o build não alterou o `dist`.

## 9. Limitações

- Nenhuma medição em escala: sem latência p50, mínimo ou máximo, sem oráculo SQL e sem
  recursos das rodadas. Os números deste resumo são de `marketplace_dev`, com 3
  produtos e uma amostra por caso.
- Os planos de consulta refletem tabelas minúsculas e não representam o custo em escala.
- Máquina compartilhada, com memória livre oscilando entre 0,31 e 1,85 GiB.
- O `docker pause` não simula uma invalidação perdida; a perda real foi simulada com um
  escritor sem conexão.
- O `api-postgres-1` (personal-flashcards-app) não existia mais nesta máquina quando a
  etapa começou: nenhum container desse projeto aparecia, nem parado. Não foi parado
  nem religado; a porta 5433 já estava livre.
