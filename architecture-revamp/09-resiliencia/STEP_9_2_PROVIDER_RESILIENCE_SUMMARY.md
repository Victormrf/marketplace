# Etapa 9.2 — resiliência nos providers de pagamento e refund

Data: 11/12/2026. Branch: `feat/step-9-2-provider-resilience`.

## Resultado

Os providers de pagamento e de refund usados pelos services passaram a ser o
simulador da 9.1 envolvido por um decorador que implementa o mesmo port e compõe,
nesta ordem, circuit breaker, retry e timeout por tentativa (R4). Sem dependência
nova (R1), sem mudança nos ports, nas transições de estado dos services, no
schema, em migrations ou no seed.

Operação, variáveis, métricas e a tabela antes/depois completa:
[PROVIDER_SCENARIOS.md](../../nodejs-backend/docs/PROVIDER_SCENARIOS.md).
Base: [resumo da 9.1](STEP_9_1_PROVIDER_SCENARIOS_SUMMARY.md).

## O que foi implementado

- **Peças genéricas** em `src/resilience/`, sem conhecer pagamento:
  - `withTimeout`: rejeita com `OperationTimeoutError`; a operação de baixo
    continua rodando, porque o port não aceita cancelamento.
  - `withRetry`: repete só o que a policy marca como repetível, com backoff
    exponencial, teto, jitter que só encurta a espera, máximo de tentativas e
    espera injetável.
  - `CircuitBreaker`: fechado, aberto e semiaberto, com uma chamada de teste no
    semiaberto e relógio injetável. Erro que não conta zera a contagem.
  - `runResilient`: compõe as três na ordem da R4.
- **Decoradores** `ResilientPaymentProvider` e `ResilientRefundProvider`:
  - repetem só `...UnavailableError` (R2);
  - timeout vira `...UnknownResultError` e não é repetido (R3);
  - unavailable (após esgotar), timeout e unknown contam para o breaker;
    recusas e falhas definitivas não;
  - breaker aberto lança `PaymentProviderCircuitOpenError` /
    `RefundProviderCircuitOpenError` sem chamar o provider;
  - um breaker por provider e por processo (R5).
- **Configuração** em `providerResilienceConfig.ts`, fora de
  `simulatedScenarios.ts`: timeout 3.000 ms, 3 tentativas, backoff 200 ms
  dobrando até 2.000 ms com jitter de 50%, breaker com 5 falhas e 30 s. Pior caso
  com os padrões: 3 × 3.000 + 200 + 400 = **9.600 ms**; configurações com pior caso
  de 15.000 ms ou mais são recusadas na inicialização.
- **Factories** movidas para `providerFactories.ts`, retornando o port com o
  decorador em volta do simulador. Mover evitou import circular entre o módulo do
  simulador e o decorador. Os services importam a instância de lá; a assinatura do
  construtor não mudou.
- **HTTP (R6)**, em `src/controllers/providerErrorResponse.ts`: recusa 402
  (pagamento) e 422 (refund); unavailable 503 com `Retry-After: 5`; breaker aberto
  503 com `Retry-After` igual ao tempo restante; unknown e timeout 504
  "aguardando confirmação"; outros erros continuam 500. Corpo `{ error, code }`
  sem a causa.
- **Observabilidade:** quatro métricas sem IDs (tentativas por resultado,
  repetições, rejeições por breaker e estado do breaker) e três eventos de log,
  só nas transições do breaker.

## Antes e depois (resumo)

| Cenário | Antes (pagamento / refund) | Depois (pagamento / refund) |
| --- | --- | --- |
| `success` | 201 / 201 | 201 / 201 |
| `slow` 3.500 ms | 201 / 201 | 504 em ~3,1 s / 504 em ~3,1 s |
| `hang` (5 min) | 500 após 5 min | 504 em ~3,1 s |
| `decline` | 500 | 402 / 422 |
| `definitive_failure` | — / 500 | — / 422 |
| `unknown` | 500 | 504 |
| `unavailable` sempre | 500 | 503 `Retry-After: 5`, 3 chamadas |
| `unavailable,unavailable,success` | 500 | 201, 3 chamadas |
| Breaker aberto | — | 503 `Retry-After: 30`, provider não chamado |

Os estados finais não mudaram em nenhum cenário.

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:provider-resilience` (novo) | 26/26 |
| `test:provider-resilience:http` (novo, `marketplace_dev`) | 7/7 |
| `test:provider-scenarios` | 17/17 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:metrics` | 15/15 |

`npx tsc --noEmit` e `npm run build` passaram. Os testes existentes de
pagamento e refund não foram alterados. Em `provider-scenarios.test.js`, os três
testes de factory foram ajustados ao novo contrato (retornam o port, com o
simulador em `inner`).

## Limitações

- **Resultado desconhecido segue sem resolução**, por desenho: tentativa
  `CREATED` e refund `PROCESSING` continuam bloqueando um novo pagamento do mesmo
  pedido e reservando o saldo do refund. Isso vale também para pedidos rejeitados
  pelo breaker ou que esgotaram `unavailable`, porque o registro local é criado
  antes da chamada ao provider. Fica para a 9.3.
- O breaker é por processo: com várias instâncias da API (fase 10), cada uma abre
  e fecha o seu.
- O `Retry-After` de `unavailable` é fixo (5 s), não configurável.
- O timeout não cancela a chamada ao provider; num provider real, a resposta
  tardia é descartada pelo decorador.
- A medição tem uma amostra por cenário, em `marketplace_dev`; os tempos incluem
  ~100 ms de aquecimento do primeiro request de cada processo.
- O script da medição "depois" ficou fora do repositório.
