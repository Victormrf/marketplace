# Etapa 10.4 — comparação com a baseline e próximo limite de escala

16/12/2026. Branch `feat/step-10-4-scale-comparison`. Base:
[baseline da 5.2](../05-carga-baseline/STEP_5_2_LOAD_BASELINE_SUMMARY.md),
[medição do cache da 8.3](../08-cache/STEP_8_3_CACHE_MEASUREMENT_SUMMARY.md),
[falhas da 10.3](STEP_10_3_INSTANCE_FAILURES_SUMMARY.md) e
[HORIZONTAL_SCALING.md](../../nodejs-backend/docs/HORIZONTAL_SCALING.md).

## 1. Resultado

- **Não há comparação medida.** As 18 rodadas autorizadas (H2 a H4) foram
  bloqueadas pela guarda de memória da H5 antes de qualquer requisição. O host
  tinha entre 0,95 e 1,20 GiB livres, e o mínimo para começar é 1,25 GiB.
- Não dá para dizer se 3 instâncias atendem mais que 1, nem se a diferença
  passaria do ruído.
- O harness está pronto para as rodadas. Elas são escolhidas por ID, aceitam o
  destino Nginx e sobem 3 instâncias com telemetria. Os 18 tickets estão
  registrados e **nenhum foi consumido**: dá para rodar quando o host tiver
  memória, sem nova mudança de código.
- **Medido:** o limite que barra a escala nesta máquina hoje é a memória do
  host, e não o banco nem a CPU.

## 2. Tabela 1 × 3 instâncias

| Cenário | Patamar | Configuração | req/s | p50 | p95 | Máximo | Erros | Respostas válidas | Situação |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Produto popular (`popular-one`) | 2, 5 e 10 VUs | 1 instância (8051) | — | — | — | — | — | — | Bloqueada: memória |
| Produto popular (`popular-one`) | 2, 5 e 10 VUs | 3 instâncias (8060) | — | — | — | — | — | — | Bloqueada: memória |
| Catálogo (`all`) | 2, 5 e 10 VUs | 1 instância (8051) | — | — | — | — | — | — | Bloqueada: memória |
| Catálogo (`all`) | 2, 5 e 10 VUs | 3 instâncias (8060) | — | — | — | — | — | — | Bloqueada: memória |

Cada combinação tem o seu ticket (`10.4-<cenário>-<1x|3x>-<N>vu`).

## 3. Comparação com a baseline da 5.2

A 5.2 tem só referências exploratórias: 1 usuário, 5 leituras sequenciais com 1
s de pausa, 1 instância em 8051. O produto popular teve mediana de 12,2 ms.

- **Comparável:** o patamar de 2 VUs com 1 instância em 8051. São o mesmo
  produto (`popular-one`), o mesmo dataset `small`, a mesma pausa e o mesmo
  oráculo SQL. A diferença é o número de usuários e de amostras.
- **Não comparável:** qualquer número de 3 instâncias contra a 5.2. O caminho
  inclui o Nginx, que acrescenta um salto e o `keepalive` do upstream. A 5.2
  também tem poucas amostras para percentis.
- Sem rodadas, nenhuma das duas comparações tem números.

## 4. Escritas (H3)

| Experimento | 1 instância | 3 instâncias |
| --- | --- | --- |
| `checkout-shared` (2 clientes, estoque 1) | Bloqueado na preparação: memória | Não tentado; a mesma guarda bloquearia |
| `idempotency` (mesma chave, 2 chamadas) | Não tentado; a mesma guarda bloquearia | Não tentado; a mesma guarda bloquearia |

A preparação de `checkout-shared` com 1 instância foi recusada na guarda,
antes de qualquer escrita. A fixture continua `RECOVERED`, deixada pela 5.2. Em
`scale_ops.reference_authorizations` só existem as duas autorizações da 5.2. Não
há integridade nem conflitos para relatar.

## 5. Cache do detalhe de produto (H4)

As rodadas `10.4-product-3x-cache-off` e `10.4-product-3x-cache-on` (10 VUs, 3
instâncias, Redis do cache de pé) **não foram executadas**. Continua valendo o
que a 8.3 mediu em `marketplace_dev`: 4 consultas por request sem cache e no
miss, 1 no acerto. A pendência de latência da 8.3 segue aberta.

## 6. Próximo limite de escala

**Medido:**

- Com o PostgreSQL de escala de pé (36 MiB no container), o host oscilou entre
  0,95 e 1,50 GiB livres.
- Sem nenhum processo desta etapa, ficou em 1,20 GiB, abaixo dos 1,25 GiB
  exigidos para começar.
- A máquina tem 15,9 GiB e 12 núcleos lógicos. A memória é ocupada por
  aplicativos do usuário e pela VM do Docker, que não foram encerrados.

**Hipóteses (sem medição em escala):**

- **Memória do host antes de CPU ou banco.** 3 instâncias são 3 processos Node,
  mais o Nginx, o Redis e o k6. Cada instância custa algumas dezenas a centenas
  de MiB e não foi medida nesta etapa. Nesta máquina, a memória limita antes que
  a CPU ou o banco cheguem perto dos limites.
- **Conexões do banco depois da memória.** As 3 instâncias usam até 15 conexões
  (5 cada), mais o controlador do harness e o coletor. A guarda interrompe acima
  de 20. Com mais instâncias ou um pool maior, esse orçamento chega antes da CPU
  do PostgreSQL.
- **A carga autorizada mede pouco ganho.** O `read.k6.js` faz 1 s de pausa por
  iteração, então 10 VUs pedem no máximo cerca de 10 req/s. Uma instância
  provavelmente atende isso sem saturar. A diferença esperada entre 1 e 3
  instâncias nesse volume é de latência, não de vazão. É provável que fique
  dentro do ruído.

## 7. Limitações

- Máquina compartilhada: a memória livre depende de aplicativos do usuário,
  que não foram encerrados (H5).
- Cada rodada foi tentada uma vez, sem loop. Uma recusa na guarda não consome
  o ticket.
- Não medido: vazão, latência, erros e oráculos em escala; CPU e memória das
  instâncias; consultas por request em escala; integridade das escritas em cada
  configuração; efeito do cache em escala.
- A stack de observabilidade (até 704 MiB) não foi iniciada, para não tirar
  memória das rodadas. Os alvos do Prometheus já incluem 8061 a 8063.
- O dataset `small` terminou íntegro: 30.349 registros e as invariantes da fase
  4 aprovadas, antes e depois das tentativas. Nada foi escrito.

## Para executar as rodadas depois

Exigem pelo menos 1,25 GiB livres com o PostgreSQL de escala de pé. Os comandos
estão no [LOAD_TEST_PLAN.md](../../nodejs-backend/docs/LOAD_TEST_PLAN.md), na
seção da etapa 10.4. Os tickets valem uma vez cada; uma rodada interrompida
depois de começar exige nova autorização.
