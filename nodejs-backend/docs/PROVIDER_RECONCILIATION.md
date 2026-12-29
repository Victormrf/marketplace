# Reconciliação de pagamentos e refunds ambíguos — etapas 9.3 e 9.3b

Quando o provider não confirma o resultado, a tentativa de pagamento fica em
`CREATED` sem `providerReference` e o refund fica em `PROCESSING`. Isso acontece
com resultado desconhecido, timeout, `unavailable` depois das tentativas ou
breaker aberto. Esses registros bloqueiam um novo pagamento do pedido (`409`) ou
reservam saldo de refund. O job desta etapa os resolve **sem gerar cobrança nem
reembolso duplicado**. A 9.3b acrescentou os refunds parados em `REQUESTED` e
passou a mandar para revisão manual, sem chamar o provider, os registros mais
antigos que o prazo de idempotência.

Código: `src/reconciliation/`, `src/jobs/providerReconciliationJob.ts`, as
consultas `findReconcilable` nos repositories e o `ProcessingLedger` em
`src/providers/simulatedScenarios.ts`.

## Como funciona

1. **Descoberta** paginada por keyset (`createdAt`, `id`), do mais antigo para o
   mais novo, em lotes de `RECONCILE_BATCH_SIZE`:
   - pagamentos: `status = CREATED`, `providerReference IS NULL`;
   - refunds: `status` em `REQUESTED` ou `PROCESSING` (9.3b);
   - nos dois casos, `createdAt` anterior a agora menos `RECONCILE_MIN_AGE_MS`.
2. **Prazo (9.3b).** Um registro criado há mais de `RECONCILE_STALE_AFTER_MS`
   **não chama o provider**: vira `stale_manual_review`, com log e métrica, e
   fica como está.
3. **Releitura** do registro logo antes de processar. Se ele já mudou de estado
   (ou ganhou referência), o resultado é `skipped` e o provider não é chamado.
   Também é `skipped` o registro **alterado** dentro da carência (`updatedAt`),
   como um refund que outra execução acabou de tirar de `REQUESTED` e ainda está
   chamando o provider.
4. **Provisionamento com a mesma identidade:** `PaymentService.provisionAttempt`
   ou `RefundService.provisionRefund`, pelo provider com a resiliência da 9.2.
   Um refund em `REQUESTED` passa antes por `RefundService.resumeRequestedRefund`,
   que faz a transição condicional `REQUESTED → PROCESSING` e segue para o
   `provisionRefund`. O port não ganhou método novo.
5. **Classificação:**

| Resposta | Resultado | Efeito no registro |
| --- | --- | --- |
| Sucesso | `reconciled` | Pagamento ganha a referência e, com `captureStatus: "captured"`, vai a `CAPTURED` com o pedido `CONFIRMED` e a baixa do estoque; refund ganha a referência e vai a `COMPLETED` |
| Recusa ou falha definitiva | `declined` | Transições existentes: pagamento `FAILED`; refund `DECLINED` ou `FAILED` |
| Desconhecido, timeout, `unavailable` ou breaker aberto | `still_pending` | Nenhum: fica para a próxima execução |
| O registro mudou antes ou durante o processamento | `skipped` | Nenhum |
| Erro inesperado | `error` | Nenhum; os demais registros seguem |
| Registro além de `RECONCILE_STALE_AFTER_MS` (sem chamada) | `stale_manual_review` | Nenhum: fica para revisão manual |

Nada é marcado como falho por tempo: além do prazo, o job só deixa de chamar o
provider. Com o breaker aberto, o decorador recusa a chamada sem chegar ao
provider, e o registro fica `still_pending`.

**Por que parar no prazo.** Providers costumam guardar a chave de idempotência
por cerca de 24 h. Repetir a chamada depois disso pode virar uma nova cobrança ou
um novo reembolso. Por isso o padrão é 12 h e a configuração recusa valores acima
de 23 h. O contrato está documentado nos ports `PaymentProvider` e
`RefundProvider`: todo adapter deve enviar `paymentAttemptId` / `refundId` como
chave de idempotência, com validade maior que `RECONCILE_STALE_AFTER_MS`.

## Segurança com execuções simultâneas

- **Provider idempotente por identidade.** O provider recebe sempre o mesmo
  `paymentAttemptId` ou `refundId`. O simulador registra o que processou e, numa
  repetição, devolve a mesma referência sem processar de novo.
- **Referência gravada uma vez.** `setProviderReference` só grava com
  `providerReference IS NULL`. Se um concorrente já gravou a **mesma** referência,
  o resultado é o mesmo e não há erro; uma referência diferente continua sendo
  conflito.
- **Captura aplicada uma vez (11.2B).** `captureProvisioned` trava o pedido e grava
  referência, tentativa, estoque, pedido e histórico na mesma transação. Se ela
  falha, a tentativa continua `CREATED` sem referência e a próxima execução termina
  a captura com a mesma identidade. Uma repetição encontra `CAPTURED` e não faz nada.
- **Refund concluído uma vez.** A transição trava a tentativa de pagamento com
  `FOR UPDATE`, atualiza só a partir do status esperado e, se o refund já está
  `COMPLETED`, devolve o registro sem regravar.
- **Saída de `REQUESTED` uma vez (9.3b).** `claimRequested` faz
  `UPDATE ... WHERE status = 'REQUESTED'` sob o mesmo lock da transição. Só quem
  efetivamente moveu o refund recebe o registro e chama o provider; os demais
  recebem `ConflictError` (`skipped` no job). Diferente de `transition`, um refund
  que já está em `PROCESSING` não é devolvido como sucesso.
- **Saldo.** O saldo reembolsável é a soma dos refunds `REQUESTED`, `PROCESSING` e
  `COMPLETED`. Concluir um refund não cria linha nova, então o valor conta uma vez.

## Comando

```powershell
npm run build
```

```powershell
npm run job:providers:reconcile
```

```powershell
npm run job:providers:reconcile -- --payments --dry-run
```

- `--payments` ou `--refunds` limita o tipo; sem nenhum dos dois, roda ambos.
- `--dry-run` lista o que seria reconciliado (`would_reconcile`) e o que iria
  para revisão manual (`stale_manual_review`), sem chamar o provider e sem contar
  métricas.
- Roda uma vez, imprime um resumo em JSON (contagem por tipo e resultado, parados
  e a lista de pendentes) e encerra as conexões. Não sobe servidor HTTP.
- O processo encerra explicitamente ao fim, porque uma chamada abandonada pelo
  timeout ainda pode manter um timer vivo.
- O provider é o mesmo da API: `PAYMENT_PROVIDER_SCENARIO`,
  `REFUND_PROVIDER_SCENARIO` e as variáveis de resiliência valem também aqui.

| Variável | Valores | Padrão |
| --- | --- | --- |
| `RECONCILE_MIN_AGE_MS` | 15.000 a 86.400.000 | 60.000 |
| `RECONCILE_STALE_AFTER_MS` | maior que a carência, até 82.800.000 (23 h) | 43.200.000 (12 h) |
| `RECONCILE_BATCH_SIZE` | 1 a 1.000 | 100 |

A carência mínima de 15 s fica acima do pior caso de 9,6 s de uma requisição com a
configuração padrão da 9.2, para o job não disputar com uma requisição em
andamento.

## Observabilidade

| Métrica | Labels |
| --- | --- |
| `marketplace_reconciliation_records_total` | `kind` (`payment`/`refund`), `result` |
| `marketplace_reconciliation_stale_records_total` | `kind` |

| Evento | Nível | Contexto |
| --- | --- | --- |
| `reconciliation.run.started` | info | `dryRun` |
| `reconciliation.run.completed` | info | `dryRun`, `count`, `durationMs` |
| `reconciliation.record.stale` | warn | `provider` (tipo), `recordId`, `durationMs` (idade), `dryRun` |
| `reconciliation.run.failed` | error | `code`: `DATABASE_UNAVAILABLE`, `DATABASE_TIMEOUT`, `DATABASE_RETRYABLE_CONFLICT` ou `UNEXPECTED_RECONCILIATION_ERROR` |

Uma falha inesperada do job termina com saída 1 e só esse código: a mensagem
original pode citar o host do banco. Argumento ou configuração inválida continua
mostrando a mensagem, que é escrita pela própria aplicação.

Registros parados há mais que `RECONCILE_STALE_AFTER_MS` **não são mais tentados**
(9.3b): geram o log, a métrica de parados e o resultado `stale_manual_review`, e
aparecem na lista `pending` do resumo para revisão manual. O `recordId` é o UUID do registro;
nenhum dado do cliente entra no log.

O job roda num processo próprio, que não expõe `/metrics`: as métricas ficam no
registry desse processo e se perdem ao fim. Na prática, a saída operacional é o
resumo em JSON e os logs.

## Medição de falha e recuperação (11/12/2026)

> Medição anterior à 11.2B. Hoje, onde a tabela diz `CREATED` com ref na coluna
> "Depois", a tentativa termina em `CAPTURED`.

Em `marketplace_dev`, com fixtures próprias (18 pedidos, todos removidos). Para
cada origem, o registro foi criado pelo service real com o provider falhando,
envelhecido para fora da carência e reconciliado duas vezes: uma com o provider
ainda falhando e outra com ele de volta. O registro do simulador foi
compartilhado entre as fases para contar processamentos por identidade.

| Tipo | Origem | Requisição original | Antes | Job com provider fora | Depois | Chamadas ao provider (falha / fora / volta) | Processamentos por identidade (antes / final) | Tempo até resolver |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Pagamento | `unknown` | 36 ms | `CREATED` sem ref | `still_pending` | `CREATED` com ref | 1 / 1 / 1 | 0 / 1 | 9 ms |
| Pagamento | `unknown_after_processing` | 11 ms | `CREATED` sem ref | `still_pending` | `CREATED` com ref | 1 / 1 / 1 | 1 / 1 | 8 ms |
| Pagamento | `hang` (timeout de 3 s) | 3.014 ms | `CREATED` sem ref | `still_pending` | `CREATED` com ref | 1 / 1 / 1 | 0 / 1 | 8 ms |
| Pagamento | `unavailable` esgotado | 531 ms | `CREATED` sem ref | `still_pending` | `CREATED` com ref | 3 / 3 / 1 | 0 / 1 | 9 ms |
| Pagamento | Breaker aberto | 11 ms | `CREATED` sem ref | `still_pending` | `CREATED` com ref | 0 / 1 / 1 | 0 / 1 | 8 ms |
| Refund | `unknown` | 30 ms | `PROCESSING` | `still_pending` | `COMPLETED` com ref | 1 / 1 / 1 | 0 / 1 | 16 ms |
| Refund | `unknown_after_processing` | 21 ms | `PROCESSING` | `still_pending` | `COMPLETED` com ref | 1 / 1 / 1 | 1 / 1 | 15 ms |
| Refund | `hang` (timeout de 3 s) | 3.024 ms | `PROCESSING` | `still_pending` | `COMPLETED` com ref | 1 / 1 / 1 | 0 / 1 | 15 ms |
| Refund | `unavailable` esgotado | 525 ms | `PROCESSING` | `still_pending` | `COMPLETED` com ref | 3 / 3 / 1 | 0 / 1 | 19 ms |
| Refund | Breaker aberto | 21 ms | `PROCESSING` | `still_pending` | `COMPLETED` com ref | 0 / 1 / 1 | 0 / 1 | 16 ms |

- "Tempo até resolver" é a duração da execução do job que encontrou e resolveu o
  registro, contada a partir da troca para o provider saudável. Na prática, o
  atraso real é o intervalo até a próxima execução do job, que é manual nesta
  etapa.
- Na rodada "provider fora", `hang`, `unknown_after_processing` e o breaker foram
  representados por `unknown`, para não esperar outro timeout de 3 s; o efeito no
  registro é o mesmo (`still_pending`).
- Em `unknown_after_processing`, o provider já tinha processado antes da
  reconciliação e continuou com **um** processamento: a nova chamada devolveu a
  mesma referência.
- No breaker aberto, a requisição original não chegou ao provider (0 chamadas).

**Pelo comando real (`job:providers:reconcile`)**, sobre 3 pagamentos e 3 refunds
ambíguos criados com `unknown` e `unavailable`: todos `reconciled`, saída 0, 120 ms
de execução do job e 273 ms do processo inteiro, com os logs de início e fim. Antes
da medição, um `--dry-run` confirmou que `marketplace_dev` não tinha outros
registros ambíguos.

## Medição da 9.3b (12/12/2026)

Em `marketplace_dev`, com fixtures próprias, todas removidas ao fim (0 restantes).
Antes, um `--dry-run` confirmou que não havia outros registros pendentes. Os
registros foram envelhecidos em `createdAt` e `updatedAt`.

| Caso | Antes | Job com provider fora | Depois | Chamadas ao provider | Processamentos por identidade | Tempo até resolver |
| --- | --- | --- | --- | --- | --- | --- |
| Refund em `REQUESTED`, provider fora e depois de volta | `REQUESTED` | `still_pending`, vai a `PROCESSING` | `COMPLETED` com ref | 1 (fora) / 1 (volta) | 1 | 20 ms |
| Refund em `REQUESTED`, provider saudável | `REQUESTED` | — | `COMPLETED` com ref | 1 | 1 | 23 ms |
| 3 refunds em `REQUESTED`, duas execuções e um `resumeRequestedRefund` por refund, simultâneos | `REQUESTED` | — | 3 `COMPLETED` com ref | 3 no total (1 por refund) | 1 cada | — |
| Pagamento `CREATED` sem ref, 13 h (prazo de 12 h) | `CREATED` sem ref | — | `stale_manual_review`, inalterado | 0 | 0 | — |
| Refund `PROCESSING`, 13 h | `PROCESSING` | — | `stale_manual_review`, inalterado | 0 | 0 | — |
| Refund `REQUESTED`, 13 h | `REQUESTED` | — | `stale_manual_review`, inalterado | 0 | 0 | — |

- No caso simultâneo, as três chamadas diretas venceram a transição; as duas
  execuções do job classificaram os três refunds como `skipped`, sem chamar o
  provider.
- O `--dry-run` sobre os registros acima do prazo também mostrou
  `stale_manual_review` (1 pagamento, 2 refunds), sem chamada.
- **Pelo comando real**, sobre os três registros acima do prazo e um refund novo
  em `REQUESTED`: saída 0, 78 ms de job e 267 ms de processo. O refund novo foi
  `reconciled` (`COMPLETED`), os três antigos ficaram `stale_manual_review`, com
  3 logs `reconciliation.record.stale`, e permaneceram inalterados.

## Testes

```powershell
npm run test:provider-reconciliation
```

```powershell
npm run test:provider-reconciliation:integration
```

- `test:provider-reconciliation`: 25 testes unitários, sem banco: simulador
  idempotente e `unknown_after_processing`, paginação, carência e filtros,
  classificação de cada resposta, isolamento de erros, modo de simulação,
  registros acima do prazo (sem chamada, também no modo de simulação), registro
  alterado dentro da carência, status retomado (`REQUESTED`), configuração,
  argumentos e a memória do simulador (limite do ledger e registro de chamadas).
- `test:provider-reconciliation:integration`: 20 testes com `marketplace_dev`:
  filtros reais da descoberta, as cinco origens em pagamento e refund, provider
  que continua falhando, recusa durante a reconciliação, duas execuções
  simultâneas, corrida com o provisionamento da própria requisição e com um novo
  `POST` HTTP, o fluxo normal de pagamento depois da reconciliação e, na 9.3b,
  refunds em `REQUESTED` (descoberta, provider fora, retomadas simultâneas,
  retomada de refund que já saiu de `REQUESTED`) e registros acima do prazo.

## Proposta de índice (não aplicada)

A descoberta filtra por `status` e `createdAt`, mas os índices existentes começam
por `orderId` (pagamento) e `paymentAttemptId` (refund). Com volume, a consulta
vira varredura sequencial da tabela inteira a cada página. Proposta para decisão
do orquestrador:

```sql
CREATE INDEX "payment_attempt_reconcile_idx"
  ON "payment_attempt" ("createdAt", "id")
  WHERE "status" = 'CREATED' AND "providerReference" IS NULL;

CREATE INDEX "refund_reconcile_idx"
  ON "refund" ("createdAt", "id")
  WHERE "status" IN ('REQUESTED', 'PROCESSING');
```

Índices parciais ficam pequenos (só os registros pendentes, normalmente poucos) e
atendem a ordenação e o keyset sem ordenar em memória. O custo não foi medido em
escala.
