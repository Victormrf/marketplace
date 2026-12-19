# Etapa 10.4 — comparação com a baseline e próximo limite de escala

16/12/2026. Branch `feat/step-10-4-scale-comparison`. Base:
[baseline da 5.2](../05-carga-baseline/STEP_5_2_LOAD_BASELINE_SUMMARY.md),
[medição do cache da 8.3](../08-cache/STEP_8_3_CACHE_MEASUREMENT_SUMMARY.md),
[falhas da 10.3](STEP_10_3_INSTANCE_FAILURES_SUMMARY.md) e
[HORIZONTAL_SCALING.md](../../nodejs-backend/docs/HORIZONTAL_SCALING.md).

## 1. Resultado

- **Nesta carga, 3 instâncias não atendem mais que 1.** A vazão é a mesma
  (cerca de 2 req/s com 2 VUs), porque a pausa de 1 s do k6 limita a carga, e
  não o servidor. Na única comparação completa (2 VUs), 3 instâncias ficaram um
  pouco mais lentas: p50 de 12,5 contra 10,5 ms no produto e de 17,3 contra
  12,9 ms no catálogo. Essa diferença é o custo do salto pelo Nginx, não ganho
  de escala.
- Com 1 instância e 10 VUs, a API usou no máximo 9% de um núcleo, e o
  PostgreSQL, 9%. Não há saturação para 3 instâncias dividirem.
- **O que impediu a comparação foi a instabilidade do ambiente, não a
  capacidade.** 6 das 12 leituras terminaram; as outras 6 foram interrompidas
  pelo próprio harness, por paradas de vários segundos fora do servidor.
- As 4 escritas de referência passaram, em cada configuração, com o resultado
  esperado. O dataset terminou íntegro.
- As 2 rodadas de cache (H4) **ficaram pendentes por decisão do usuário**
  (seção 5).

## 2. Tabela 1 × 3 instâncias (leituras, H2)

Do k6: requisições por segundo, latência no cliente e respostas válidas pelo
oráculo SQL. "Servidor" é a média do histograma
`marketplace_http_request_duration_seconds`, lida do `/metrics` antes e depois
da rodada.

| Cenário | VUs | Config. | Situação | req/s | p50 (ms) | p95 (ms) | Máx. (ms) | Erros | Válidas | Servidor (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Produto popular | 2 | 1x | Completa | 1,98 | 10,5 | 12,2 | 32,9 | 0 | 90/90 | 6,2 |
| Produto popular | 2 | 3x | Completa | 1,97 | 12,5 | 14,2 | 23,7 | 0 | 90/90 | 6,3 |
| Produto popular | 5 | 1x | Completa | 4,94 | 10,9 | 13,1 | 34,0 | 0 | 225/225 | 6,2 |
| Produto popular | 5 | 3x | Interrompida | — | — | — | — | — | — | — |
| Produto popular | 10 | 1x | Completa | 9,84 | 15,6 | 19,0 | 21,9 | 0 | 450/450 | 9,5 |
| Produto popular | 10 | 3x | Interrompida | — | — | — | — | — | — | 7,1 |
| Catálogo (`all`) | 2 | 1x | Completa | 1,97 | 12,9 | 15,1 | 19,0 | 0 | 90/90 | 8,3 |
| Catálogo (`all`) | 2 | 3x | Completa | 1,96 | 17,3 | 30,4 | 50,1 | 0 | 90/90 | 9,2 |
| Catálogo (`all`) | 5 | 1x | Interrompida | — | — | — | — | — | — | 9,2 |
| Catálogo (`all`) | 5 | 3x | Interrompida | — | — | — | — | — | — | 10,5 |
| Catálogo (`all`) | 10 | 1x | Completa | 9,74 | 17,8 | 37,3 | 212,1 | 0 | 450/450 | 13,1 |
| Catálogo (`all`) | 10 | 3x | Interrompida | — | — | — | — | — | — | 10,5 |

Consultas SQL por request, de `marketplace_prisma_queries_total`: produto 4,0
a 4,1, catálogo 5,0 a 5,2, iguais nas duas configurações. As 6 rodadas
completas preservaram as assinaturas históricas e as invariantes.

### Por que 6 rodadas foram interrompidas

- Todas pararam pelo mesmo motivo: a amostra de recursos do harness
  (transação Prisma com limite de 3 s) não terminou a tempo, e o harness
  encerrou a rodada. A guarda funcionou como projetada e não foi alterada. O k6
  é encerrado junto, e o resumo dele se perde.
- A causa não está no servidor:
  - A API respondia em 7 a 13 ms em média, com CPU baixa (até 19% de um núcleo
    somando as 3 instâncias).
  - O PostgreSQL usou até 13% de CPU, com no máximo 14 conexões.
  - Havia de 1,98 a 2,66 GiB livres.
- O travamento atinge vários processos ao mesmo tempo:
  - a consulta do coletor ao PostgreSQL (porta do Docker);
  - o `/metrics` das instâncias em loopback (2 leituras passaram de 2 s numa
    rodada);
  - o próprio k6, que entregou ao servidor só 181 a 191 requisições em 60 s,
    quando o esperado era cerca de 450.
- Uma sonda com o sistema ocioso (178 consultas em 45 s) não viu nenhuma parada
  (p99 8 ms, máximo 37 ms). As paradas só aparecem com 5 VUs ou mais.
- Com 3 instâncias, todas as rodadas de 5 e 10 VUs falharam; com 1, uma em
  quatro.
- **Hipótese, não medida:** perda de conexões TCP no loopback do Windows ou no
  encaminhamento de portas do Docker Desktop. Uma conexão perdida só é retentada
  depois de cerca de 3 s, o que bate com o limite de 3 s da amostra.
- A primeira interrupção com 3 instâncias (produto, 5 VUs) veio de uma falha do
  meu inicializador: uma única leitura lenta do `/metrics` derrubava as 3
  instâncias. Isso foi corrigido no commit `0c068de`. A causa de fundo é a
  mesma parada.

## 3. Comparação com a baseline da 5.2

| Medida | 5.2 (1 VU, 5 leituras) | 10.4, 1x, 2 VUs | 10.4, 3x, 2 VUs |
| --- | --- | --- | --- |
| Produto popular, mediana | 12,2 ms | 10,5 ms | 12,5 ms |
| Amostras | 5 | 90 | 90 |

- **Comparável:** 1 instância em 8051 contra a 5.2. São o mesmo produto, o
  mesmo dataset `small`, a mesma pausa e o mesmo oráculo. A 10.4 confirma a
  ordem de grandeza da 5.2 (10 a 12 ms) com 18 vezes mais amostras, e a latência
  continua estável até 10 VUs (p95 19 ms).
- **Não comparável:** 3 instâncias contra a 5.2, porque o caminho inclui o
  Nginx. Também não cabem percentis da 5.2, com só 5 amostras.

## 4. Escritas (H3)

Experimentos de referência pelo transporte Node, com preparação, reconciliação
e recuperação explícitas.

| Experimento | Config. | Resultado | Latência das 2 chamadas | Recuperação |
| --- | --- | --- | --- | --- |
| `checkout-shared` (2 clientes, estoque 1) | 1x | 1 pedido + 1 conflito esperado de estoque; verificado | p50 113,7 ms | `baselineIntact`, 30.349 registros |
| `idempotency` (mesma chave) | 1x | 1 criação + 1 replay idêntico; verificado | p50 101,7 ms | `baselineIntact`, 30.349 registros |
| `checkout-shared` | 3x | 1 pedido + 1 conflito esperado; verificado | p50 110,3 ms | `baselineIntact`, 30.349 registros |
| `idempotency` | 3x | 1 criação + 1 replay idêntico; verificado | p50 98,3 ms | `baselineIntact`, 30.349 registros |

- Nenhum erro técnico.
- Com 3 instâncias, as duas chamadas sobrepostas podem cair em instâncias
  diferentes. A trava no banco e a chave de idempotência continuaram dando um
  único efeito.
- Cada ticket foi registrado uma vez em `scale_ops.reference_authorizations`.

## 5. Cache do detalhe de produto (H4)

`10.4-product-3x-cache-off` e `-cache-on` **não foram executadas**. As duas
são de 3 instâncias com 10 VUs, combinação em que todas as rodadas falharam
pelas paradas. Rodá-las agora provavelmente gastaria os dois tickets sem
resultado. Por decisão do usuário em 16/12/2026, ficam pendentes. Os tickets
continuam livres para quando as paradas de conexão estiverem resolvidas.

Dado medido indiretamente: sem cache, o produto custa 4 consultas SQL por
request em escala, como a 8.3 mediu em dev. Mas a API já responde em cerca de
6 ms no servidor e usa menos de 10% de um núcleo com 10 VUs. Nessa carga, o
cache teria pouco a ganhar em latência.

## 6. Próximo limite de escala

**Medido:**

- Até 10 VUs (cerca de 10 req/s), nenhum recurso do servidor chega perto do
  limite:
  - API: até 9% de um núcleo com 1 instância e até 19% somando 3 instâncias;
  - PostgreSQL: até 13% de CPU, no máximo 14 conexões (a guarda para em 20);
  - host: até 25% de CPU.
- Memória: cada instância ocupa cerca de 85 a 100 MiB. As 3 somaram até 285
  MiB, contra 122 MiB de uma instância sozinha. Na primeira tentativa, o host
  tinha só 0,95 a 1,20 GiB livres e a guarda bloqueou tudo. Nesta máquina,
  memória é o primeiro recurso que impede subir mais processos.
- O que limita a medição hoje é o ambiente local, com paradas de vários
  segundos nas conexões a partir de 5 VUs, e não a aplicação.

**Hipóteses (dependem de carga sem pausa, não autorizada):**

- A curva não parou de melhorar porque nunca começou a piorar: 10 req/s fica
  muito abaixo da capacidade de uma instância. Achar o ponto de saturação exige
  carga sem a pausa de 1 s.
- Com mais carga, o candidato mais provável é o catálogo. Ele custa 5 consultas
  por request e foi o único com máximo de 212 ms com 10 VUs. Os índices da
  reconciliação ficaram fora desta etapa.
- Depois vem o orçamento de conexões: com 3 instâncias de 5 conexões, mais o
  harness, o uso chega a 14 de 20.

## 7. Limitações

- Máquina compartilhada. A primeira tentativa foi bloqueada por memória (0,95
  a 1,20 GiB livres); a segunda começou com 2,84 GiB livres e nunca desceu de
  1,98 GiB.
- 6 de 12 leituras interrompidas pelas paradas do ambiente. Só o patamar de 2
  VUs tem comparação 1 × 3 completa. As interrompidas não podem ser repetidas
  sem nova autorização.
- Cada rodada tem uma só execução: sem repetição, não há medida de ruído.
- As rodadas de 3 instâncias passam pelo Nginx e as de 1 não; a diferença de
  caminho entra nos números.
- O cache (H4) não foi medido.
- A stack de observabilidade não foi usada. As métricas da 6.2 foram lidas
  direto do `/metrics` de cada processo, antes e depois de cada rodada.
- O dataset `small` terminou íntegro: 30.349 registros, invariantes da fase 4
  aprovadas e fixture `RECOVERED`.

## Tickets

| Grupo | Consumidos | Livres |
| --- | --- | --- |
| Leituras H2 (12) | 12: 6 completas, 6 interrompidas | — |
| Escritas H3 (4) | 4, todas verificadas e recuperadas | — |
| Cache H4 (2) | — | `10.4-product-3x-cache-off`, `10.4-product-3x-cache-on` |
