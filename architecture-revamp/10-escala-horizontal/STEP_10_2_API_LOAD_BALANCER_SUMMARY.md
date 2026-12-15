# Etapa 10.2 — várias instâncias da API atrás de um load balancer

Branch: `feat/step-10-2-api-load-balancer`. Detalhes operacionais em
[HORIZONTAL_SCALING.md](../../nodejs-backend/docs/HORIZONTAL_SCALING.md).

## Resultado

- **F1:** Nginx `1.27.3-alpine` em `docker-compose.api-lb.yml`, publicado só em
  `127.0.0.1:8060`. Usa `least_conn` e health check passivo
  (`max_fails=1 fail_timeout=10s`). Só uma falha de conexão passa para outra
  instância; um POST já enviado nunca é repetido. A configuração está em
  `infra/nginx/api-lb.conf`.
- **F2:** `scripts/api-instances.js` sobe de 1 a 3 instâncias a partir de `dist/`
  nas portas 8061 a 8063, todas com o mesmo ambiente. Só `PORT` e `INSTANCE_ID`
  mudam. O script encerra todas juntas e não deixa processo órfão: cada instância
  para quando perde o supervisor.
- **F3 e F4:** rate limiting com janela fixa no Redis do cache (`INCR` e
  `PEXPIRE` num `MULTI`), com prefixo próprio `mkt:rl`. É desligado por padrão e
  fail open, com métrica e log limitado. Ao exceder o limite, responde `429`
  com `Retry-After`.
  - Login: limite por IP do cliente.
  - Checkout e criação de tentativa de pagamento: limite pelo `sub` do JWT.
  - Os limites vêm de variáveis validadas. O Redis da fila é recusado.
- **F5:** o `P2024` vira `503` com `Retry-After: 2` pelo helper
  `respondPoolExhausted`, chamado antes do 500 genérico nos 15 controllers.
- **F6:** `TRUST_PROXY_HOPS` (padrão 0, de 0 a 5). O Nginx substitui o
  `X-Forwarded-For` pelo endereço que ele viu e propaga ou gera um
  `X-Request-ID` UUID. O `http.completed` passou a registrar o `clientIp`.
- **F7:** `proxy_read_timeout` e `proxy_send_timeout` de 15 s;
  `proxy_connect_timeout` de 2 s.
- `X-Instance-Id` em toda resposta quando `INSTANCE_ID` está definido. O
  `/metrics` responde 404 pelo balanceador.

### Fora da letra do handoff (para decisão)

- **`authMiddleware` também usa o helper do `P2024`.** O cenário de pool esgotado
  revelou que toda rota autenticada respondia **401** com o pool cheio: o
  middleware consulta o usuário no banco e trata qualquer erro como credencial
  inválida. Sem a mudança, a F5 não valeria para nenhuma rota autenticada, e o
  cliente entenderia que a sessão caiu. A mudança é uma linha no `catch` e
  mantém 401 em todos os outros casos.
- **`tests/request-logging.test.js` foi ajustado.** Ele fixava 500 para `P2024`
  no checkout; agora espera 503 só nesse código. O log `checkout.failed` com
  `DATABASE_TIMEOUT` continua igual.

## Validação com 3 instâncias (sem carga)

`test:api-load-balancer`: 9/9 em duas execuções seguidas, contra `marketplace_dev`
e o Redis do cache, com o Nginx de pé.

| Cenário | Evidência |
| --- | --- |
| Distribuição | 12 requisições pelo Nginx chegam a `api-1`, `api-2` e `api-3` |
| IP real | O `clientIp` no log da instância é igual ao `$remote_addr` no access log do Nginx para o mesmo `X-Request-ID`; o `X-Forwarded-For: 203.0.113.9` forjado é ignorado |
| Autenticação entre instâncias | Login numa instância; `GET /cart` com o cookie responde 200 em outras, pelo Nginx e direto nas 3 portas. Logout limpa o cookie, e sem cookie a rota responde 401 |
| Idempotência | Uma mesma `Idempotency-Key` enviada às 3 instâncias ao mesmo tempo: um `201`, um pedido no banco; o replay responde `200` com `Idempotency-Replayed` |
| Última unidade | Dois clientes em instâncias diferentes: `201` e `409`; `reservedQuantity` 1 e uma reserva |
| Orçamento de conexões | `connection_limit=4` por instância; 24 requisições em paralelo ficam no máximo em 12 conexões (`pg_stat_activity` por `application_name`) |
| Contador compartilhado | Mesma identidade alternando entre as 3 instâncias: 5 × `401`, depois `429` com `Retry-After`. Pelo Nginx, o limite também é atingido |
| Fail open | Com o Redis do cache parado, uma identidade acima do limite recebe `401` (não `429`) nas 3 instâncias. A métrica `error` sobe e `rate_limit.store.failed` aparece no log. Com o Redis de volta, a contagem é retomada |
| Pool esgotado | Instância de teste na porta 8064 com `connection_limit=1` e `pool_timeout=1`. Com o pool preso, `GET /cart` e `GET /products` respondem `503` com `Retry-After: 2`; depois de liberar, `200` |

O teste cria e remove as próprias fixtures (ids `78200000-…`) e apaga as chaves
do prefixo de rate limiting que usou. No fim não sobraram usuários, conexões nem
instâncias.

## Testes

| Suíte | Resultado |
| --- | --- |
| `test:rate-limit` (novo) | 13/13 |
| `test:api-load-balancer` (novo, integração) | 9/9 (duas execuções) |
| `npx tsc --noEmit` e `npm run build` | ok |
| `test:database-pool` | 7/7 |
| `test:checkout` | 15/15 |
| `test:auth` | 18/18 |
| `test:payments` | 14/14 |
| `test:refunds` | 8/8 |
| `test:provider-resilience` | 26/26 |
| `test:provider-resilience:http` | 7/7 |
| `test:metrics` | 15/15 |
| `test:tracing` | 11/11 |
| `run-all-tests` (29 arquivos, inclui `request-logging` ajustado) | 397/397 |

Nenhuma carga, nenhum k6 e nenhum acesso a `marketplace_scale`.

## Limitações

- **Instâncias paradas:** o Nginx guarda conexões keepalive e marcas de falha por
  até 10 s. Logo depois que as instâncias reiniciam, as primeiras requisições
  podem receber 502. O teste espera o balanceador estabilizar. Reinício e
  encerramento gracioso são da 10.3.
- **Health check:** é só passivo (Nginx OSS). Um readiness 503 por pool cheio não
  tira a instância da rotação.
- **Janela fixa:** permite até o dobro do limite na virada da janela.
- **Login pelo Nginx no Docker Desktop:** o IP que o Nginx vê é o gateway da
  rede Docker, então todos os clientes locais dividem a mesma cota de login. Num
  ambiente real, o IP visto seria o do cliente.
- **`TRUST_PROXY_HOPS=1` com a API acessível direto** deixa o cliente escolher o
  IP. Por isso as instâncias escutam só em `127.0.0.1`.
