# Cenários e resiliência dos providers — etapas 9.1 e 9.2

Os simuladores `DevPaymentProvider` e `DevRefundProvider` provocam falhas de forma
controlada e repetível (9.1). Desde a 9.2, a instância usada pelos services é o
simulador envolvido por um decorador de resiliência (`ResilientPaymentProvider` /
`ResilientRefundProvider`) com timeout, retry seletivo, backoff e circuit breaker.
A reconciliação de resultados desconhecidos fica para a 9.3. Sem variáveis de
ambiente, todo pedido ao provider tem sucesso imediato.

Código: `src/providers/simulatedScenarios.ts`, `src/providers/paymentProvider.ts`,
`src/providers/refundProvider.ts`, `src/resilience/` e os decoradores, a
configuração e as factories em `src/providers/`.

## Cenários

| Cenário | Pagamento | Refund |
| --- | --- | --- |
| `success` (padrão) | Sucesso imediato | Sucesso imediato |
| `slow` | Sucesso após `latencyMs` | Sucesso após `latencyMs` |
| `hang` | Espera `hangMs` e lança `PaymentProviderUnknownResultError` | Espera `hangMs` e lança `RefundProviderUnknownResultError` |
| `decline` | `PaymentProviderDefinitiveError` (`PROVIDER_DECLINED`) | `RefundProviderDeclinedError` |
| `definitive_failure` | Não existe | `RefundProviderDefinitiveError` |
| `unknown` | `PaymentProviderUnknownResultError` | `RefundProviderUnknownResultError` |
| `unavailable` | `PaymentProviderUnavailableError` | `RefundProviderUnavailableError` |

- `unavailable` significa que o provider recusou **antes de processar**, então
  repetir é seguro. `unknown` e `hang` não têm essa garantia.
- `hang` termina como resultado desconhecido: o cliente desistiu sem saber se o
  provider processou o pedido. O tempo padrão é 5 min, para que nada fique preso
  para sempre.
- No sucesso, a referência continua derivada do `paymentAttemptId`
  (`dev_<sha256[0..24]>`) ou do `refundId` (`dev_refund_<sha256[0..24]>`).

## Captura (11.2B)

No sucesso, o provider de pagamento também informa `captureStatus`:

| Valor | Significado | Efeito |
| --- | --- | --- |
| `captured` | A cobrança terminou | Tentativa `CAPTURED`, pedido `CONFIRMED` e baixa do estoque reservado, numa única transação |
| `pending` | A cobrança só foi aceita | Só a referência é gravada; a tentativa fica `CREATED` até a captura |

- Um gateway real com confirmação assíncrona, como webhook, deve responder
  `pending`.
- `new DevPaymentProvider()` responde `pending`; `captureStatus: "captured"` no
  construtor muda isso. A factory usada pela API e pela reconciliação passa
  `captured`. Não há variável de ambiente para essa escolha.

## Uso nos testes

```js
const provider = new DevPaymentProvider({
  scenario: ["unavailable", "unavailable", "success"],
  latencyMs: 2000,
  hangMs: 300000,
  wait: async (ms) => waits.push(ms),
});

await new PaymentService(repository, provider).createAttempt(user, orderId, {
  method: "PIX",
});

provider.callCount; // 1
provider.calls; // [{ scenario: "unavailable" }]
```

- O plano é um cenário ou uma sequência consumida chamada a chamada; quando acaba,
  o último item se repete. Sequência vazia é recusada.
- `wait` substitui o `setTimeout` em `slow` e `hang`, sem atraso real.
- `callCount` e `calls` são por instância; `calls` devolve uma cópia.
- `recordCalls: false` desliga a lista `calls` (fica vazia); `callCount`
  continua contando. O padrão é ligado, para os testes (9.3b).

## Variáveis de ambiente

| Variável | Valores | Padrão |
| --- | --- | --- |
| `PAYMENT_PROVIDER_SCENARIO` | Um cenário de pagamento ou sequência separada por vírgulas (até 20) | `success` |
| `REFUND_PROVIDER_SCENARIO` | Um cenário de refund ou sequência separada por vírgulas (até 20) | `success` |
| `PROVIDER_SIMULATED_LATENCY_MS` | Inteiro de 0 a 60.000 | 2.000 |
| `PROVIDER_SIMULATED_HANG_MS` | Inteiro de 1 a 3.600.000 | 300.000 |
| `PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES` | Inteiro de 1 a 1.000.000 | 10.000 |

- Os nomes são em minúsculas. Valor desconhecido, item vazio na sequência ou
  número fora do limite impedem a aplicação de subir, com erro que nomeia a
  variável.
- `createPaymentProvider` e `createRefundProvider`, em
  `src/providers/providerFactories.ts`, montam o simulador a partir dessa
  configuração e o envolvem no decorador; retornam o port. O módulo cria as
  instâncias uma vez, na carga, e os services as usam como valor padrão do
  construtor. A sequência é consumida por processo, não por request.

Exemplo em PowerShell, a partir de `nodejs-backend`:

```powershell
$env:PAYMENT_PROVIDER_SCENARIO = "unavailable,unavailable,success"; $env:PROVIDER_SIMULATED_HANG_MS = "10000"; npm run dev
```

## Resiliência (9.2)

Ordem fixa: **circuit breaker por fora, retry no meio e timeout em cada
tentativa**. As peças genéricas ficam em `src/resilience/` (`withTimeout`,
`withRetry`, `CircuitBreaker`, `runResilient`) e não conhecem pagamento; as
regras de domínio ficam nos decoradores.

| Erro do provider | Repete? | Conta para o breaker? | HTTP pagamento | HTTP refund |
| --- | --- | --- | --- | --- |
| Recusa definitiva (`decline`, `definitive_failure`) | Não | Não (zera a contagem) | 402 | 422 |
| `Unavailable` | Sim, até esgotar as tentativas | Sim, uma vez após esgotar | 503, `Retry-After: 5` | 503, `Retry-After: 5` |
| Timeout da tentativa | Não; vira `...UnknownResultError` | Sim | 504 | 504 |
| Resultado desconhecido | Não | Sim | 504 | 504 |
| Breaker aberto (`...CircuitOpenError`) | Provider não é chamado | — | 503, `Retry-After` = tempo restante | 503, `Retry-After` = tempo restante |
| Outros erros | Não | Não | 500 | 500 |

- O corpo é sempre `{ "error", "code" }`, sem a causa original. Os 504 informam
  que a operação aguarda confirmação (`PAYMENT_AWAITING_CONFIRMATION`,
  `REFUND_AWAITING_CONFIRMATION`).
- O timeout só para de esperar: a chamada de baixo continua rodando, porque o
  port não aceita cancelamento.
- Um breaker por provider e por processo. Semiaberto deixa passar **uma**
  chamada de teste; sucesso ou recusa fecham, falha que conta reabre.
- As transições de estado dos services não mudaram.

### Variáveis

| Variável | Valores | Padrão |
| --- | --- | --- |
| `PROVIDER_TIMEOUT_MS` | 1 a 10.000 | 3.000 |
| `PROVIDER_MAX_ATTEMPTS` | 1 a 5 (inclui a primeira) | 3 |
| `PROVIDER_RETRY_BASE_DELAY_MS` | 0 a 5.000 | 200 |
| `PROVIDER_RETRY_MAX_DELAY_MS` | 0 a 10.000, não menor que a base | 2.000 |
| `PROVIDER_BREAKER_FAILURE_THRESHOLD` | 1 a 100 falhas consecutivas | 5 |
| `PROVIDER_BREAKER_OPEN_MS` | 1.000 a 600.000 | 30.000 |

O backoff dobra a cada tentativa, é limitado pelo teto e o jitter fixo de 50%
remove até metade da espera, nunca a aumenta.

**Pior caso de uma requisição** = tentativas × timeout + soma das esperas
máximas. Com os padrões: 3 × 3.000 + 200 + 400 = **9.600 ms**. A configuração é
recusada na inicialização se esse valor chegar a 15.000 ms (por exemplo,
`PROVIDER_TIMEOUT_MS=5000` dá 15.600 ms).

### Observabilidade

| Métrica | Labels |
| --- | --- |
| `marketplace_provider_attempts_total` | `provider` (`payment`/`refund`), `result` (`success`, `decline`, `definitive_failure`, `unknown`, `timeout`, `unavailable`, `error`) |
| `marketplace_provider_retries_total` | `provider` |
| `marketplace_provider_circuit_rejections_total` | `provider` |
| `marketplace_provider_circuit_state` | `provider`; 0 fechado, 1 semiaberto, 2 aberto |

Logs só nas transições do breaker: `provider.circuit.opened` (warn, com
`count` de falhas e `durationMs` aberto), `provider.circuit.half_opened` e
`provider.circuit.closed` (info). Nenhum log por tentativa e nenhum ID.

## Memória do simulador (9.3b)

O simulador roda dentro do processo da API e as instâncias criadas na carga do
módulo vivem tanto quanto ele. Para não crescer a cada requisição:

- **Registro de chamadas:** as instâncias da carga do módulo (as únicas usadas
  pela API e pelo job) são montadas com `recordSimulatorCalls: false`. Um
  simulador criado diretamente, ou pela factory sem essa opção, continua
  registrando, como os testes esperam.
- **Ledger com limite:** o `ProcessingLedger` guarda no máximo
  `PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES` identidades e descarta as mais
  antigas ao passar do limite (`evictedCount` conta os descartes). **Uma
  identidade descartada perde a idempotência simulada**: uma nova chamada com ela
  conta como um novo processamento. O ledger também se perde quando o processo
  reinicia; um provider real guarda esse registro do lado dele.

## Trava de produção

Com `NODE_ENV=production`, qualquer cenário diferente de `success`, em pagamento
ou refund, interrompe a inicialização com
`Simulated provider scenarios other than success are not allowed when NODE_ENV=production`.

O simulador com `success` continua aceito em produção. Recusá-lo também estava
previsto na 9.3b, mas foi adiado porque o harness de carga (`load/control.js` e
`load/write-executor.js`) sobe a API com `NODE_ENV=production`. A decisão fica com
o orquestrador, junto com o ajuste do harness.

## Antes: linha de base sem resiliência (08/12/2026)

Medida em `marketplace_dev` com fixtures próprias (26 criadas e removidas), sem
nenhuma correção. Duas camadas:

- **Service:** `PaymentService`/`RefundService` com o simulador injetado e espera
  injetada (sem atraso real); latência configurada em 2.000 ms e `hang` no
  padrão de 300.000 ms.
- **HTTP:** um processo por cenário, configurado só pelas variáveis de ambiente,
  com `PROVIDER_SIMULATED_LATENCY_MS=300` e `PROVIDER_SIMULATED_HANG_MS=1500`.
  O tempo inclui o primeiro request do processo (~100 ms de aquecimento).

### Pagamento (`POST /orders/:orderId/payment-attempts`)

| Cenário | Estado final da tentativa | Erro propagado | HTTP | Tempo HTTP |
| --- | --- | --- | --- | --- |
| `success` | `CREATED`, com `providerReference` | — | 201 | 117 ms |
| `slow` | `CREATED`, com `providerReference` | — | 201 | 435 ms (300 ms de latência) |
| `hang` | `CREATED`, sem referência | `PaymentProviderUnknownResultError` | 500 | 1.598 ms (toda a espera de 1.500 ms) |
| `decline` | `FAILED`, `failureCode=PROVIDER_DECLINED` | `PaymentProviderDefinitiveError` | 500 | 112 ms |
| `unknown` | `CREATED`, sem referência | `PaymentProviderUnknownResultError` | 500 | 105 ms |
| `unavailable` | `CREATED`, sem referência | `PaymentProviderUnavailableError` | 500 | 121 ms |

### Refund (`POST /payment-attempts/:paymentAttemptId/refunds`)

| Cenário | Estado final do refund | Erro propagado | HTTP | Tempo HTTP |
| --- | --- | --- | --- | --- |
| `success` | `COMPLETED`, com `providerReference` | — | 201 | 119 ms |
| `slow` | `COMPLETED`, com `providerReference` | — | 201 | 422 ms (300 ms de latência) |
| `hang` | `PROCESSING` | `RefundProviderUnknownResultError` | 500 | 1.608 ms (toda a espera de 1.500 ms) |
| `decline` | `DECLINED` | `RefundProviderDeclinedError` | 500 | 116 ms |
| `definitive_failure` | `FAILED` | `RefundProviderDefinitiveError` | 500 | 116 ms |
| `unknown` | `PROCESSING` | `RefundProviderUnknownResultError` | 500 | 105 ms |
| `unavailable` | `PROCESSING` | `RefundProviderUnavailableError` | 500 | 107 ms |

Na camada de service, os estados finais e os erros foram os mesmos da tabela, com
8 a 49 ms por chamada; `slow` e `hang` registraram as esperas de 2.000 e
300.000 ms sem esperar de verdade.

### O que a 9.2 devia comparar

- **Todo erro do provider vira 500**, inclusive recusas definitivas, que não são
  falha do servidor. O mapeamento HTTP não foi alterado.
- **`hang` prende o request pelo tempo inteiro da espera**: com o padrão, seriam
  5 min até o 500. Nada no caminho limita o tempo de espera pelo provider.
- **`unavailable` é tratado como `unknown`**: a tentativa fica `CREATED` e o refund
  fica `PROCESSING`, mesmo sendo seguro repetir. Nenhuma nova tentativa é feita.
- A tentativa `CREATED` deixada por `unknown`, `hang` ou `unavailable` bloqueia
  uma nova tentativa do mesmo pedido com `409` até a reconciliação, e o refund
  `PROCESSING` continua reservando seu valor no saldo reembolsável. Os dois
  comportamentos já são cobertos por `test:payments` e `test:refunds`.

## Depois: com o decorador de resiliência (11/12/2026)

> Medição anterior à 11.2B. Hoje, onde a tabela de pagamento diz `CREATED` com
> referência, a tentativa termina em `CAPTURED`. Os demais casos não mudaram.

Mesma medição HTTP, em `marketplace_dev`, um processo da API por caso, com a
configuração de resiliência **padrão** (timeout 3.000 ms, 3 tentativas, backoff
200/400 ms com jitter, breaker com 5 falhas e 30 s). Fixtures próprias: 19
usuários e 29 pedidos, todos removidos. Os tempos incluem ~100 ms de aquecimento
do primeiro request do processo.

### Pagamento

| Cenário | Antes | Depois: estado | Depois: HTTP | Depois: tempo |
| --- | --- | --- | --- | --- |
| `success` | 201 | `CREATED` com referência | 201 | 117 ms |
| `slow` 300 ms | 201 | `CREATED` com referência | 201 | 409 ms |
| `slow` 3.500 ms | 201 | `CREATED` sem referência | 504 `PAYMENT_AWAITING_CONFIRMATION` | 3.098 ms |
| `hang` (5 min) | 500 após toda a espera | `CREATED` sem referência | 504 `PAYMENT_AWAITING_CONFIRMATION` | 3.102 ms |
| `decline` | 500 | `FAILED` (`PROVIDER_DECLINED`) | 402 `PAYMENT_DECLINED` | 109 ms |
| `unknown` | 500 | `CREATED` sem referência | 504 `PAYMENT_AWAITING_CONFIRMATION` | 103 ms |
| `unavailable` sempre | 500 | `CREATED` sem referência | 503 `Retry-After: 5` | 1.015 ms (3 chamadas) |
| `unavailable,unavailable,success` | 500 | `CREATED` com referência | 201 | 580 ms (3 chamadas) |
| Breaker aberto (6º pedido após 5 `unknown`) | — | `CREATED` sem referência | 503 `Retry-After: 30` | 20 ms, sem chamar o provider |

### Refund

| Cenário | Antes | Depois: estado | Depois: HTTP | Depois: tempo |
| --- | --- | --- | --- | --- |
| `success` | 201 | `COMPLETED` | 201 | 127 ms |
| `slow` 300 ms | 201 | `COMPLETED` | 201 | 432 ms |
| `slow` 3.500 ms | 201 | `PROCESSING` | 504 `REFUND_AWAITING_CONFIRMATION` | 3.117 ms |
| `hang` (5 min) | 500 após toda a espera | `PROCESSING` | 504 `REFUND_AWAITING_CONFIRMATION` | 3.118 ms |
| `decline` | 500 | `DECLINED` | 422 `REFUND_DECLINED` | 123 ms |
| `definitive_failure` | 500 | `FAILED` | 422 `REFUND_FAILED` | 123 ms |
| `unknown` | 500 | `PROCESSING` | 504 `REFUND_AWAITING_CONFIRMATION` | 134 ms |
| `unavailable` sempre | 500 | `PROCESSING` | 503 `Retry-After: 5` | 538 ms (3 chamadas) |
| `unavailable,unavailable,success` | 500 | `COMPLETED` | 201 | 636 ms (3 chamadas) |
| Breaker aberto (6º pedido após 5 `unknown`) | — | `PROCESSING` | 503 `Retry-After: 30` | 26 ms, sem chamar o provider |

Nos dois casos de breaker, os cinco primeiros pedidos responderam 504 e o log
registrou um único `provider.circuit.opened`.

### O que mudou e o que fica para a 9.3

- Nenhuma requisição espera mais que o pior caso configurado: `hang` caiu de
  5 min para ~3,1 s.
- `unavailable` passageiro agora termina em sucesso; o persistente responde 503
  com `Retry-After` em vez de 500.
- Recusas respondem 4xx e não abrem o breaker.
- **Resultado desconhecido continua sem resolução:** a tentativa fica `CREATED`
  e o refund `PROCESSING`, como antes. Também ficam assim os pedidos rejeitados
  pelo breaker e os que esgotaram `unavailable`, embora o provider não tenha
  processado: o registro local já existia antes da chamada. Em todos esses
  casos, uma nova tentativa de pagamento do mesmo pedido continua bloqueada com
  `409`, e o refund continua reservando seu valor no saldo, até a reconciliação
  (9.3).
- A diferença de tempo entre `unavailable` de pagamento (1.015 ms) e de refund
  (538 ms) é de uma amostra só; o backoff máximo somado é 600 ms.

## Testes

```powershell
npm run test:provider-scenarios
```

```powershell
npm run test:provider-resilience
```

```powershell
npm run test:provider-resilience:http
```

- `test:provider-scenarios`: 17 testes unitários dos cenários, da configuração e
  das factories.
- `test:provider-resilience`: 26 testes unitários com relógio, timers e esperas
  injetados: peças genéricas, decoradores com cada cenário, breaker, métricas,
  configuração, factories e mapeamento HTTP.
- `test:provider-resilience:http`: 7 testes de integração com `marketplace_dev`,
  um processo da API por configuração, cobrindo 402, 422, 503 com `Retry-After`,
  504 e o breaker aberto.
