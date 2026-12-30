# Etapa 11.2C — pedidos não pagos e catálogo de demonstração

Branch: `feat/step-11-2b-purchase-flow`, a mesma da 11.2B, a partir de `0fcf3c7`.
Sem migration, dependência ou container novo. A única variável nova é
`DEMO_SELLER_PASSWORD`. Nada foi executado no GitHub nem em serviço externo.

## O que mudou

| Tema | Mudança |
| --- | --- |
| Pedidos não pagos | O job `job:orders:cancel-unpaid` cancela e devolve a reserva ao estoque disponível |
| Agendamento | Novo passo no workflow `Scheduled jobs`, depois da reconciliação, mesmo se um passo anterior falhar |
| Catálogo | O job `job:demo:catalog` cria 2 lojas fictícias e 12 produtos; em produção, pelo workflow manual `Create demo catalog` |
| Avaliação | `comment` pode ser omitido ao avaliar produto ou loja |

## Quem é cancelado

O pedido precisa cumprir tudo:

- está em `PENDING_PAYMENT`;
- tem reserva `ACTIVE`, e todas elas já passaram do `expiresAt` (sem prazo não vence);
- não tem tentativa `CREATED`, `PROCESSING`, `AUTHORIZED` nem `CAPTURED`.

## Efeitos do cancelamento

Tudo na mesma transação, uma por pedido:

| Registro | Mudança |
| --- | --- |
| `Order` | `CANCELLED`, `cancelledAt` e histórico |
| `SellerOrder` | `PENDING` → `CANCELLED`, `cancelledAt` e histórico; outro status desfaz tudo e conta como erro |
| Reserva | `ACTIVE` → `EXPIRED`, com `releasedAt` |
| Inventário | `reservedQuantity` diminui; `onHandQuantity` não muda |
| Movimento | Um `RELEASE` por reserva |

## Pagamento e cancelamento ao mesmo tempo

O job trava o `Order` e só então confere as condições de novo. A criação da
tentativa e a captura usam a mesma trava:

- **a tentativa veio antes:** o cancelamento não acontece;
- **o cancelamento veio antes:** a nova tentativa recebe 409, sem chamar o provider.

Assim, uma resposta "capturado" não encontra um pedido cancelado por este job, o que
resolve o caso deixado em aberto na 11.2B. A trava e a leitura das reservas são uma
função só, `lockActiveReservations`, também usada pela captura.

## Catálogo

- Ids fixos e uma transação. O job só inclui o que falta, então rodar de novo, ou duas
  vezes ao mesmo tempo, não duplica nada nem desfaz edições.
- E-mail do catálogo em uso por outro usuário: nada é gravado e o código é
  `DEMO_CATALOG_EMAIL_CONFLICT`.
- A senha é conferida antes de abrir o banco, e os valores publicados no repositório
  são recusados.

## Testes

Executados localmente em 29/12/2026, todos aprovados.

| Grupo | Resultado |
| --- | --- |
| Cancelamento | 13 em `test:unpaid-orders` |
| Catálogo | 5 em `test:demo-catalog` |
| Unitários do backend | 365 em 32 suítes |
| Regressões de integração | 157 em 13 suítes: `payments` 23, `refunds` 8, `checkout` 15, `orders` 14, `inventory` 14, `cart` 5, `deliveries` 21, `reviews` 11, `dashboard` 7, `provider-reconciliation` 20, `provider-resilience:http` 7, `product-cache` 4, `instance-failures` 8 |
| Frontend | 32 testes, typecheck, lint e build |
| E2E | 14 |
| Imagem | Os dois jobs rodaram duas vezes cada, contra um banco descartável; a segunda vez não mudou nada |

Não executados: os workflows no GitHub, conferidos só pela estrutura do YAML, e
`test:load-write-http`, que usa o executor de carga.

Os testes do cancelamento e do catálogo criam um banco descartável no PostgreSQL local
e o apagam ao final, porque os jobs percorrem tabelas inteiras. Nenhum pedido do banco
de desenvolvimento é tocado.

## Limitações

- **Prazo real de cancelamento:** com o agendamento de 3 horas, o pedido é cancelado na
  primeira execução depois do prazo, não aos 15 minutos.
- **Tentativa sem resposta definitiva:** o pedido não é cancelado e mantém o estoque
  reservado até a tentativa ser resolvida.
- **Senha das lojas:** o catálogo não troca a senha de contas já criadas.
- **Busca sem índice próprio:** não há índice de `order` por status, e esta etapa não
  podia criar migration. Reavaliar se o volume de pedidos crescer.
