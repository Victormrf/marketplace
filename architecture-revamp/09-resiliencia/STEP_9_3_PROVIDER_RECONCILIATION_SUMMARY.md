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

## 9.3b — correções da reconciliação e do simulador

Data: 12/12/2026. Mesma branch, commits depois de `bdf931d`. Origem: o
diagnóstico pós-9.3 sobre idempotência fora do processo e memória do simulador.

### O que mudou

- **Memória do simulador:** o registro de chamadas da `ScenarioSequence` ficou
  opcional (`recordCalls`). Ele continua ligado por padrão e é desligado nas
  instâncias criadas na carga do módulo, as únicas usadas pela API e pelo job. O
  `ProcessingLedger` passou a ter limite (`PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES`,
  padrão 10.000, de 1 a 1.000.000) e descarta as identidades mais antigas. Uma
  identidade descartada perde a idempotência simulada.
- **Refunds em `REQUESTED`:** a descoberta passou a incluí-los. O método novo
  `RefundService.resumeRequestedRefund` chama `RefundRepository.claimRequested`
  (`UPDATE ... WHERE status = 'REQUESTED'` sob o lock da tentativa de pagamento)
  e segue para o `provisionRefund`. Só quem fez a transição chama o provider.
  `requestRefund` e `provisionRefund` não mudaram.
- **Carência também sobre a última alteração:** o job ignora (`skipped`) um
  registro com `updatedAt` dentro de `RECONCILE_MIN_AGE_MS`. Sem isso, uma
  execução que lesse um refund recém-movido por outra para `PROCESSING` também
  chamaria o provider, porque o `createdAt` era antigo. O teste de concorrência
  pegou exatamente esse caso.
- **Prazo (C4 revisada):** acima de `RECONCILE_STALE_AFTER_MS`, o registro não
  chama mais o provider. Vira `stale_manual_review`, com log, métrica e lugar no
  `pending` do resumo, inclusive no `--dry-run`. O padrão passou a 12 h, e a
  configuração recusa valores acima de 23 h.
- **Contrato de idempotência:** comentários nos ports `PaymentProvider` e
  `RefundProvider` e nos campos `paymentAttemptId` e `refundId`. A assinatura não
  mudou.

### Medição (resumo)

| Caso | Resultado | Chamadas ao provider |
| --- | --- | --- |
| Refund em `REQUESTED`, provider fora e depois de volta | `still_pending` (vai a `PROCESSING`), depois `COMPLETED` em 20 ms | 1 / 1 |
| 3 refunds em `REQUESTED`, três chamadores simultâneos | 3 `COMPLETED`, 1 processamento cada | 3 no total |
| Pagamento `CREATED`, refund `PROCESSING` e refund `REQUESTED` com 13 h | `stale_manual_review`, inalterados | 0 |
| Comando real (3 acima do prazo + 1 `REQUESTED` novo) | 1 `reconciled`, 3 `stale_manual_review`, saída 0, 78 ms de job | 1 |

Detalhes em [PROVIDER_RECONCILIATION.md](../../nodejs-backend/docs/PROVIDER_RECONCILIATION.md).

### Testes

| Suíte | Resultado |
| --- | --- |
| `test:provider-reconciliation` | 25/25 (15 → 25) |
| `test:provider-reconciliation:integration` | 20/20 (15 → 20) |
| `test:provider-scenarios` | 17/17, sem alteração |
| `test:provider-resilience` | 26/26 |
| `test:provider-resilience:http` | 7/7 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:metrics` | 15/15 |

Na suíte da 9.3, dois testes mudaram porque codificavam a regra antiga: registro
acima do prazo era tentado de novo, e o padrão de `RECONCILE_STALE_AFTER_MS` era
24 h. O helper `age` dos testes de integração passou a envelhecer também
`updatedAt`.

### Pendências e limitações da 9.3b

- **Recusa do simulador em produção, adiada por decisão do usuário.** O harness
  de carga (`load/control.js serve` e `load/write-executor.js`) sobe a API com
  `NODE_ENV=production`; recusar o simulador ali quebraria a medição de carga. A
  trava continua recusando só os cenários de falha. Fica para o orquestrador
  decidir junto com o ajuste do harness, por exemplo com uma variável de opt-in
  explícita.
- **Requisição parada entre `REQUESTED` e `PROCESSING` por mais que a carência.**
  `requestRefund` continua usando a transição idempotente (o handoff proibiu
  mudar esse método). Se o job retomar o refund antes, a requisição ainda chama o
  provider com o mesmo `refundId`. A duplicidade fica contida pela idempotência
  do provider e pelas gravações condicionais. Exige uma requisição travada por
  mais de 60 s nesse ponto.
- **Registros acima do prazo ficam parados** até alguém resolvê-los à mão. Não
  existe ferramenta de revisão manual; a saída é a lista `pending` do resumo e o
  log `reconciliation.record.stale`.
- O limite do ledger e o registro de chamadas desligado valem só para o
  simulador. Com um provider real, o contrato documentado nos ports é que importa.
