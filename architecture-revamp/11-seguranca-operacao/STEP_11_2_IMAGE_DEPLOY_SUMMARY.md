# Etapa 11.2 — imagem do backend e configuração de deploy

Branch: `feat/step-11-2-image-deploy-config`, a partir do `main` em `0a03694`.
Alvo: frontend na Vercel, API no Render, PostgreSQL no Neon e Redis no Upstash, em
planos gratuitos. **Nada foi publicado:** tudo abaixo foi testado localmente, em
26/12/2026.

## O que foi entregue

| Peça | Arquivo | Pontos principais |
| --- | --- | --- |
| Imagem única | `nodejs-backend/Dockerfile` | Node 24.21.0 em Debian slim, fixado por digest; usuário `node`; só dependências de produção |
| Contexto do build | `nodejs-backend/.dockerignore` | Lista do que **entra**; o resto fica fora, inclusive `.env*`, testes e `load/` |
| Compose local | `docker-compose.app.yml` | API em `127.0.0.1:8070`, limite de 512 MB; workers no profile `workers` |
| Render | `render.yaml` | Deploy manual; health check em `/health/live` para o Neon poder suspender |
| Migration | `.github/workflows/migrate.yml` | Só manual, pela conexão direta |
| Jobs | `.github/workflows/scheduled-jobs.yml` | Minuto 23, a cada 3 horas; desligado até `SCHEDULED_JOBS_ENABLED=true` |

As variáveis de cada serviço estão em
[ENVIRONMENT.md](../../nodejs-backend/docs/ENVIRONMENT.md#deploy-variáveis-de-cada-serviço).

### Decisões tomadas na implementação

- **`typescript` sai da imagem à mão.** É devDependency, mas o npm o mantém como peer
  opcional do Prisma.
- **Simulador no Render e no job de reconciliação:** os dois definem
  `PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true`. Sem isso nenhum sobe em produção,
  porque não existe provider real. **Confirmado pelo responsável em 26/12/2026** para
  o portfólio, que não movimenta dinheiro real.
- **Mascaramento nos workflows:** o GitHub só esconde o secret inteiro. Um passo
  mascara também host, usuário e senha da URL, que podem aparecer num erro do Prisma.
- **Limite de upload do frontend:** 4 MiB (4.194.304 bytes), abaixo do corte de
  4,5 MB da Vercel.

## Tamanho da imagem

| Medida | Valor |
| --- | --- |
| Comprimida, como é transferida | 142 MB |
| Arquivos no container (`du`) | 417 MB |
| `docker images` (soma as duas formas neste Docker) | 585 MB |

## Dependência de estado de sessão no banco

**Nenhuma na aplicação.** O pool do Neon trabalha por transação, então nada pode
depender da conexão continuar a mesma entre transações.

| Recurso | Uso em `src/` |
| --- | --- |
| Advisory lock, `LISTEN`/`NOTIFY`, tabela temporária, `search_path` | Nenhum |
| `SET` | Só `SET TRANSACTION READ ONLY`, dentro de transação (`health.ts`, `postgresMetrics.ts`) |
| `set_config('statement_timeout', …, true)` | Nos mesmos lugares; o `true` limita o efeito à transação |
| `FOR UPDATE` | Sempre dentro de `$transaction` |

O `prisma migrate deploy` usa advisory lock de sessão, por isso vai pela conexão
direta.

Além da leitura do código, a API e os dois jobs rodaram pela imagem com
`pgbouncer=true` através de um **PgBouncer 1.18 real em modo de transação**:
`/health/ready` 200, 30 cadastros simultâneos (30 × 201), buscas de produto 200 e
nenhum erro no PgBouncer.

## Resultados

### Imagem e Compose

| Teste | Resultado |
| --- | --- |
| Build a partir de checkout limpo | Passou |
| Conteúdo | Sem `.env*`, testes, `src`, `load` ou devDependencies; `uid=1000`, sem escrita em `/app` |
| Contexto sujo de propósito (`.env` em três pastas e `node_modules` falso) | Nada entrou |
| `dist` da imagem × `dist` commitado | Idênticos |
| Compose do zero | Migration aplicada, API saudável, `/health/ready` 200, cadastro 201, login 200 |
| Segunda migration | "No pending migrations"; o dump do banco não muda |
| Migration com falha | Sai com 1; a API fica criada, sem iniciar; `up` retorna 1 |
| Configuração inválida | 7 problemas listados, saída 1, nenhum valor mostrado |
| `docker stop` com login em andamento | O login terminou com 200; container saiu com 0 em 3 s |
| Workers | A delivery avançou uma vez; a segunda descoberta publicou 0 jobs |
| Jobs com `pgbouncer=true` | Os dois saíram com 0; repetir o avanço não mudou nada |

### IP do visitante, com a API do Compose

| Teste | Resultado |
| --- | --- |
| Direto na API, visitante A com o segredo | 10 logins e depois 429 |
| Visitante B com o segredo | Cota própria |
| Segredo errado e IP trocado a cada chamada | 429 pelo endereço real: forjar não rende cota nova |
| Pelo Next.js com `VERCEL=1`, navegador enviando `X-Client-IP` falso | O falso é ignorado; A bloqueado, B entra |

O cabeçalho `x-vercel-forwarded-for` foi simulado; a Vercel real não foi usada.

### Workflows e Render

- Os três YAML passaram nos esquemas publicados pelo SchemaStore e pelo Render, e
  uma cópia com erro foi recusada em cada um.
- As variáveis do `render.yaml`, com secrets fictícios, passam na validação da API.
- Os comandos dos workflows, extraídos dos próprios arquivos, rodaram em Linux num
  banco descartável. Com o banco fora do ar, os dois jobs executam e o conjunto
  termina em erro.
- **A execução real no GitHub e no Render não foi testada.** A condição `if` do
  agendamento e a do segundo passo só foram conferidas por leitura.

### Regressão

| Conjunto | Resultado |
| --- | --- |
| Backend: typecheck, build e OpenAPI | Passaram |
| Backend: unitários (32 suítes) | 360/360 |
| Backend: integrações | `auth` 18, `catalog-write` 19, `checkout` 15, `payments` 14, `provider-reconciliation` 20, `database-pool` 3, `delivery-queue` 7, `delivery-discovery` 5, `deliveries` 13, `api-load-balancer` 10, `instance-failures` 8 |
| Frontend: typecheck, lint e build | Passaram |
| Frontend: testes | 32/32 |
| Frontend: e2e | 13/13 |
| `npm audit --omit=dev` | Backend 3 moderados e frontend 0, sem mudança |

O aviso de demonstração foi conferido nos dois builds: 0 de 12 páginas geradas com
ele desligado e 12 de 12 com ele ligado.

## O que só o deploy real pode provar (11.4)

- Quantos proxies o Render põe à frente da API (`TRUST_PROXY_HOPS`).
- Que `x-vercel-forwarded-for` chega com um único IP. Com outro formato, o Next.js
  não envia nada e todos voltam a dividir a cota.
- Latência do Upstash contra o prazo de 75 ms do rate limiting. Acima dele, a
  requisição passa sem contar.
- Memória da API nos 512 MB do Render e tempo para acordar API e Neon juntos.
- Execução dos workflows, mascaramento e regras do environment `production`. Se ele
  exigir aprovação, o agendamento fica esperando por ela.

## Pendências

**11.2B**

- Confirmação de pagamento, propagação da entrega, dados de demonstração e travas do
  seed. O seed não está na imagem.
- `providerReconciliationJob.ts` ainda imprime `error.message`, que pode citar o host
  do banco. No GitHub o host sai mascarado; o ideal é o mesmo código seguro do outro
  job.
- `classifyDeliveryFailure` trata como falha definitiva o banco inacessível na
  primeira consulta, porque o Prisma não informa o código nesse caso. No job direto
  isso foi tratado; nos workers, que não vão ao ar agora, não.

**11.3:** CI de testes, incluindo o build da imagem e a validação dos workflows.

**11.4:** criar as contas e os secrets, rodar a migration, publicar, medir os itens
acima e só então ligar `SCHEDULED_JOBS_ENABLED`.

**Continuam abertos:** A2, A3, A5, A7, A8 e A10, da
[revisão da 11.1](STEP_11_1_ENV_SECURITY_SUMMARY.md).
