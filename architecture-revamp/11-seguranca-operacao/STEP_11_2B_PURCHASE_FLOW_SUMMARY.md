# Etapa 11.2B — fluxo de compra, do pagamento à avaliação

Branch: `feat/step-11-2b-purchase-flow`, a partir do `main` em `5a38873`. A 11.2C
continua na mesma branch.

Antes desta etapa nenhum pedido novo saía de `PENDING_PAYMENT` sem alguém mexer no
banco. Agora uma compra vai do checkout à avaliação só pela interface.

## O que mudou

| Tema | Mudança |
| --- | --- |
| Resposta do provider | `captureStatus` obrigatório: `captured` ou `pending`. O service reage a esse campo, sem olhar ambiente nem nome do provider |
| Captura | Referência, tentativa, estoque, pedido e histórico numa única transação, depois da resposta do provider |
| Estoque | Cada reserva `ACTIVE` vira venda, com movimento `SALE_COMMIT`, nos dois caminhos de captura |
| Entrega | `SHIPPED` e `DELIVERED` atualizam o `SellerOrder`; entregue, ele atualiza o `Order`. Vale para tela, job direto e workers |
| Pedido de várias lojas | Uma loja continua confirmando e processando com o pedido em `PARTIALLY_COMPLETED` |
| Log da reconciliação | Falha inesperada mostra só um código, sem host nem credencial |
| Frontend | O status do pedido e do `SellerOrder` muda na tela, sem F5 |

Sem migration, rota, variável, dependência ou container novo.

## Caminho dos estados

| Momento | Tentativa | Reserva | `Order` | `SellerOrder` | Entrega |
| --- | --- | --- | --- | --- | --- |
| Checkout | — | `ACTIVE` | `PENDING_PAYMENT` | `PENDING` | — |
| Pagamento `captured` | `CAPTURED` | `COMMITTED` | `CONFIRMED` | `PENDING` | — |
| Pagamento `pending` | `CREATED` com referência | `ACTIVE` | `PENDING_PAYMENT` | `PENDING` | — |
| Loja confirma e processa | `CAPTURED` | `COMMITTED` | `CONFIRMED` | `CONFIRMED`, depois `PROCESSING` | — |
| Entrega criada | `CAPTURED` | `COMMITTED` | `CONFIRMED` | `PROCESSING` | `SEPARATED`, depois `PROCESSING` |
| Envio | `CAPTURED` | `COMMITTED` | `CONFIRMED` | `SHIPPED` | `SHIPPED`, `COLLECTED`, `ARRIVED_AT_CENTER` |
| Entrega de parte das lojas | `CAPTURED` | `COMMITTED` | `PARTIALLY_COMPLETED` | `DELIVERED` | `DELIVERED` |
| Entrega de todas as lojas | `CAPTURED` | `COMMITTED` | `COMPLETED` | `DELIVERED` | `DELIVERED` |

`SellerOrder` cancelado não conta para o pedido ficar completo.

## Locks e falhas

- **Pagamento:** `Order`, depois inventários em ordem crescente de `id`, como no
  checkout.
- **Entrega:** delivery, `SellerOrder`, `Order`. O `Order` é travado antes de ler os
  irmãos, então de duas entregas simultâneas a segunda enxerga a primeira.
- **Falha no meio da captura:** nada é gravado. A tentativa segue `CREATED` sem
  referência, que é o que a reconciliação procura, e o job termina a captura com a
  mesma identidade.

## Testes

Executados localmente em 29/12/2026, todos aprovados.

| Grupo | Resultado |
| --- | --- |
| Unitários do backend | 364 em 32 suítes |
| Integrações pedidas | 168 em 15 suítes: `payments` 23, `refunds` 8, `provider-reconciliation` 20, `provider-resilience:http` 7, `checkout` 15, `orders` 14, `inventory` 14, `deliveries` 21, `delivery-queue` 7, `delivery-recovery` 5, `delivery-discovery` 5, `reviews` 10, `dashboard` 7, `product-cache` 4, `instance-failures` 8 |
| Integrações extras | 102 em 8 suítes: `auth`, `catalog-write`, `catalog-read`, `cart`, `customer-address`, `database-pool`, `api-load-balancer` e `load-fixtures` |
| Frontend | 32 testes, typecheck, lint e build |
| E2E | 14, com a compra completa em `e2e/purchase.spec.mjs` |

Não executado: `test:load-write-http`, que passa pelo executor de carga. A mudança
em `load/` foi coberta pelos testes unitários e por `load-fixtures`, mas a
verificação de uma tentativa `CAPTURED` contra o banco de carga não foi exercitada.

## Limitações

- **`FAILED` e `RETURNED` não se propagam** da entrega para o `SellerOrder` nem para o
  `Order`.
- **Estoque não volta** em refund, cancelamento ou devolução.
- **Registros antigos não são corrigidos.** Tentativas `CREATED` que já tinham
  referência não são encontradas pela reconciliação e bloqueiam nova tentativa.
  `SellerOrder` cuja entrega já estava em `DELIVERED` continua no estado anterior.
- **Pedido que muda durante a cobrança.** Se o provider captura e o pedido já não
  aceita a captura, nada é gravado e a reconciliação relata `error` até o prazo de
  revisão manual. Hoje nenhuma rota cancela pedido, mas a 11.2C precisa considerar
  esse caso.
- **`pending` ainda não tem quem o conclua.** Não existe webhook; a captura posterior
  é um método interno do service, coberto por testes.
