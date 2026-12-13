# Marketplace — possíveis melhorias

Lista de melhorias identificadas durante o revamp que **não** estão no roteiro. Cada item
registra o motivo, o desenho proposto e por que não foi feito agora. Nada aqui está
aprovado para implementação: um item só entra no
[roteiro](ARCHITECTURE_REVAMP_ROADMAP.md) por decisão do orquestrador e do responsável,
com handoff próprio.

## Como usar

- Acrescente um item com o próximo número (`PM-NN`) e o modelo abaixo.
- Ao levar um item para o roteiro, marque o status como **Promovido**, com a etapa e a
  data. Ao descartá-lo, marque **Descartado**, com o motivo.
- Status possíveis: **Proposto**, **Promovido** e **Descartado**.

Modelo:

```markdown
## PM-NN — Título

- **Status:** Proposto
- **Origem:** etapa ou conversa em que surgiu, com a data
- **Área:** domínio e camadas afetadas

### Problema
### Proposta
### Por que não agora
### Quando reavaliar
### Dependências e riscos
```

---

## PM-01 — Outbox para notificar o seller sobre pagamento capturado e refund concluído

- **Status:** Proposto
- **Origem:** discussão no fechamento da 9.3, em 12/12/2026
- **Área:** pagamentos e refunds (services, repositories e schema), filas (infraestrutura da
  fase 7) e um consumidor novo de notificações

### Problema

Quando um pagamento é capturado (`PaymentAttempt` em `CAPTURED`) ou um refund é concluído
(`Refund` em `COMPLETED`), o seller não é avisado. Notificar exige um efeito externo
(e-mail, push ou mensagem) que deve acontecer **uma vez** para cada transição, mesmo que a
API caia logo depois do commit.

O estado do banco não basta para reconstruir essa intenção. Um pagamento `CAPTURED` não
diz se o seller já foi avisado, e cada transição pode gerar vários efeitos (notificação,
atualização de dashboard, e-mail ao cliente). Esse é exatamente o critério registrado no
roteiro para reavaliar o outbox: uma intenção que não pode ser reconstruída pelo estado.

### Proposta

1. **Tabela de outbox** (por exemplo, `outbox_event`): `id`, `type`
   (`payment.captured`, `refund.completed`), `aggregateId`, `payload` JSON mínimo, sem
   dados pessoais, `status`, `attempts`, `nextAttemptAt` e datas.
2. **Gravação na mesma transação da transição.** O evento é inserido junto da mudança para
   `CAPTURED` (`PaymentAttemptRepository.capture`) e para `COMPLETED` (transição do
   refund). Ou os dois são gravados, ou nenhum.
3. **Relay:** um processo lê os eventos pendentes e os publica numa fila BullMQ, com
   `jobId` igual ao `id` do evento, reaproveitando a infraestrutura e os padrões da fase 7
   (descoberta paginada, publicação sequencial e recuperação por redescoberta).
4. **Consumidor de notificações:** um worker que envia a notificação ao seller. Como a
   entrega é pelo menos uma vez, ele registra o `id` do evento já processado (padrão
   **inbox**) para nunca notificar duas vezes.
5. **Observabilidade:** eventos pendentes, idade do evento mais antigo, publicações e
   falhas de envio.

### Por que não agora

- Não existe canal de notificação no projeto. O único utilitário de e-mail hoje é
  `normalizeEmail`, usado na autenticação, e não envia nada.
- Para o fluxo atual de payments e refunds, o próprio registro da tentativa ou do refund já
  funciona como um outbox implícito, e o job de reconciliação da 9.3 é o seu relay. Uma
  tabela de outbox não acrescenta garantia ao acionamento do provider.
- A fase 9 trata da resiliência das chamadas ao provider, não de comunicação com sellers.

### Quando reavaliar

- Quando houver requisito de notificar sellers ou clientes sobre pagamentos e refunds.
- Na fase 11, se o gateway real passar a confirmar pagamentos por webhook. Nesse caso, o
  **inbox** do webhook e o outbox das notificações devem ser desenhados juntos.
- Se a chamada ao provider passar a ser assíncrona (a API responde `202` e um worker
  chama o provider), porque publicar na fila exige atomicidade entre o PostgreSQL e o
  Redis.

### Dependências e riscos

- Exige mudança de schema e migration, e um canal de envio (provedor de e-mail ou push),
  que seria uma dependência e um custo novos.
- Entrega pelo menos uma vez: sem o inbox no consumidor, o seller pode ser notificado em
  duplicidade.
- A tabela cresce sem limite se não houver uma política de limpeza dos eventos
  publicados.
- Com várias instâncias da API (fase 10), o relay precisa ser seguro contra execução
  simultânea, como a descoberta da fase 7.
