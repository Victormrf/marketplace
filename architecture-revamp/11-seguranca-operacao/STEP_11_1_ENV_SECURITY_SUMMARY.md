# Etapa 11.1 — variáveis de ambiente, secrets e revisão de segurança

Branch: `feat/step-11-1-env-security`. Referência das variáveis em
[ENVIRONMENT.md](../../nodejs-backend/docs/ENVIRONMENT.md).

## Resultado

- **D1, validação central:** `src/config/bootstrap.ts` é o primeiro import dos seis
  entrypoints. Ele carrega o `.env` sem sobrescrever o que já está definido e chama
  `src/config/env.ts`, que junta os erros de todos os validadores. Um processo
  inválido lista nomes e motivos, nunca valores, e sai com código 1 sem abrir a
  porta. Importar a aplicação não dispara nada disso.
- **Validadores extraídos:** rate limit, cache, fila, descoberta e encerramento
  foram movidos, sem mudança de regra, para arquivos puros em `src/config/`. Os
  módulos de origem continuam exportando os mesmos nomes.
- **D2 e D3, ambientes e processos:** `NODE_ENV` aceita só os três nomes. Cada
  processo valida apenas o que usa, e as regras de produção estão em
  [ENVIRONMENT.md](../../nodejs-backend/docs/ENVIRONMENT.md#regras-só-de-produção).
- **D5, JWT:** `HS256` fixo nos dois `jwt.verify` e na assinatura. O token e o cookie
  da API duram 1 hora e saem da mesma constante; o cookie durava 24 horas.
- **D6 e D7, CORS e cabeçalhos:** origens em `CORS_ALLOWED_ORIGINS`, nenhuma por
  padrão em produção, e o domínio da Vercel saiu do código. Os quatro cabeçalhos
  vão em toda resposta, inclusive 404 e erros, em que o Express trocaria o CSP por
  um mais fraco. `X-Powered-By` foi desligado.
- **D8, upload:** 5 MiB e um arquivo por requisição, com respostas 413 e 400
  próprias. O `public_id` é um UUID, sem o nome enviado pelo cliente.
- **D2, D9 e D10, exemplos:** três arquivos no backend e um no frontend, sem secrets
  reais. Um teste compara as variáveis lidas em `src/` com a tabela e os exemplos.

### Conferência das variáveis

Grep de `env.NOME` e `process.env.NOME` em `nodejs-backend/src`: **49 variáveis
distintas**. A tabela do backend em `ENVIRONMENT.md` tem as mesmas 49.
`.env.example` e `.env.test.example` têm as 49. O `.env.production.example` tem 43:
faltam de propósito as 6 do simulador, incluindo
`PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION`. O teste `test:env` repete essa conferência.

## Revisão de segurança

Classificação: **ok**, **corrigido** (nesta etapa) ou **achado** (registrado e não
alterado; detalhes na seção seguinte). Caminhos relativos a `nodejs-backend/`.

| Área | Item | Situação | Evidência |
| --- | --- | --- | --- |
| Autenticação | Senha com bcrypt, custo 10 | ok | `src/services/userService.ts:69,102` |
| Autenticação | Algoritmo do JWT não era fixado | corrigido | `src/middlewares/authMiddleware.ts:23`, `src/middlewares/rateLimit.ts:95` |
| Autenticação | Cookie da API durava mais que o token | corrigido | `src/utils/jwt.ts:7,21` |
| Autenticação | `JWT_SECRET` só falhava no primeiro uso | corrigido | `src/config/env.ts` |
| Autenticação | Usuário inativo é barrado a cada requisição | ok | `src/middlewares/authMiddleware.ts:27-29` |
| Autenticação | Cadastro não aceita o papel `ADMIN` | ok | `src/services/userService.ts:59` |
| Autenticação | Cookie do BFF continua com 24 h | achado A1 | `nextjs-frontend/app/api/session/login/route.ts:29` |
| Autenticação | `sameSite: "none"` em produção | achado A2 | `src/utils/jwt.ts:20` |
| Autenticação | Troca de senha e revogação de sessão | achado A3 | `src/services/userService.ts:96-103` |
| CORS e cabeçalhos | Origens fixas no código | corrigido | `src/config/cors.ts` |
| CORS e cabeçalhos | Sem cabeçalhos de segurança, com `X-Powered-By` | corrigido | `src/server.ts:83-84` |
| CORS e cabeçalhos | HSTS | ok (fica no proxy com TLS, D7) | — |
| Rate limit | Login por IP, checkout e pagamento por usuário | ok | `src/server.ts:165-167` |
| Rate limit | Libera a requisição se o Redis cair (fail-open) | ok (decisão da 10.2, com métrica e log) | `src/middlewares/rateLimit.ts:162` |
| Rate limit | Cadastro sem limite | achado A4 | `src/controllers/userController.ts:28` |
| Upload | Sem limite de tamanho ou quantidade | corrigido | `src/config/multerConfig.ts:26` |
| Upload | Nome do cliente no `public_id` | corrigido | `src/config/multerConfig.ts` |
| Upload | Arquivo enviado antes das checagens | achado A5 | `src/controllers/productController.ts:121` |
| Exposição de dados | Senha nunca sai nas respostas | ok | `src/repositories/userRepository.ts:4` |
| Exposição de dados | 500 genérico e 4xx com mensagens do domínio nos controllers | ok | `sendProductError` e equivalentes em `src/controllers/` |
| Exposição de dados | Erros que não passam pelos controllers | achado A6 | `src/server.ts:130` |
| Exposição de dados | Logs sem token, cookie ou senha | ok (lista fixa de campos) | `src/utils/logger.ts`, `safeContext` |
| Exposição de dados | `/docs` desligado em produção | ok | `src/server.ts:138` |
| Exposição de dados | `/metrics` só em loopback ou IP com token | ok, com a ressalva do achado A7 | `src/observability/metrics.ts:438-452` |
| Exposição de dados | `X-Instance-Id` público | achado A8 | `src/server.ts:111` |
| Dependências | Avisos do `npm audit` | achado A9 | `package-lock.json` |

### Achados

| # | Severidade | O que acontece | Proposta |
| --- | --- | --- | --- |
| A9 | **Alta** | `npm audit --omit=dev` lista 25 pacotes: 2 críticos (`proxy-addr` 2.0.7, `tar` 6.2.1), 10 altos (entre eles `jws` 3.2.2, `express`, `body-parser`, `cloudinary`) e 13 moderados. A exploração em cada caso **não foi analisada**. O aviso do `proxy-addr` trata de confiança por sub-rede, e aqui ela é por número de saltos. O do `cloudinary` trata de `&` em parâmetros, e o nome do cliente não entra mais neles. | Etapa própria: atualizar o que não quebra compatibilidade e avaliar as versões maiores de `cloudinary` e OpenTelemetry. |
| A3 | Média | `PUT /users` troca a senha sem pedir a atual. Trocar a senha ou sair não invalida tokens já emitidos, que valem até 1 h. | Exigir a senha atual e guardar a data da última troca, recusando tokens anteriores. |
| A4 | Média | `POST /users/register` não tem limite. Cada chamada válida custa um bcrypt, e o 409 revela se um e-mail já existe. | Aplicar um limite por IP também ao cadastro. |
| A5 | Média | O multer envia o arquivo ao Cloudinary antes de o service checar papel e dados. Um 403 ou 400 depois disso deixa a imagem órfã. No 413, o que já foi transmitido é apagado em seguida. | Checar o papel antes do upload e apagar a imagem quando o service recusar. |
| A6 | Média | Não há middleware final de erros. Num JSON malformado, o Express escreve o erro bruto no stderr, fora do logger, e devolve HTML. Fora de produção, o corpo inclui o stack. O mesmo vale para falhas do Cloudinary. | Middleware final com resposta JSON genérica e registro pelo logger. |
| A1 | Baixa | O cookie que o navegador guarda é criado pelo Next.js com `maxAge` de 24 h. Depois de 1 h ele leva um token vencido, e a API responde 401. | Usar 1 h no BFF ou repassar o `Max-Age` da API. |
| A2 | Baixa | O cookie da API usa `sameSite: "none"` em produção. O navegador só fala com o BFF, que cria o próprio cookie com `lax`. | Avaliar `lax` ou `strict` na API. |
| A7 | Baixa | `/metrics` confia no endereço da conexão. Um proxy na mesma máquina chega como loopback e abriria o endpoint. O Nginx local já responde 404. | Repetir o bloqueio em qualquer proxy de produção. |
| A8 | Baixa | `X-Instance-Id` mostra ao cliente quantas instâncias existem e qual respondeu. | Avaliar removê-lo no Nginx e mantê-lo só nas portas internas. |
| A10 | Baixa | O login responde mais rápido quando o e-mail não existe, porque pula o bcrypt (`src/services/authService.ts:15-19`). A senha mínima é de 6 caracteres (`src/services/userService.ts:57`). | Comparar com um hash fixo nesse caso e rever o mínimo. |
| A11 | Baixa | `nodejs-backend/.gitignore` ignora só `.env`. Um `.env.production` criado por engano poderia ser commitado. | Ignorar `.env*`, com exceção dos exemplos. |
| A12 | Baixa | `src/jobs/deliveryStatusUpdater.ts:24` imprime o objeto de erro inteiro, que pode trazer detalhes do banco. | Registrar só um código, como os outros jobs. |

## Limites e pontos para decisão

- **Quem importa a aplicação não passa pela validação central.** É o caso do harness
  de carga e de `scripts/api-instances.js`, que sobem com `NODE_ENV` próprio. Seguem
  valendo os validadores de cada módulo, mas não as regras novas da D3. Se a imagem
  de produção (11.2) iniciar `dist/server.js`, a validação roda.
- **Avisos e erros da subida são texto simples no stderr**, não JSON. O logger só
  aceita uma lista fixa de eventos, e `src/utils/logger.ts` estava fora do escopo.
- **`METRICS_*`, `LOG_LEVEL` e `PRODUCT_DETAIL_CACHE_ENABLED` continuam tolerantes:**
  um valor inválido usa o padrão, sem erro. Os módulos já faziam assim. As
  variáveis do Cloudinary também não são exigidas; sem elas, só o upload falha.
- **`docs/openapi.yaml:52` ficou desatualizado:** ainda diz que o cookie vale 24
  horas e não cita o 413. O arquivo estava fora da lista permitida.
- `npm run build`, usado pelos novos scripts `test:*`, limpa o `dist`. Dois deles não
  devem rodar ao mesmo tempo.

## Testes

| Teste | Resultado |
| --- | --- |
| `test:env` | 24 de 24 |
| `test:security-headers` | 7 de 7 |
| `test:upload-security` | 13 de 13 |
| `test:session-token` | 2 de 2 |
| `test:rate-limit`, `test:metrics`, `test:logging`, `test:tracing`, `test:database-pool`, `test:product-cache` | 13, 15, 20, 11, 7 e 20, todos passando |
| `test:provider-scenarios`, `test:provider-resilience`, `test:provider-reconciliation` | 19, 26 e 25, todos passando |
| `test:delivery-queue`, `test:delivery-discovery`, `test:instance-shutdown` | 11, 6 e 7, todos passando |
| `test:load-api-start`, `test:load-plan` | 2 e 8, todos passando, sem mudança em `load/` |
| `test:auth`, `test:catalog-write`, `test:database-pool:integration` (PostgreSQL) | 18, 19 e 3, todos passando |
| `test:api-load-balancer` (PostgreSQL, Redis e Nginx) | 9 de 9 |

Nenhum teste obrigatório ficou de fora ou foi pulado. As suítes rodaram com
`node --test` sobre um único build, e não uma a uma pelos scripts, para o `dist` não
ser limpo no meio de outra. Nenhuma carga foi executada. Os testes de upload
substituem o Cloudinary, então o limite não foi exercitado contra o serviço real.
