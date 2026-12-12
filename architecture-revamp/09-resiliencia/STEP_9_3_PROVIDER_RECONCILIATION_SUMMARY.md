# Etapa 9.3 — reconciliação de pagamentos e refunds ambíguos

Data: 11/12/2026. Branch: `feat/step-9-3-provider-reconciliation`.

## Resultado

Um job de execução única (`job:providers:reconcile`) resolve tentativas de
pagamento `CREATED` sem referência e refunds `PROCESSING` deixados por resultado
desconhecido, timeout, `unavailable` esgotado ou breaker aberto. Ele repete o
provisionamento com a mesma identidade, pelo provider com a resiliência da 9.2
(C1), e só muda o estado diante de uma resposta do provider (C2). As cinco
origens foram reconciliadas em pagamento e refund com **no máximo um
processamento por identidade** no simulador, inclusive com duas execuções
simultâneas e com a corrida contra a própria requisição.

Operação, classificação, comando e medição:
[PROVIDER_RECONCILIATION.md](../../nodejs-backend/docs/PROVIDER_RECONCILIATION.md).
Base: [9.1](STEP_9_1_PROVIDER_SCENARIOS_SUMMARY.md) e
[9.2](STEP_9_2_PROVIDER_RESILIENCE_SUMMARY.md).

## O que foi implementado

- **Simulador (C6):** `ProcessingLedger` registra, por `paymentAttemptId` ou
  `refundId`, a referência e quantas vezes houve processamento efetivo (no máximo
  um) e quantas vezes foi pedido. `success` ficou idempotente por identidade. O
  novo cenário `unknown_after_processing` processa e lança resultado
  desconhecido; a configuração o aceita e a trava de produção o recusa. O ledger
  pode ser compartilhado entre simuladores para representar o provider voltando.
- **Repositories:** `findReconcilable` em pagamento e refund, com keyset por
  `createdAt` e `id`, sem lock. `setProviderReference` passou a tratar como o
  mesmo resultado um concorrente que gravou a **mesma** referência (C5); antes,
  isso virava conflito.
- **Reconciliação** em `src/reconciliation/`: configuração validada
  (`RECONCILE_MIN_AGE_MS` 60 s, `RECONCILE_STALE_AFTER_MS` 24 h,
  `RECONCILE_BATCH_SIZE` 100), descoberta paginada, releitura antes de processar,
  classificação em `reconciled`, `declined`, `still_pending`, `skipped` e `error`,
  e um runner sequencial em que um registro com problema não interrompe os demais.
  Registros parados continuam sendo tentados e geram log e métrica (C4).
- **Comando (C3):** `src/jobs/providerReconciliationJob.ts`, com `--payments`,
  `--refunds` e `--dry-run`. Sem fila, worker, scheduler ou Redis.
- **Observabilidade:** `marketplace_reconciliation_records_total{kind,result}`,
  `marketplace_reconciliation_stale_records_total{kind}` e os eventos
  `reconciliation.run.started`, `reconciliation.run.completed` e
  `reconciliation.record.stale`. O logger ganhou os campos `recordId` (só UUID) e
  `dryRun`.

## Medição (resumo)

| Origem | Antes (pagamento / refund) | Depois | Processamentos por identidade | Job com provider de volta |
| --- | --- | --- | --- | --- |
| `unknown` | `CREATED` / `PROCESSING` | com ref / `COMPLETED` | 1 | 9 ms / 16 ms |
| `unknown_after_processing` | `CREATED` / `PROCESSING` | com ref / `COMPLETED` | 1 (já processado antes) | 8 ms / 15 ms |
| `hang` (timeout) | `CREATED` / `PROCESSING` | com ref / `COMPLETED` | 1 | 8 ms / 15 ms |
| `unavailable` esgotado | `CREATED` / `PROCESSING` | com ref / `COMPLETED` | 1 | 9 ms / 19 ms |
| Breaker aberto | `CREATED` / `PROCESSING` | com ref / `COMPLETED` | 1 | 8 ms / 16 ms |

Com o provider ainda fora, todas as origens ficaram `still_pending` sem mudança de
estado. O comando real resolveu 3 pagamentos e 3 refunds em 120 ms de job e 273 ms
de processo.

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:provider-reconciliation` (novo) | 15/15 |
| `test:provider-reconciliation:integration` (novo, `marketplace_dev`) | 15/15 |
| `test:provider-scenarios` | 17/17 |
| `test:provider-resilience` | 26/26 |
| `test:provider-resilience:http` | 7/7 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:metrics` | 15/15 |

`npx tsc --noEmit` e `npm run build` passaram. Nenhum teste existente foi
alterado.

## Proposta para decisão

Índices parciais para a descoberta (detalhes e SQL na documentação de operação):
`payment_attempt ("createdAt", "id") WHERE status = 'CREATED' AND
"providerReference" IS NULL` e `refund ("createdAt", "id") WHERE status =
'PROCESSING'`. Sem eles, cada página da descoberta varre a tabela inteira. Não
foram criados, porque índices estão fora do escopo da etapa.

## Limitações

- **Idempotência depende do provider.** A prova usa o simulador, que é idempotente
  por identidade. Um provider real precisa aceitar a mesma chave
  (`paymentAttemptId` / `refundId`) como chave de idempotência; isso precisa ser
  confirmado quando houver integração real.
- **Execução manual.** Sem scheduler, o tempo real até resolver é o intervalo até
  alguém rodar o comando. Agendar fica para decisão futura.
- **Métricas do job não são coletadas.** O processo do job não expõe `/metrics`;
  os contadores existem no registry, mas se perdem ao fim. A saída operacional é o
  resumo em JSON e os logs.
- **Corrida com HTTP.** Não existe rota HTTP que provisione uma tentativa existente
  (`provisionAttempt` não é exposto). A corrida foi provada contra o
  provisionamento da própria requisição, chamado em paralelo, e contra um `POST`
  de nova tentativa no mesmo pedido, que respondeu `409` sem criar outra tentativa.
- **Refunds em `REQUESTED`.** Um refund que parou antes de ir a `PROCESSING` não
  é coberto, porque nunca chegou ao provider; fica fora desta etapa.
- **Breaker em processo.** Cada execução do job tem o seu breaker, que começa
  fechado; um job sobre muitos registros com o provider fora abre o breaker
  depois de 5 falhas e classifica o resto como `still_pending` sem chamar o
  provider.
- Medição com uma amostra por origem, em `marketplace_dev`; os scripts de
  medição ficaram fora do repositório.
