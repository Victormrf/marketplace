# Etapa 9.1 — cenários controlados no provider simulado

Data: 08/12/2026. Branch: `feat/step-9-1-provider-scenarios`.

## Resultado

Os simuladores de pagamento e de refund provocam, por teste ou por variável de
ambiente, sucesso, lentidão, travamento, recusa definitiva, falha definitiva (só
refund), resultado desconhecido e indisponibilidade antes do processamento. Sem
variáveis, o comportamento é idêntico ao anterior: `test:payments` e
`test:refunds` passaram sem alteração. Nenhuma proteção foi adicionada.

Operação, variáveis e linha de base completa:
[PROVIDER_SCENARIOS.md](../../nodejs-backend/docs/PROVIDER_SCENARIOS.md).

## O que mudou

- `DevPaymentProvider` e `DevRefundProvider` recebem `{ scenario, latencyMs,
  hangMs, wait }`. O plano é um cenário ou uma sequência que repete o último item;
  `wait` é injetável; `callCount` e `calls` registram as chamadas por instância.
  A referência de sucesso não mudou.
- Novos erros `PaymentProviderUnavailableError` e
  `RefundProviderUnavailableError`, para recusa antes de processar.
- `hang` espera `hangMs` (padrão 5 min) e termina como resultado desconhecido.
  Essa escolha é do implementador: o handoff não definia o desfecho após a espera.
- `providerScenarioConfig` valida `PAYMENT_PROVIDER_SCENARIO`,
  `REFUND_PROVIDER_SCENARIO`, `PROVIDER_SIMULATED_LATENCY_MS` (0–60.000) e
  `PROVIDER_SIMULATED_HANG_MS` (1–3.600.000), com sequências de até 20 itens.
  Com `NODE_ENV=production`, qualquer cenário diferente de `success` impede a
  inicialização.
- `createPaymentProvider`/`createRefundProvider` criam a instância uma vez na
  carga do módulo; os services a usam como valor padrão do construtor, que
  mantém a mesma assinatura.

## Linha de base sem resiliência

| Cenário | Pagamento: estado / HTTP | Refund: estado / HTTP |
| --- | --- | --- |
| `success` | `CREATED` com referência / 201 | `COMPLETED` / 201 |
| `slow` (300 ms) | `CREATED` com referência / 201, 435 ms | `COMPLETED` / 201, 422 ms |
| `hang` (1.500 ms) | `CREATED` sem referência / 500, 1.598 ms | `PROCESSING` / 500, 1.608 ms |
| `decline` | `FAILED` (`PROVIDER_DECLINED`) / 500 | `DECLINED` / 500 |
| `definitive_failure` | — | `FAILED` / 500 |
| `unknown` | `CREATED` sem referência / 500 | `PROCESSING` / 500 |
| `unavailable` | `CREATED` sem referência / 500 | `PROCESSING` / 500 |

Pontos para a 9.2:

- Todo erro do provider vira 500, inclusive recusas definitivas.
- `hang` prende o request pela espera inteira; com o padrão, seriam 5 min.
- `unavailable` deixa o mesmo estado que `unknown`, embora repetir seja seguro.

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:provider-scenarios` (novo) | 17/17 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |

`npx tsc --noEmit` e `npm run build` passaram. O novo arquivo entrou em
`scripts/run-all-tests.js`.

## Limitações

- A linha de base tem uma amostra por cenário, em `marketplace_dev`. Os tempos HTTP
  incluem o aquecimento do primeiro request de cada processo (~100 ms).
- A sequência configurada por variável de ambiente é consumida por processo, não
  por request nem por pedido.
- O script da linha de base ficou fora do repositório, por não estar no escopo
  permitido.
