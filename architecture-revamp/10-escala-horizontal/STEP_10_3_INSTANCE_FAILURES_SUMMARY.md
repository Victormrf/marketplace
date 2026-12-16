# Etapa 10.3 — workers concorrentes, reinícios e falha de instância

Branch: `feat/step-10-3-instance-failures`. Detalhes operacionais em
[HORIZONTAL_SCALING.md](../../nodejs-backend/docs/HORIZONTAL_SCALING.md).

## Resultado

- **G2:** desligamento gracioso da API em `src/server.ts`. Quando a parada
  começa:
  - o readiness responde 503 `draining`, sem consultar o banco;
  - o listener fecha;
  - as requisições em andamento recebem `Connection: close` e têm até
    `SHUTDOWN_TIMEOUT_MS` (padrão 15 s, de 1 a 120 s) para terminar;
  - os recursos são fechados.

  Se o prazo estoura, o processo registra `server.shutdown.timeout` e sai com
  código 3. Em encerramento normal, registra `server.stopping` e
  `server.stopped` e sai com código 0.
- **G3:** no Windows, a parada graciosa é feita pelo IPC (`{type: "stop"}`).
  `api-instances.js` passou a parar, matar ou religar uma instância por índice,
  por IPC ou por uma linha no stdin. Uma instância que cai não derruba mais as
  outras.
- **G1 e G6:** `scripts/controlled-traffic.js` aceita até 20 req/s, até 60 s e
  só endereços locais nas portas 8060–8069. Gera leituras de catálogo e
  carrinho e checkouts com `Idempotency-Key`. Um checkout que recebe 502 ou
  perde a conexão é repetido com a mesma chave. Cada resposta é registrada com
  status, instância e duração.
- **G5:** sem mudança nos workers. Eles já fecham esperando o job em andamento,
  com prazo de 15 s.
- **Teste da 10.2:** a contagem passou a considerar só as conexões da execução
  (`application_name` único). O teste espera o Nginx estabilizar e mostra, na
  mensagem de erro, o pico medido e os status recebidos. Com isso, a causa real
  da intermitência apareceu (abaixo).

### Fora da letra do handoff (para decisão)

- **Nginx com resolução só por IPv4 (aprovado pelo usuário no chat).**
  `host.docker.internal` tinha um endereço IPv4 e um IPv6 no contêiner, e o
  Nginx criava dois servidores por instância. Os do IPv6 falham com
  `Network unreachable`; se as duas tentativas caíam neles, o cliente recebia
  502. A G4 só liberava `max_fails`, `fail_timeout` e `keepalive`, e nenhum
  desses resolve o problema.

  A correção mexe apenas em `infra/nginx/api-lb.conf`: `resolver 127.0.0.11
  ipv6=off`, `zone` no upstream e `resolve` em cada `server`. O algoritmo e os
  três parâmetros ficaram iguais.
- **`src/utils/logger.ts`.** Entraram no allowlist os eventos `server.stopping`
  e `server.shutdown.timeout` e o código `SHUTDOWN_TIMEOUT`. Sem isso, os logs
  exigidos pela G2 seriam descartados como `log.invalid_event`. O logger não
  estava na lista de arquivos permitidos.

## Cenários (seção 5), 3 instâncias atrás do Nginx, tráfego a 15 req/s

`test:instance-failures`: 8/8 em duas execuções seguidas. Os números são da
primeira execução completa.

| Cenário | Números |
| --- | --- |
| Parada graciosa | Checkout em andamento na `api-2`: 201. Drenagem de 1,27 s, código 0. 280 requisições, 0 5xx, 0 conexões perdidas e 0 requisições na `api-2` depois da parada |
| Queda abrupta | Só a requisição em andamento perdeu a conexão. A repetição com a mesma chave pelo Nginx respondeu 201, e o cliente ficou com 1 pedido a mais. 280 requisições, 0 502 iniciados depois da queda e 0 requisições na `api-3` depois dela |
| Reinício | Processo pronto em 0,7 s; de volta à rotação em 6,9 s, limitado pelo `fail_timeout` de 10 s. 0 erros nesse intervalo e 0 5xx em 400 requisições |
| Prazo de desligamento | `SHUTDOWN_TIMEOUT_MS=2000`, uma requisição presa: o processo saiu em 3,0 s com código 3 e registrou `server.shutdown.timeout` com `count` 1 |
| Workers concorrentes | 3 de progressão e 2 de descoberta, 3 descobertas simultâneas e 8 jobs duplicados: 8 deliveries de `SEPARATED` para `PROCESSING`, com 2 linhas de histórico cada; 16 jobs concluídos e 0 falhos |
| Worker morto no meio do job | Reprocessado 60,5 s depois da queda (`attemptsStarted` 2, `stalledCounter` 1, `applied`). Um único avanço |
| Worker parado com cuidado | O `closeDeliveryWorker` ficou esperando enquanto o job estava preso e devolveu `true` depois que o job terminou. Um avanço |
| Integridade | 240 chaves de checkout, 240 pedidos no banco e 240 confirmados ao cliente. Uma linha de histórico por pedido, todas as reservas `ACTIVE`, e `reservedQuantity` igual à soma dos itens |

A descoberta de deliveries lê o banco inteiro. Por isso o teste se recusa a
iniciá-la se houver deliveries abertas fora das fixtures. Hoje
`marketplace_dev` só tem 2 deliveries, ambas `DELIVERED`.

## Teste intermitente da 10.2

| Série de 10 execuções seguidas de `test:api-load-balancer` | Resultado |
| --- | --- |
| Antes da correção do IPv6 | 7/10. Três falhas por 502 (`Network unreachable` no IPv6) |
| Depois, 1ª série | 9/10. Uma falha por 504: a conexão com a instância passou de 2 s numa rajada de 24 requisições |
| Depois, 2ª série | **10/10**, sem nenhum erro no log do Nginx |

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:instance-shutdown` (novo) | 7/7 |
| `test:instance-failures` (novo, integração) | 8/8 (duas execuções) |
| `test:api-load-balancer` | 10/10 seguidas |
| `npx tsc --noEmit` e `npm run build` | ok |
| `test:rate-limit` | 13/13 |
| `test:database-pool` | 7/7 |
| `test:checkout` | 15/15 |
| `test:auth` | 18/18 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:delivery-progression` | 20/20 |
| `test:delivery-queue` | 11/11 |
| `test:delivery-discovery` | 6/6 |
| `test:metrics` | 15/15 |
| `test:tracing` | 11/11 |
| `run-all-tests` (30 arquivos) | 404/404 |

Nenhuma carga, nenhum k6, nenhum harness e nenhum `marketplace_scale`.

## Limitações

- **Um 504 isolado.** Depois da correção, uma vez em 20 execuções a conexão do
  Nginx com uma instância passou dos 2 s de `proxy_connect_timeout` durante uma
  rajada. Não se repetiu. Como `proxy_next_upstream` cobre só `error`, um
  timeout de conexão não muda de instância. Ajustar isso sairia da G4.
- **Volta à rotação de até 10 s.** O health check é passivo: a instância
  religada só recebe tráfego depois que o `fail_timeout` (10 s) expira. Na
  medição foram 6,9 s.
- **Retirada antes da parada.** O readiness 503 não tira a instância da rotação,
  porque o Nginx OSS não consulta health check ativo. Quem evita os erros é o
  listener fechado com `proxy_next_upstream error`.
- **Tráfego do gerador na queda.** Nas duas execuções, nenhuma requisição do
  gerador estava em andamento na instância derrubada, porque as requisições
  duram milissegundos. A repetição com a mesma chave (G6) foi provada pela
  requisição presa de propósito. O caminho de repetição do gerador está coberto
  pelos testes unitários.
- **Worker gracioso no Windows.** Um processo de worker separado só recebe
  parada graciosa pelo Ctrl+C no próprio console. O cenário chama o mesmo
  `closeDeliveryWorker` que o handler de `SIGTERM` usa, dentro do processo do
  teste.
- **Prazo do Prisma.** As requisições presas de propósito ficam menos de 2 s
  presas, porque as transações interativas do Prisma expiram em 5 s.
