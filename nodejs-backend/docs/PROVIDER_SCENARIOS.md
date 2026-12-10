# Cenários dos providers simulados — etapa 9.1

Os simuladores `DevPaymentProvider` e `DevRefundProvider` provocam falhas de forma
controlada e repetível. Eles **não** protegem contra essas falhas: timeout, retry,
backoff e circuit breaker ficam para a 9.2, e a reconciliação para a 9.3. Sem
variáveis de ambiente, todo pedido ao provider tem sucesso imediato, como antes.

Código: `src/providers/simulatedScenarios.ts`, `src/providers/paymentProvider.ts`
e `src/providers/refundProvider.ts`.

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

## Variáveis de ambiente

| Variável | Valores | Padrão |
| --- | --- | --- |
| `PAYMENT_PROVIDER_SCENARIO` | Um cenário de pagamento ou sequência separada por vírgulas (até 20) | `success` |
| `REFUND_PROVIDER_SCENARIO` | Um cenário de refund ou sequência separada por vírgulas (até 20) | `success` |
| `PROVIDER_SIMULATED_LATENCY_MS` | Inteiro de 0 a 60.000 | 2.000 |
| `PROVIDER_SIMULATED_HANG_MS` | Inteiro de 1 a 3.600.000 | 300.000 |

- Os nomes são em minúsculas. Valor desconhecido, item vazio na sequência ou
  número fora do limite impedem a aplicação de subir, com erro que nomeia a
  variável.
- `createPaymentProvider` e `createRefundProvider` montam o simulador a partir
  dessa configuração. Cada módulo cria a instância uma vez, na carga, e os
  services a usam como valor padrão do construtor. A sequência é consumida por
  processo, não por request.

Exemplo em PowerShell, a partir de `nodejs-backend`:

```powershell
$env:PAYMENT_PROVIDER_SCENARIO = "unavailable,unavailable,success"; $env:PROVIDER_SIMULATED_HANG_MS = "10000"; npm run dev
```

## Trava de produção

Com `NODE_ENV=production`, qualquer cenário diferente de `success`, em pagamento
ou refund, interrompe a inicialização com
`Simulated provider scenarios other than success are not allowed when NODE_ENV=production`.

## Linha de base sem resiliência (08/12/2026)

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

### O que a 9.2 deve comparar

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

## Testes

```powershell
npm run test:provider-scenarios
```

17 testes unitários, sem banco: cada cenário, espera injetada, sequência, registro
de chamadas, referência de sucesso, configuração, trava de produção, factories e
a criação da instância na carga do módulo.
