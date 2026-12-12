# Reconciliação de pagamentos e refunds ambíguos — etapa 9.3

Quando o provider não confirma o resultado, a tentativa de pagamento fica em
`CREATED` sem `providerReference` e o refund fica em `PROCESSING`. Isso acontece
com resultado desconhecido, timeout, `unavailable` depois das tentativas ou
breaker aberto. Esses registros bloqueiam um novo pagamento do pedido (`409`) ou
reservam saldo de refund. O job desta etapa os resolve **sem gerar cobrança nem
reembolso duplicado**.

Código: `src/reconciliation/`, `src/jobs/providerReconciliationJob.ts`, as
consultas `findReconcilable` nos repositories e o `ProcessingLedger` em
`src/providers/simulatedScenarios.ts`.

## Como funciona

1. **Descoberta** paginada por keyset (`createdAt`, `id`), do mais antigo para o
   mais novo, em lotes de `RECONCILE_BATCH_SIZE`:
   - pagamentos: `status = CREATED`, `providerReference IS NULL`;
   - refunds: `status = PROCESSING`;
   - nos dois casos, `createdAt` anterior a agora menos `RECONCILE_MIN_AGE_MS`.
2. **Releitura** do registro logo antes de processar. Se ele já mudou de estado
   (ou ganhou referência), o resultado é `skipped` e o provider não é chamado.
3. **Provisionamento com a mesma identidade:** `PaymentService.provisionAttempt`
   ou `RefundService.provisionRefund`, pelo provider com a resiliência da 9.2.
   O port não ganhou método novo.
4. **Classificação:**

| Resposta | Resultado | Efeito no registro |
| --- | --- | --- |
| Sucesso | `reconciled` | Pagamento ganha a referência; refund ganha a referência e vai a `COMPLETED` |
| Recusa ou falha definitiva | `declined` | Transições existentes: pagamento `FAILED`; refund `DECLINED` ou `FAILED` |
| Desconhecido, timeout, `unavailable` ou breaker aberto | `still_pending` | Nenhum: fica para a próxima execução |
| O registro mudou antes ou durante o processamento | `skipped` | Nenhum |
| Erro inesperado | `error` | Nenhum; os demais registros seguem |

Nada é marcado como falho por tempo. Com o breaker aberto, o decorador recusa a
chamada sem chegar ao provider, e o registro fica `still_pending`.

## Segurança com execuções simultâneas

- **Provider idempotente por identidade.** O provider recebe sempre o mesmo
  `paymentAttemptId` ou `refundId`. O simulador registra o que processou e, numa
  repetição, devolve a mesma referência sem processar de novo.
- **Referência gravada uma vez.** `setProviderReference` só grava com
  `providerReference IS NULL`. Se um concorrente já gravou a **mesma** referência,
  o resultado é o mesmo e não há erro; uma referência diferente continua sendo
  conflito.
- **Refund concluído uma vez.** A transição trava a tentativa de pagamento com
  `FOR UPDATE`, atualiza só a partir do status esperado e, se o refund já está
  `COMPLETED`, devolve o registro sem regravar.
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
- `--dry-run` lista o que seria reconciliado (`would_reconcile`) sem chamar o
  provider e sem contar métricas.
- Roda uma vez, imprime um resumo em JSON (contagem por tipo e resultado, parados
  e a lista de pendentes) e encerra as conexões. Não sobe servidor HTTP.
- O processo encerra explicitamente ao fim, porque uma chamada abandonada pelo
  timeout ainda pode manter um timer vivo.
- O provider é o mesmo da API: `PAYMENT_PROVIDER_SCENARIO`,
  `REFUND_PROVIDER_SCENARIO` e as variáveis de resiliência valem também aqui.

| Variável | Valores | Padrão |
| --- | --- | --- |
| `RECONCILE_MIN_AGE_MS` | 15.000 a 86.400.000 | 60.000 |
| `RECONCILE_STALE_AFTER_MS` | maior que a carência, até 30 dias | 86.400.000 (24 h) |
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
| `reconciliation.record.stale` | warn | `provider` (tipo), `recordId`, `durationMs` (idade) |

Registros parados há mais que `RECONCILE_STALE_AFTER_MS` continuam sendo tentados
e geram o log e a métrica para revisão manual. O `recordId` é o UUID do registro;
nenhum dado do cliente entra no log.

O job roda num processo próprio, que não expõe `/metrics`: as métricas ficam no
registry desse processo e se perdem ao fim. Na prática, a saída operacional é o
resumo em JSON e os logs.

## Medição de falha e recuperação (11/12/2026)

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

## Testes

```powershell
npm run test:provider-reconciliation
```

```powershell
npm run test:provider-reconciliation:integration
```

- `test:provider-reconciliation`: 15 testes unitários, sem banco: simulador
  idempotente e `unknown_after_processing`, paginação, carência e filtros,
  classificação de cada resposta, isolamento de erros, modo de simulação,
  registros parados, configuração e argumentos.
- `test:provider-reconciliation:integration`: 15 testes com `marketplace_dev`:
  filtros reais da descoberta, as cinco origens em pagamento e refund, provider
  que continua falhando, recusa durante a reconciliação, duas execuções
  simultâneas, corrida com o provisionamento da própria requisição e com um novo
  `POST` HTTP, e o fluxo normal de pagamento depois da reconciliação.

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
  WHERE "status" = 'PROCESSING';
```

Índices parciais ficam pequenos (só os registros pendentes, normalmente poucos) e
atendem a ordenação e o keyset sem ordenar em memória. O custo não foi medido em
escala.
