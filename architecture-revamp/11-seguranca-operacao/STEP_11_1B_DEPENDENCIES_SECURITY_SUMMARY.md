# Etapa 11.1B — dependências vulneráveis e ajustes curtos de segurança

Branch: `feat/step-11-1b-dependencies-security`, a partir do `main` em `fdcc32e`.
Achados de origem: [resumo da 11.1](STEP_11_1_ENV_SECURITY_SUMMARY.md).

## Auditoria antes e depois

`npm audit`, medido em 26/12/2026:

| Aplicação | Escopo | Antes | Depois |
| --- | --- | --- | --- |
| Backend | `--omit=dev` | 25: 2 críticos, 10 altos, 13 moderados | **3 moderados** |
| Backend | completo | 27: 2 críticos, 11 altos, 13 moderados, 1 baixo | **3 moderados** |
| Frontend | `--omit=dev` | 14: 2 críticos, 9 altos, 3 moderados | **0** |
| Frontend | completo | 28: 3 críticos, 18 altos, 6 moderados, 1 baixo | **0** |

### Avisos restantes

São risco aceito (D5). O BullMQ 5.81.5 fixa as versões exatas das outras duas.

| Pacote | Aviso | Por que não alcança o projeto |
| --- | --- | --- |
| `cron-parser` 4.9.0 | Expressão cron maliciosa esgota a memória | O único agendador usa `every` (`src/jobs/deliveryDiscovery.ts:71-73`). Não há `pattern` nem cron em `src/` ou `scripts/`. |
| `semver` 7.8.5 | Expressão regular lenta ao ler uma **faixa** de versões | O BullMQ só compara a versão do Redis. O `jsonwebtoken` usa a mesma cópia, com faixas fixas no próprio código. |
| `bullmq` 5.81.5 | Herda os dois acima | — |

## Versões alteradas

| Aplicação | Dependência direta | De | Para |
| --- | --- | --- | --- |
| Backend | `multer` | 1.4.5-lts.2 | 2.5.0 |
| Backend | `@types/multer` | 1.4.12 | 2.3.0 |
| Backend | `cloudinary` | 1.41.3 | 2.12.1 |
| Backend | `multer-storage-cloudinary` | 4.0.0 | removido |
| Backend | `bcrypt` | 5.1.1 | 6.0.0 |
| Backend | `sdk-trace-node`, `sdk-trace-base` e `resources` (OpenTelemetry) | 2.0.1 | 2.12.2 |
| Backend | `exporter-trace-otlp-http` (OpenTelemetry) | 0.200.0 | 0.223.3 |
| Backend | `express` (só no lockfile) | 4.21.2 | 4.22.3 |
| Frontend | `next` e `eslint-config-next` | 15.3.0 | 15.5.31 |
| Frontend | `postcss`, `eslint` e `@eslint/eslintrc` (só no lockfile) | 8.5.3, 9.26.0 e 3.3.1 | 8.5.35, 9.39.5 e 3.3.7 |

- `npm audit fix` rodou sem `--force`. As demais mudanças são de pacotes
  indiretos, como `sucrase` 3.35.1, que eliminou o `glob`, e `sharp` 0.35.6, aceito
  pelo Next 15.5.31.
- No frontend, `overrides` faz o Next usar o `postcss` do projeto. Só a entrada da
  cópia antiga (8.4.31) foi retirada do lockfile e resolvida de novo.
- Os lockfiles mantêm as entradas opcionais de Linux: 3 no backend e, no frontend,
  de 37 para 40. Nenhuma dependência direta nova.

## O que mudou no código

- **Upload:** `src/config/cloudinaryStorage.ts` substitui o pacote removido. Mantém
  o streaming, os campos `path`, `size` e `filename` e a remoção com
  `invalidate: true`. Um erro no arquivo de entrada, no envio ou no SDK chama o
  multer uma única vez e esvazia a entrada, para a requisição não ficar presa.
- **Senhas:** um hash fixo gerado pelo bcrypt 5.1.1, antes da troca, é aceito pelo 6.
- **Tracing:** `src/observability/tracing.ts` não precisou mudar.
- **Cookie do frontend:** `maxAge` vem do `Max-Age` do cookie da API. Ausente,
  inválido ou zero vale 3600.
- **Limite do cadastro:** `POST /users/register`, por IP, com contador próprio e
  `RATE_LIMIT_REGISTER_MAX` (padrão 10). Agora são 50 variáveis.
- **Erros sem tratamento:** `src/middlewares/errorHandler.ts` responde em JSON
  genérico e registra `http.error.unhandled` só com método, status, código e
  `requestId`.
- **`.gitignore` do backend:** ignora `.env*`, exceto `.env*.example`.
- **`docs/openapi.yaml`:** cookie de 1 h, 413 nas quatro rotas de upload e 429 em
  login, cadastro, checkout e tentativa de pagamento.

## Situação dos achados

| # | Situação |
| --- | --- |
| A1 | Corrigido: o cookie do navegador dura o mesmo que o da API. |
| A4 | Corrigido, com o limite **desligado por padrão**, como os outros. O 409 ainda revela se um e-mail existe. |
| A6 | Corrigido para erros que chegam ao Express. O `sendError` dos controllers não mudou. |
| A9 | Corrigido, com os 3 moderados acima como risco aceito. |
| A11 | Corrigido e conferido com `git check-ignore`. |

A2, A3, A5, A7, A8, A10 e A12 continuam abertos, fora do escopo desta etapa.

## Limites e pontos para decisão

- **IP do cliente no Next.js:** o frontend chama a API a partir do servidor e não
  repassa o IP do navegador. Com o rate limit ligado, todos os logins e cadastros
  feitos pelo frontend contam no mesmo IP, e poucos usuários podem bloquear os
  demais. Fica para a 11.2, **antes** de ligar o limite em produção.
- **Cloudinary real não testado.** O SDK 2 foi exercitado contra um servidor HTTPS
  local, com credenciais fictícias: envio de 1 e 5 MiB, 413 com remoção e recusa do
  serviço. Falta um envio real em homologação.
- **Upload interrompido:** o SDK não permite cancelar o pedido HTTP já aberto. Ele
  termina no tempo limite do próprio SDK (60 s), sem afetar a resposta ao cliente.
- **Erro depois dos cabeçalhos:** o middleware chama `next` com um erro neutro, e não
  com o original. O Express imprime no stderr o erro que recebe, e isso exporia a
  mensagem e o stack.
- **Avisos do Next 15.5, não tratados:** `images.domains` está obsoleto, e o Next
  adota a raiz do repositório como raiz do projeto, porque existe outro
  `package-lock.json` lá. Isso muda os caminhos de um build `standalone` e deve ser
  decidido na 11.2, com `outputFileTracingRoot`.

## Testes

A linha de base, medida antes de qualquer mudança, não tinha falhas: builds, lint,
22 testes do frontend e 12 e2e.

| Teste | Resultado |
| --- | --- |
| `cloudinary-storage`, `password-hash`, `error-handler` (novos) | 10, 3 e 7 |
| `env`, `security-headers`, `upload-security`, `session-token` | 24, 7, 13 e 2 |
| `rate-limit`, `metrics`, `request-logging`, `tracing-health`, `database-pool`, `product-cache` | 15, 15, 20, 12, 7 e 20 |
| `provider-scenarios`, `provider-resilience`, `provider-reconciliation` | 19, 26 e 25 |
| `delivery-queue`, `delivery-discovery`, `delivery-progression`, `instance-shutdown` | 11, 6, 20 e 7 |
| `load-api-start`, `load-plan` | 2 e 8 |
| Integração: `auth`, `catalog-write`, `checkout`, `payments` | 18, 19, 15 e 14 |
| Integração: `database-pool`, `product-cache`, `delivery-queue`, `delivery-discovery` | 3, 4, 7 e 5 |
| Integração: `api-load-balancer`, `instance-failures` | 10 e 8 |
| Frontend: `test:checkout`, `test:dashboard`, `test:proxy`, `test:e2e:safety` | 2, 6, 14 e 1 |
| Frontend: `test:e2e` | 12 |

Todos passaram, sem testes pulados. As integrações e o e2e rodaram duas vezes: ao
fim da atualização de dependências e com o código final. `npm ci` foi validado nas
duas aplicações numa cópia limpa, onde o `dist` gerado saiu idêntico ao commitado.
Nenhuma carga foi executada.
