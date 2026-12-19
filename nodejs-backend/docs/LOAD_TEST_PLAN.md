# Referência exploratória mínima — etapa 5.2

## Etapa 10.4 — comparação 1 × 3 instâncias (16/12/2026)

**Estado:** 16 dos 18 tickets foram consumidos: 6 leituras completas, 6
leituras interrompidas por paradas de conexão do ambiente e as 4 escritas
verificadas. Os dois tickets de cache (`10.4-product-3x-cache-off` e `-on`)
continuam livres. Uma primeira tentativa tinha parado na guarda de memória.
Resultado em
[STEP_10_4_SCALE_COMPARISON_SUMMARY.md](../../architecture-revamp/10-escala-horizontal/STEP_10_4_SCALE_COMPARISON_SUMMARY.md).

### Mudanças no harness

- **Ticket por ID.** `currentAuthorization.tickets` lista uma autorização por
  rodada.
  - Leituras: `load:read -- CENÁRIO VARIANTE ESTÁGIO --ticket ID`.
  - Escritas: `load:fixture -- ... --reference --ticket ID`.
  - Cenário, variante e estágio precisam coincidir com o ticket, que também
    define o destino e os pisos de memória da leitura smoke (início 1,25 GiB,
    interrupção abaixo de 1 GiB).
  - Sem `--ticket`, tudo funciona como antes.
  - Os IDs da 5.2 nunca valem como ticket.
  - Leituras consumidas ficam em `load/.local/<id>.consumed.json`; escritas, em
    `scale_ops.reference_authorizations`, com o ID do ticket.
- **Estágios de comparação.** `comparisonStages` define `scale-2vu`,
  `scale-5vu` e `scale-10vu`, com 45 iterações por VU, 1 s de pausa e no
  máximo 60 s. Só um ticket os alcança; os estágios da 5.1 não mudaram.
- **Destino Nginx.** `http://127.0.0.1:8060` entrou ao lado de 8051 para k6,
  manifesto de sessões e transporte de escrita. `load:instances --confirm-scale`
  faz a mesma pré-verificação de banco e ambiente do `load:api`. Depois sobe as
  3 instâncias (`scripts/api-instances.js`) em `marketplace_scale`, com
  `connection_limit=5` cada, opt-in do simulador e `METRICS_ENABLED=true`. A
  cada segundo, soma CPU e memória das três, lidas do `/metrics` de cada uma em
  loopback; uma instância que reinicia interrompe a telemetria. Com esse
  destino, o executor de escrita usa as instâncias em vez de subir a própria
  API.

### Sequência das rodadas (uma vez cada)

Antes de cada configuração: `npm.cmd run build`, PostgreSQL de escala de pé e
pelo menos 1,25 GiB livres.

```powershell
# 1 instância: terminal próprio
$env:METRICS_ENABLED='true'; npm.cmd run load:api -- --confirm-scale --read-smoke
```

```powershell
npm.cmd run load:sessions -- --confirm-scale --read-smoke
```

```powershell
npm.cmd run load:read -- product popular-one scale-2vu --ticket 10.4-product-1x-2vu
```

Repetir a leitura para `scale-5vu` e `scale-10vu`, e depois para
`catalog all`, cada uma com o seu ticket. Para as escritas, parar o `load:api`
(o executor sobe a própria API em 8051) e, para cada cenário:

```powershell
npm.cmd run load:fixture -- prepare checkout-shared 2 --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures --ticket 10.4-checkout-shared-1x
```

```powershell
npm.cmd run load:fixture -- run reference NAMESPACE:checkout-shared:reference --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures --ticket 10.4-checkout-shared-1x
```

```powershell
npm.cmd run load:fixture -- reconcile --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
```

```powershell
npm.cmd run load:fixture -- recover API_AND_RUNNER_STOPPED --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures --ticket 10.4-checkout-shared-1x
```

Para 3 instâncias: subir o Nginx (`docker compose -f docker-compose.api-lb.yml
up -d`, na raiz) e, em terminal próprio,
`npm.cmd run load:instances -- --confirm-scale --read-smoke`. As sessões usam
`--target http://127.0.0.1:8060`, e as rodadas usam os tickets `-3x-`. Para
recuperar uma escrita, parar as instâncias e religá-las antes do próximo
experimento. As rodadas de cache (`10.4-product-3x-cache-off` e `-on`, 10 VUs)
precisam do Redis do cache de pé, com `CACHE_REDIS_URL` e
`PRODUCT_DETAIL_CACHE_ENABLED` iguais a `false` e depois `true`, religando as
instâncias entre as duas.

## Estado vigente após execução em 26/10/2026

**Quatro experimentos concluídos em escala, uma execução por experimento**, com recuperação explícita após cada escrita, 30.349 registros históricos preservados e 18 invariantes aprovadas. Resultados em `LOAD_BASELINE_REPORT.md`; próxima etapa 5.3. O bloqueio de memória descrito no histórico abaixo foi superado por autorização direta e nova disponibilidade de recursos.

O responsável autorizou **monitorar RAM sem piso mínimo**, exclusivamente nos quatro experimentos reference. A configuração conserva mínimos zero nesse perfil; isso não garante segurança nem altera guardas dos outros estágios. Memória mínima medida 4,013 GiB. CPU sustentada 85%/15 s, armazenamento e limites de operações/tempo continuam obrigatórios.

`load:api` e `load:sessions --reference` agora selecionam a mesma política reference dos executores. Testes da guarda usam um piso explícito ao validar interrupção; a política sem piso possui regressão própria. Autorização não libera outros cenários.

Ao terminar: `reducedBaseline.enabled=false`, `executionStatus=completed-four-scale-experiments-fixtures-recovered`; ambos os tickets de leitura consumidos e duas autorizações operacionais de escrita persistentes. **Os comandos de execução abaixo são históricos/referência e não autorizam repetir rodadas concluídas.** Não apagar tickets, criar outro namespace ou habilitar o perfil para contornar a restrição. Nova rodada requer decisão explícita e identificação própria.

Inspeção somente leitura: `npm.cmd run scale:verify`, `npm.cmd run scale:status` e `npm.cmd run load:fixture -- status --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures`, com banco exclusivo disponível. Container e API próprios encerrados após inspeção final; volume/dataset mantidos. Não usar purge para recuperar experimentos.

## Histórico operacional — políticas e bloqueios substituídos

## Execução mínima vigente em 26/10/2026

O objetivo é referência funcional pequena, **não estresse, capacidade ou percentis confiáveis**. Substitui o plano anterior de 20 GETs/2 VUs e a matriz de 59. Scripts adicionais continuam opcionais; não ampliar agora.

| Experimento            | Executor/limite                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------ |
| Produto popular        | Node HTTP, 1 usuário, 5 GETs seriais ao mesmo produto, pausa de 1 s entre chamadas   |
| Dashboard summary      | Node HTTP, 1 usuário, 5 GETs seriais do mesmo seller, pausa de 1 s                   |
| Checkout compartilhado | Node HTTP, 2 customers/carrinhos próprios,1 unidade,2 chamadas coordenadas sem pausa |
| Idempotência           | Node HTTP, uma identidade/chave/payload,2 chamadas coordenadas sem pausa             |

Teto de 60 s, timeout de 10 s/request, sem retry automático. Leituras fazem **cinco GETs totais ao alvo**, sem sexto request de aquecimento. Login/identidade e descoberta SQL são preparação separada. O executor agora é node-http-minimal; **não misturar números com k6 anterior**.

### Fases independentes e resultado real

1. Build/typecheck/testes sem banco concluídos antes de serviços/experimentos.
2. Banco dedicado iniciado separadamente, memória registrada antes/PG/API; três testes PostgreSQL pendentes passaram um por vez. Falha parcial foi recuperada explicitamente; histórico preservado; recursos próprios encerrados.
3. Pré-inicialização de escala: **513.331.200 bytes =489,6 MiB**, com PostgreSQL/API de escala parados. A guarda de 512 MiB bloqueou antes do banco. Não houve retry nem início dos quatro experimentos.

Preparação/testes dedicados estão concluídos; não dependem mais da liberação do executor de carga. Só a fase de escala está bloqueada. Não há fixture de escala a recuperar.

### Guarda emergencial e custo do harness

512 MiB disponíveis antes e durante, exclusivamente modo reference. **Não é recomendação geral nem garantia de segurança.** Interromper também por instabilidade, CPU >85% sustentada por 15 s, tempo/operações e orçamento/disco. Não reduzir novamente por iniciativa do executor.

O coletor mínimo usa somente os.freemem, contadores de CPU do host e statfs do Windows a cada 100 ms, sem sobreposição. Não executa Docker, PowerShell ou SQL durante requests. Medidas detalhadas de banco/PGDATA/WAL/Windows ficam antes/depois. As margens 5/10 GiB, logs e temporários da 4.3 permanecem. Poucas amostras não estabelecem picos por processo ou histórico SQL; CPU sem intervalo é null, nunca zero inventado.

No teste dedicado, fases observadas: 1067,1 MiB parados;987,2 MiB após PG;832,1–849,6 MiB após API. Esses deltas não são atribuição exclusiva a um processo. O coletor periódico custou até 0,791 ms; detalhes antes/depois2,717–2,812 s, **fora** da janela. A idempotência terminou antes de 100 ms, sem intervalo CPU representativo.

### Comandos operacionais — após intervenção de memória

Não refazer testes aprovados sem mudança que justifique regressão. Os três PostgreSQL já passaram. Para reprodução futura independente:

```powershell
npm.cmd run test:load-minimal
npm.cmd run test:load-reference
npx.cmd tsc --noEmit
npm.cmd run build

# Depois de encerrar build/testes sem banco, preparar só o banco dedicado:
npm.cmd run load:minimal-memory -- fixture-test stopped
npm.cmd run load:fixture-test:prepare -- --reference
npm.cmd run load:minimal-memory -- fixture-test postgres
# Confirmar  >=512 MiB antes de cada etapa; o teste valida de novo após a API.
$previousReferenceTest = $env:TEST_REFERENCE_POSTGRES
try {
  $env:TEST_REFERENCE_POSTGRES = "yes"
  npm.cmd run test:load-reference
} finally {
  $env:TEST_REFERENCE_POSTGRES = $previousReferenceTest
}
docker stop marketplace-load-test-postgres
```

Testes atuais:53 puros e3 PostgreSQL aprovados, incluindo proteção de destino, falha parcial e recuperação. O flag TEST_REFERENCE_POSTGRES usa somente marketplace_load_test:5436/API 8052, nunca o small. Não executa cleanup em falha.

**Retomada de escala:** disponibilizar RAM suficiente no host para sustentar 512 MiB **depois** de PG/API, com margem adicional. Nesta entrega o host estava abaixo do piso antes deles; nenhum processo próprio foi a causa dessa falta inicial. O responsável pode reduzir voluntariamente consumo de aplicativos que escolher ou disponibilizar outro host; o agente não encerra aplicativos/serviços nem altera Docker/pagefile/durabilidade.

Após essa intervenção, habilitar conscientemente reducedBaseline.enabled, preservando quotas e tickets. Não pedir aceite entre sucessos já autorizados, mas parar em qualquer falha/ambiguidade; não repetir aprovados:

```powershell
npm.cmd run load:minimal-memory -- scale stopped
docker start marketplace-scale-postgres
npm.cmd run load:minimal-memory -- scale postgres
npm.cmd run scale:verify
# Terminal dedicado; memória após API é registrada automaticamente:
npm.cmd run load:api -- --confirm-scale --reference
# Preparação separada e depois somente as duas leituras:
npm.cmd run load:sessions -- --confirm-scale --reference
npm.cmd run load:read -- product popular-one reference
npm.cmd run load:read -- dashboard high reference /dashboard/seller/summary
```

Só iniciar cada comando de execução depois de conferir a guarda. Parar a API de leitura própria antes dos checkouts; cada checkout inicia/encerra a própria API compilada 8051. Contexto de fixture reference só aceita dois participantes/operações e os dois cenários:

```powershell
# Escolher checkout-shared, recuperar com sucesso; depois idempotency.
npm.cmd run load:fixture -- prepare CENARIO 2 --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- run reference NAMESPACE:CENARIO:reference --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- reconcile --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- recover API_AND_RUNNER_STOPPED --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
```

Manifesto e tickets persistentes impedem repetir; confirmação de destino inclui usuário/porta/marcador SQL/container/volume, não só localhost. Preparação verifica contagens/invariantes/hashes. Resultado desconhecido: consultar por leitura, preservar chave, não preparar outro conjunto. Recuperação é separada, explícita e transacional só do grafo experimental; sem purge da 4.3, liberação fictícia de reservas ou alteração de históricos. Se a memória bloquear após preparar e nenhuma operação foi iniciada/ambígua, conferir isso por leitura e recuperar explicitamente.

Leituras devem registrar cinco latências individuais, min/mediana/max, duração e validação. Checkouts priorizam contagens/ownership/saldos: um pedido, uma reserva/movimento e uma chave concluída; 409 pelo motivo exato. Replay também é comparado integralmente em memória, sem gravar bodies. Relatórios limitados ficam ignorados em load/results; memória por fase em load/.local/minimal-memory-\*.json.

**Estado atual:** reducedBaseline.enabled=false, aguardando intervenção de memória; 5.2 parcial. Contagens/invariantes atuais de escala não foram reconfirmadas com seu banco parado; nenhum dado histórico foi modificado. Concluir só após os quatro resultados reais e recuperações; 5.3 fica como análise curta de limitações/repetições, sem exigir gargalos/otimizações.

## Histórico anterior — critérios substituídos

O texto abaixo permanece apenas para rastreabilidade. As quotas e guardas vigentes são as da seção mínima acima.

# Plano da baseline reduzida — etapa 5.2

## Decisão vigente — 26/10/2026

Este handoff **substitui a matriz anterior de 59 combinações**. O fechamento requer somente os quatro experimentos abaixo, com conteúdo/resultados corretos e integridade comprovada. Smokes/baixo/gradual completos, carrinho, pagamento, checkout distribuído e outros endpoints ficam **opcionais**, sem expansão agora. Não se busca capacidade máxima nem se exige descobrir gargalos.

| Experimento obrigatório | Quota                                                                                 | Verificação                                                |
| ----------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Produto popular         | Um produto descoberto da base, 2 VUs, 20 GETs                                         | Oráculo SQL, conteúdo, latência de referência              |
| Dashboard               | Seller high, somente /dashboard/seller/summary, 2 VUs, 20 GETs                        | Agregação e latência corretas                              |
| Checkout compartilhado  | 2 customers próprios, carrinhos prontos, estoque de 1 unidade, 2 chamadas coordenadas | Um pedido, um 409 pelo motivo exato, uma reserva           |
| Idempotência            | Uma identidade/carrinho, mesma chave/endereço, 2 chamadas coordenadas                 | Um pedido, uma chave concluída, reservas/movimentos únicos |

Para todos: teto de **60 s**, timeout de **10 s/request**, nenhum retry automático. Leituras pausam 1 s por operação; checkouts não pausam entre as duas chamadas. Não é preciso novo aceite entre sucessos dos quatro experimentos autorizados, mas falha/resultado desconhecido/violação interrompe a sequência; não repetir aprovados nem escalar quotas. No máximo um diagnóstico explicitamente limitado com a mesma chave/payload, fora da medição, se necessário; não gerar outra chave.

### Guardas proporcionais e estado desta entrega

Somente o modo `reference` dos quatro experimentos usa início >=**1,25 GiB**, com API e observador prontos, e interrupção <**1 GiB**. CPU >85% por 15 s, conexões/locks, alvo preventivo de 5 GiB, teto de 10 GiB e margens reais do Windows continuam. Coleta serial leve com timestamps/custo; configuração estática e detalhes antes/depois fora da janela. CPU por processo/queries são amostras auxiliares, não atribuição completa; nenhuma exigência de tracing ou observabilidade adicional. Rodada curta pode não produzir amostras representativas.

**Bloqueado antes de começar:** RAM disponível chegou a **838.131.712 bytes (0,781 GiB)**, abaixo do início, sem API/observador iniciados. Nenhum container, conexão SQL, fixture ou experimento foi iniciado nesta entrega. Não insistir em nova tentativa nem encerrar aplicativos/alterar configuração global. `reducedBaseline.enabled=false` e executionStatus=blocked-before-start-memory suspendem o perfil até decisão do responsável.

As contagens/invariantes atuais de escala não foram reconfirmadas com PostgreSQL parado; valores da entrega anterior são históricos. Nenhum dado foi alterado. Os novos três testes PostgreSQL do modo reference ficaram pendentes; testes anteriores de falha parcial/recuperação (12) e HTTP real (6) não substituem a validação das novas adaptações.

### Reutilização implementada

- Produto popular-one seleciona só o primeiro produto descoberto; dashboard fixa seller high e endpoint summary. A allowlist verifica variante, estágio e endpoint. Tickets de leitura são individuais e consumidos atomicamente.
- Fixtures reference só permitem checkout-shared/idempotency, duas operações; estoque compartilhado é 1. Contexto explicitamente reference isola a política de memória dos scripts opcionais, que preservam suas quotas.
- Em escala, confirmações de ambiente e namespace continuam obrigatórias. O modo reference não habilita globalmente writesEnabled. Autorização persistente em scale_ops.reference_authorizations impede repetir um checkout mesmo após recuperar seu grafo; só é criada pela preparação explicitamente autorizada, nunca pelo start da aplicação.
- Pós-condições conferem uma reserva ACTIVE de quantidade1, um movimento RESERVATION de delta1, uma chave COMPLETED e saldos corretos; 409 precisa do motivo exato. Despacho coordenado e requests sobrepostas não equivalem a medir contenção de banco em escala.
- Recuperação separada e explícita verifica grafo/FKs, hashes e invariantes. Sem cleanup em falha, purge da 4.3 ou liberação artificial de saldo. Campos/status de negócio não foram alterados.

### Validação e retomada futura — não executar enquanto bloqueado

Sem banco: `npm.cmd run test:load-reference` executa **3 testes puros**. Regressões: test:load-plan, test:load-baseline, test:load-writes, test:load-write-executor e test:load-resources. Typecheck e build permanecem pertinentes. Nenhuma dependência adicionada.

Depois de decisão sobre ambiente/recursos, testar primeiro no destino dedicado:

```powershell
npm.cmd run load:fixture-test:prepare -- --reference
$previousReferenceTest = $env:TEST_REFERENCE_POSTGRES
try {
  $env:TEST_REFERENCE_POSTGRES = "yes"
  npm.cmd run test:load-reference
} finally {
  $env:TEST_REFERENCE_POSTGRES = $previousReferenceTest
}
```

Esse opt-in usa só marketplace_load_test:5436 e API 8052, valida os dois checkouts e falha parcial, com recuperação explícita. Sem esse opt-in, a suíte não registra/executa os testes PostgreSQL e seus três testes puros não comprovam integração.

Somente após validar o modo no teste dedicado e reconfirmar memória/identidade/contagens/invariantes/disco do small, habilitar conscientemente reducedBaseline.enabled para a decisão de retomada, preservando quotas:

```powershell
npm.cmd run build
# Iniciar apenas o container de escala existente; sem geração/purge.
docker start marketplace-scale-postgres
npm.cmd run scale:verify
# Terminal próprio, API compilada 8051. Não iniciar Next/jobs.
npm.cmd run load:api -- --confirm-scale --reference
# Preparação separada:
npm.cmd run load:sessions -- --confirm-scale --reference
npm.cmd run load:read -- product popular-one reference
# Só após sucesso íntegro:
npm.cmd run load:read -- dashboard high reference /dashboard/seller/summary
```

Parar a API de leitura própria antes dos checkouts; o executor gerencia sua própria API 8051. Escolher checkout-shared primeiro e idempotency depois de sucesso e recuperação:

```powershell
# Exemplos futuros: trocar CENARIO por checkout-shared ou idempotency e NAMESPACE pelo manifesto.
npm.cmd run load:fixture -- prepare CENARIO 2 --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- run reference NAMESPACE:CENARIO:reference --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- reconcile --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- recover API_AND_RUNNER_STOPPED --reference --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
```

Cada escrita bem-sucedida deve terminar recuperada e com históricos preservados antes da próxima. Falha não dispara limpeza nem uma nova preparação. Sessões e relatórios continuam ignorados pelo Git, sem cookies/tokens/bodies por request.

**Fechamento:** marcar 5.2 concluída só com os quatro resultados válidos e recuperação. Por hardware, apresentar fechamento parcial ao responsável. A 5.3 será análise curta dos resultados/limitações e dos experimentos a repetir depois de melhorias; otimizar ou descobrir gargalo não é requisito da 5.2.

## Histórico e scripts opcionais do plano anterior

Os trechos abaixo preservam decisões e comandos anteriores. Suas autorizações/matrizes extensas foram substituídas pelo escopo acima e não são requisitos atuais de fechamento.

## Autorização atual — 25/10/2026

Somente para smokes de leitura: exigir **1,25 GiB (1.342.177.280 bytes) disponíveis com API, banco e observador iniciados**, interrompendo abaixo de **1 GiB**. Para baixa, gradual e escritas, permanece o mínimo original de **2 GiB**. Esses são limites de RAM do host; a margem de espaço livre Windows da política de armazenamento não mudou. CPU >85% por 15 s, timeout HTTP 10 s, orçamento de disco, conexões/locks e duração máxima permanecem inalterados.

A autorização mais recente foi exclusivamente `catalog/all/low`: **2 VUs, 40 GETs, pausa de 1 s, timeout de 10 s e teto de 90 s**, RAM >=2 GiB antes/durante. Foi consumida em uma tentativa interrompida por memória; **não há nova rodada autorizada**. O ticket persistente em `.local/5.2-catalog-all-low-2026-10-25.consumed.json` impede repetição antes de qualquer HTTP. Outros baixos, gradual e escritas em escala exigem novo aceite; não remover o ticket para contornar a interrupção. Smokes anteriores aprovados são histórico, não autorização para novas execuções.

O coletor anterior chegou a **7,381 s**. Agora a configuração estática é lida uma vez, fora da janela; a API envia CPU/RSS/heap por IPC a cada segundo e um único processo `docker stats` transmite métricas continuamente. A coleta periódica combina esses dados com uma consulta PostgreSQL limitada e espaço livre Windows via API nativa Node. Não há subprocessos por request. O supervisor coleta serialmente a cada segundo, sem sobreposição, e verifica RAM a cada **250 ms**. Fontes com mais de 4 s são recusadas. Instalação do observador, coletas detalhadas antes/depois, timestamps e custo de cada amostra são registrados separadamente.

O tamanho exato do diretório PostgreSQL é medido antes/depois, fora da janela. Durante a rodada usa-se a base exata acrescida de deltas positivos do banco/WAL e temporários observados, com margens da 4.3. Não é medição contínua de todos os arquivos do Docker. CPU, sessões e consultas curtas podem escapar da amostragem; zero observações não significa ausência de consumo/queries. Cinco operações não sustentam percentis de cauda ou capacidade. Resultados efetivamente executados: `LOAD_BASELINE_REPORT.md`.

## Decisão e alcance

Ferramenta: **k6 1.3.0 local**, sem cloud, navegador ou plataforma de observabilidade. Oferece VUs, executores com iterações finitas, cookies/headers, checks, percentis e thresholds sem dependências npm. Versão fixada para reprodução, não por ser a mais recente. Artillery seria viável, mas acrescentaria dependências Node; Playwright permanece E2E funcional, não gerador de carga desta baseline.

Referências oficiais: [instalação](https://grafana.com/docs/k6/latest/set-up/install-k6/), [release fixada](https://github.com/grafana/k6/releases/tag/v1.3.0), [iterações compartilhadas](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/shared-iterations/), [thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/). `shared-iterations` limita o total, mas não divide trabalho igualmente entre VUs. Não é um teste de taxa de chegada fixa.

Na 5.1 foram preparados configuração e contratos, sem execução. A atualização parcial da 5.2 acrescenta leituras medidas, supervisão e testes das fixtures. O executor de escrita implementa destinos fixos de teste e escala, mas `fixtures.writesEnabled=false` mantém preparação/execução em escala administrativamente bloqueadas; confirmação do ambiente e aprovação por namespace/cenário/estágio também são obrigatórias. Não há captura pública, gateway externo ou sucesso financeiro fictício.

## Ambiente isolado

- API Express compilada em **processo próprio, porta 8051**, somente `marketplace_scale` em `127.0.0.1:5435`. Não alterar `.env` ou reiniciar a API de desenvolvimento com outra URL. Next, BFF, TLS, browser e gateway real ficam fora da medição.
- `load:api` recebe confirmação explícita, valida a mesma identidade SQL/container/volume da 4.3, exige baseline `completed/small` e contagens intactas, confere orçamento e inicia `dist/server.js`, `NODE_ENV=production`, pool Prisma de **5** conexões. Segredo JWT aleatório local por processo; nenhuma credencial de produção ou leitura automática de `.env`.
- Destino do script fixo `http://127.0.0.1:8051`, sem redirecionamentos. Runner nativo no Windows evita diferenças de rede/NAT do Docker. A imagem `grafana/k6:1.3.0` é alternativa de distribuição/inspeção; executar carga Docker exigiria uma decisão explícita sobre `host.docker.internal`, hoje recusado. Não usar host/URL remoto.
- O entrypoint exclusivo de carga importa a aplicação compilada e escuta somente `127.0.0.1:8051`. Não houve alteração do binding do código de produção.
- Banco/volume/controle da 4.3 permanecem: `marketplace-scale-postgres`, `marketplace_scale_data`, PGDATA `/var/lib/postgresql/data/pgdata`. Alvo preventivo **5 GiB**, teto **10 GiB**, espaço livre Windows e margens não são substituídos por espaço livre da VM. Não executar load/purge nem medium/large.

Inventário histórico da 5.1 (23/10/2026, sem banco): Node **24.21.0**, npm **11.19.0**, Windows x64, AMD Ryzen 5 5600, **12 processadores lógicos**, 17.083.686.912 bytes de RAM total. A amostra de RAM livre foi 1.903.755.264 bytes, abaixo do mínimo de 2 GiB: **adiar execução se persistir**. PostgreSQL **16.15** e Engine Docker **29.7.2** foram observados na 4.3, não revalidados nesta etapa. Naquela data k6 ainda não estava instalado. A 5.2 validou versão/checksum e registra versões reais, commit/diff, limites CPU/RAM da VM e do container e recursos antes de cada rodada; consultar o relatório atual, sem reutilizar a amostra histórica de RAM como estado presente.

API, PostgreSQL e gerador de carga competirão pela mesma CPU, memória e disco. Os números não poderão ser extrapolados para produção ou tratados como capacidade isolada da API.

## Instalação e comandos

Executar na pasta `nodejs-backend`. Dependências Node pelo `npm.cmd ci` e lockfile existente; isso não semeia bancos. Instalação opcional do binário Windows amd64 **v1.3.0**, somente quando preparar a 5.2 (não executada nesta etapa):

```powershell
New-Item -ItemType Directory -Force load/.local
Invoke-WebRequest 'https://github.com/grafana/k6/releases/download/v1.3.0/k6-v1.3.0-windows-amd64.zip' -OutFile load/.local/k6.zip
$archiveHash = (Get-FileHash load/.local/k6.zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($archiveHash -ne '06a15d69869efb9261e6c132af64078731ad7d048095eaca05198daacb17686d') {
  throw 'Checksum k6 divergente; não executar'
}
Expand-Archive load/.local/k6.zip -DestinationPath load/.local/tools
$env:PATH = "$(Resolve-Path load/.local/tools/k6-v1.3.0-windows-amd64);$env:PATH"
k6 version
```

Checksum publicado na release oficial. Não usar `latest` ou atualizar silenciosamente; manter a ferramenta fora do Git. Não instalar browser/Chromium para estes testes de protocolo.

**Agora — sem banco ou HTTP:**

```powershell
npm.cmd run test:load-plan
npm.cmd run load:plan
```

`load:plan` mostra configuração/recursos locais; não conecta banco nem inicia carga. `test:load-baseline` valida memória, autorização exata, consumo único e tratamento de sumário interrompido ausente como desconhecido, nunca como zero requests.

**Preparação explícita para os smokes de leitura da 5.2:**

```powershell
npm.cmd run build
# Terminal exclusivo: valida destino/baseline/armazenamento e inicia API compilada
npm.cmd run load:api -- --confirm-scale --read-smoke

# Outro terminal, após GET / responder: descoberta SQL somente leitura + dois logins
npm.cmd run load:sessions -- --confirm-scale --read-smoke
```

`load:sessions` não cria carrinhos nem modifica estoque. Descobre cinco produtos mais comprados por agregação de OrderItem, ordenação `count DESC, id ASC`; descobre sellers de maior/menor volume por contagem de SellerOrder, sem IDs copiados. Valida a identidade retornada por `/users/me` contra a descoberta SQL. Logins são feitos **antes da medição**; o contrato atual só consulta credenciais, não grava lastLogin.

Cookies são obtidos de `Set-Cookie`, nunca do body; k6 envia somente `Cookie: token=...` explicitamente por seller. Em produção o cookie é Secure; este harness de protocolo encaminha o header explicitamente por HTTP loopback local, não é uma validação de segurança de browser/TLS. `.local/read-manifest.json` contém cookies e não deve ser versionado/compartilhado. Expira conservadoramente em 45 minutos (JWT 1 h), precisa ser recriado após reiniciar a API. O modo POSIX 0600 não substitui ACLs no Windows: usar perfil de usuário privado. Não imprimir tokens, fazer login por iteração ou salvar credenciais reais.

**Referência dos comandos de leitura — não repetir autorização consumida:**

```powershell
# Escolher UMA chamada, conferir resultado/recursos e decidir manualmente a próxima.
npm.cmd run load:read -- catalog all smoke
# Variantes: all | search | filtered1 | filtered2 | unavailable
# Exemplo alternativo: npm.cmd run load:read -- product popular smoke
# Exemplo alternativo: npm.cmd run load:read -- dashboard high smoke /dashboard/seller/summary
# Para menor volume, escolher low no lugar de high; um endpoint por rodada.
# A autorização catalog/all/low foi consumida e interrompida; nova execução exige novo aceite.
```

O comando passa pelo novo runner supervisionado: valida memória antes de conectar, recusa rodada concorrente, verifica k6/manifesto/identidade do dataset e prepara um oráculo SQL read-only. Faz um GET de validação/aquecimento por alvo (até cinco no produto), fora da janela medida; aborta se houver divergência. Cada execução futura recebe um identificador e resultados agregados limitados em `load/results/`, sem bodies/cookies/export HTTP linha a linha. Não executar o arquivo k6 diretamente: o modo não supervisionado foi desabilitado. Escritas continuam recusadas antes de HTTP.

**Atualização parcial da 5.2 (24/10/2026):** as rodadas agora isolam um endpoint e seller por vez. Assim o dashboard mede **um GET por operação**, não os oito GETs misturados do esboço 5.1: até 5/40/100 requests **por endpoint/seller/estágio**. A configuração original conserva o teto teórico da jornada completa; o orçamento efetivo reduzido é registrado no relatório do runner. Somente após revisar a rodada anterior escolher explicitamente o próximo endpoint ou estágio. Relatório de bloqueio atual: `LOAD_BASELINE_REPORT.md`.

O supervisor agrega máximos/mínimos amostrados, até 64 timestamps e no máximo 20 fingerprints de consultas ativas acima de 1 s, sem texto SQL. Cada consulta periódica tem statement timeout de 2 s e transação de até 3 s. Falha indispensável interrompe o filho k6. CPU API/PostgreSQL é percentual de núcleo; CPU host é média das CPUs lógicas. Recursos da VM são configuração, não consumo VM-wide contínuo. As fontes têm resoluções diferentes: IPC 1 s, stream Docker e SQL periódico; não atribuir seu consumo individualmente a cada request.

Hashes SHA-256 das 22 tabelas, em páginas keyset de até 500, são comparados antes/depois de cada leitura medida, fora da janela k6. Os smokes aprovados validaram oráculos, hashing e coleta no PostgreSQL real. O relatório guarda versão/commit/diff local, identidade do PID da API, limites, contagens/metrics k6, preparo/aquecimento/verificação e custo do observador. `windowWithMonitorMs` inclui a finalização do supervisor; duração/rates do k6 delimitam sua própria janela.

`npm.cmd run test:load-baseline` testa os guardas/interrupção e `k6 inspect` sem HTTP, usando arquivos fictícios em diretório temporário próprio. O teste de runtime é explicitamente skipped se k6 não estiver instalado. Neste host o sandbox restringiu um canal TLS de diagnóstico herdado; com permissão fora do sandbox o inspect passou. Não alterar antivírus ou configurações globais para contornar esse erro.

Status/diagnóstico: `npm.cmd run load:plan` lê só configuração/recursos do host; `npm.cmd run scale:status` e `npm.cmd run scale:verify` são somente leitura. `.local/read-run.lock` impede concorrência e identifica encerramento abrupto; confirmar PID/ausência de runner antes de remover explicitamente um lock órfão. Não apagar locks automaticamente nem reutilizar manifesto expirado. O advisory lock da 4.3 é mantido durante a rodada para impedir purge/geração concorrentes. A recuperação de fixtures descrita abaixo só aceita o banco dedicado de teste, nunca o small.

Encerramento: Ctrl+C no k6 e no terminal da API; conferir que o processo filho Node/porta 8051 foi encerrado. O runner encaminha SIGINT e não gerencia serviços de desenvolvimento; não usar `taskkill` global. Não parar/remover containers ou volumes de outros ambientes. O PostgreSQL de escala pode ficar ligado para inspeção. Interrupção de escrita exigirá reconciliação somente leitura antes de qualquer recuperação.

## Matriz de cenários e contratos

As variantes rodam separadamente, não misturadas em um único gráfico. Preparação e verificações finais ficam fora do tempo medido, mas seus custos são relatados à parte.

| Cenário                | Entrada/preparação                                                                                       | Operação medida e resultado esperado                                                                                                                                                                                       | Efeito/limite                                                                                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catálogo               | Dataset small intacto; seller/category descobertos                                                       | `GET /products` alterna listagem e combinação `search=Scale&sellerId=...&category=...&inStock=true&page=1/2&limit=5`, além de indisponíveis; 200, `{data, pagination}`. Filtros no banco, não filtrar a página em memória. | Sem escrita; 1 GET/operação. Totais/páginas e predicados devem ser comparados ao oráculo SQL antes/depois na 5.2.                                                                                                                 |
| Produto                | Cinco IDs líderes por linhas históricas; janela fixa                                                     | `GET /products/:id`, round-robin sobre cinco produtos populares, 200 com centavos/currency/estoque.                                                                                                                        | Hot spot de leitura; 1 GET/operação, não exige dataset maior.                                                                                                                                                                     |
| Carrinho               | Customers exclusivos de experimento, produto exclusivo por customer com onHand=4, reserved=0, cart vazio | `POST /cart/items {productId, quantity:1}` →201; `PUT /cart/items/:productId {quantity:2}` →200, conferir qty/total/estoque.                                                                                               | Até 2 requests/operação, cada customer usado uma vez; 1 Cart/CartItem por participante. Não usar `GET /cart` de customers-base: ele pode criar carrinho ACTIVE.                                                                   |
| Checkout compartilhado | Customers/carts/endereço próprios, todos com 1 unidade do MESMO produto experimental; estoque total 2    | `POST /checkout {addressId}`, chave única por compra, 201; após duas reservas, 409 **Cart stock is insufficient**.                                                                                                         | Máximo 2 Orders; losers sem Order/reserva; estoque nunca negativo. Preparar todos os carrinhos antes da disputa.                                                                                                                  |
| Checkout distribuído   | Um produto experimental por participante, estoque 1 cada                                                 | Mesmo POST com customer/endereço/chave distintos; todos 201.                                                                                                                                                               | Até 20 Orders/rodada. Comparar com estoque compartilhado, sem alterar produto-base.                                                                                                                                               |
| Idempotência           | Um customer/cart/address experimental e uma chave fixa por grupo/rodada                                  | POST concorrente MESMA chave/body: uma criação 201, replays 200 com `Idempotency-Replayed: true`, ou 409 **Idempotency key is processing**.                                                                                | Exatamente 1 Order e uma chave concluída por grupo. Comparar TODOS os IDs, não só status. 409 divergente/estoque/vazio não é replay válido.                                                                                       |
| Pagamento              | Order experimental PENDING_PAYMENT com total/ownership preparados, sem attempt ativo; sessão do customer | `POST /orders/:id/payment-attempts {method:"PIX"}` →201, valor integral/moeda da Order, CREATED e referência DEV_SIMULATOR; duplicatas 409 **Order already has an active or captured payment attempt**.                    | Uma tentativa ativa por Order. Variantes: participantes distintos ou concorrência na mesma Order. Nenhum amount/currency/status no payload; sem captura pública ou promessa de Order CONFIRMED.                                   |
| Dashboard              | Sessões separadas dos sellers maior/menor volume e período fixo jan–nov/2026                             | Oito GETs `/dashboard/seller/{summary, orders, orders/by-status, sales/timeseries, sales/by-category, products/top, customers/new, ratings}`, 200; orders com page/limit/status, série diária padrão.                      | Sem escrita; **8 GETs/operação**. Comparar perfis em rodadas separadas na 5.2; runner-base alterna identidades. Receita usa DELIVERED/completedAt; contagem/lista usa createdAt; valores em centavos, reputação só seller direto. |

O runner supervisionado compara os campos relevantes/ordem de arrays ao oráculo SQL antes da medição e a cada GET, além de status; foi validado nos smokes PostgreSQL reais; o baixo interrompido não produziu um sumário válido. Campo inexistente ou enum incorreto é falha, não sucesso vazio. O catálogo tem também `/products/search?q=...` e rotas por seller/category; usa-se a listagem geral para manter uma comparação controlada com todos os filtros. Na matriz acima o fan-out/alternância do dashboard descreve o esboço 5.1; a execução 5.2 separa todos os endpoints/sellers, conforme atualização operacional.

## Preservação e repetibilidade das escritas (regras do grafo experimental)

Não usar Orders históricas, users-base ou estoque reservado como fixtures descartáveis. Usar um **namespace estável de experimento** com manifesto/registro próprio em `scale_ops` (fora de tabelas de negócio, sem migration Prisma): IDs gerados/registrados, usuários `load.<round>.*@local.invalid`, seller próprio, produtos/referências `LOAD-*`, endereços e carts próprios. Descoberta da base só serve para leituras; não converter um usuário-base em participante de escrita.

Por rodada/cenário: **até 20 customers, 1 seller e 21 produtos**, um endereço por customer, até 20 carts/itens, 20 Orders/SellerOrders/OrderItems/reservas/movimentos/chaves e 20 attempts. Idempotência compartilhada usa 1 customer/Order; checkout compartilhado usa um produto. Stock initialization exige movimento correspondente. Quantidades/rodadas são finitas; jamais acrescentar um novo conjunto a cada retry sem resolver o anterior.

Preparação deve registrar/validar: identidade exclusiva, baseline/counters/hash dos registros-base, namespace sem colisão, IDs próprios e FKs sem cruzamento com base ou outro experimento; mesmos limites de armazenamento da 4.3. Não usar purge do gerador. A checagem estrita do launcher/sessions pressupõe base intacta: preparar as sessões de leitura antes de qualquer escrita, e executar leituras-base antes das rodadas de escrita.

**Recuperação implementada e testada no banco dedicado; ainda não liberada para escala:** parar API/runner, reconciliar somente por SELECT todos os IDs/efeitos inclusive resposta perdida, adquirir exclusão mútua e executar limpeza transacional apenas do grafo experimental enumerado, na ordem das FKs. Remover conjuntamente reservas, movimentos e inventários/produtos experimentais, históricos, attempts, chaves, endereço snapshot, itens/Orders, carts, endereços, perfis/users próprios. Isso é desmontagem isolada de fixture, **não liberação comercial de reserva** nem cancelamento de pedido real. Se houver relação cruzada, pagamento externo, dados não registrados ou estado ambíguo, abortar e exigir revisão. Não executar DELETE amplo, TRUNCATE/CASCADE global ou editar saldos-base para "corrigir" resultado.

Após recuperação: provar ausência do namespace, contagens/hash-base inalterados e invariantes 4.3 preservadas; só então autorizar rodada seguinte com manifesto limpo. Não implementar retry automático ou cleanup em `teardown` que esconda falhas. Se não for possível provar a desmontagem segura, **não executar cenários de escrita** até decisão do responsável.

## Fixtures e executor HTTP — validação realizada somente no teste dedicado

`docker-compose.load-test.yml` define `marketplace-load-test-postgres`, usuário/banco `marketplace_load_test`, loopback **5436**, volume `marketplace_load_fixture_test_data`. A proteção exige URL exata, usuário/senha fictícia de teste, porta, label do container, volume e marcador SQL; localhost sozinho não autoriza. A baseline existente é aplicada por `migrate deploy`, sem alterar schema/migrations. Nunca usar desenvolvimento, E2E ou escala como banco descartável.

```powershell
# Requer >=2 GiB disponíveis e espaço Windows; inicia só o container de testes.
npm.cmd run load:fixture-test:prepare
npm.cmd run test:load-fixtures
npm.cmd run test:load-writes
npm.cmd run test:load-write-executor
npm.cmd run test:load-write-http
npm.cmd run test:load-resources

# Operação manual do banco de TESTE; não é preparação do dataset small.
npm.cmd run load:fixture -- status
npm.cmd run load:fixture -- prepare cart 2 marketplace_load_test@127.0.0.1:5436
npm.cmd run load:fixture -- reconcile
# Somente após parar API/runner e conferir o grafo:
npm.cmd run load:fixture -- recover marketplace_load_test@127.0.0.1:5436 API_AND_RUNNER_STOPPED
docker stop marketplace-load-test-postgres
```

O manifesto persistente `scale_ops.load_experiments` registra namespace `load-<uuid>`, raízes, chaves estáveis e assinatura/contagem anterior por tabela. Estados: EMPTY → PREPARING → READY → RUNNING; erro deixa UNKNOWN e recuperação explícita deixa RECOVERED. PREPARING/RUNNING órfãos continuam bloqueando outra preparação após reinício. O advisory lock comum recusa preparação/rodada/recuperação simultâneas. Em escala usa a mesma chave 49314301 da geração/purge/leitura; em teste usa 5521052. O sucesso registra `effects.execution`, bloqueando nova execução mesmo que o estado seja READY: primeiro recuperar explicitamente. A tabela operacional só é inicializada por preparação expressamente confirmada; status/reconcile não a criam. Uma recuperação de estado órfão exige exclusão adquirida, confirmação de processos parados e ausência de clientes de API no banco.

A preparação admite até 20 customers, um seller e no máximo 21 produtos; o planejador atual usa no máximo 20. Grafo limitado a 512 registros, consultas limitadas e manifesto/efeitos a 128 KiB. Produtos, usuários, inventários, movimentos, endereços, carrinhos e pedidos de pagamento pertencem apenas ao namespace. Não há ligação com usuários ou estoque históricos. Uma resposta perdida é reconciliada consultando FKs das raízes, sem inventar outro ID/chave. Pagamento CAPTURED/externo, refunds/deliveries/reviews inesperados ou FK cruzada impedem desmontagem.

A recuperação verifica a assinatura histórica antes de qualquer delete, remove somente IDs enumerados na ordem das FKs e confirma a assinatura novamente na mesma transação Serializable. Reservas, movimentos e inventários experimentais são removidos juntos; isso não simula liberação comercial. Falha na limpeza reverte todos os deletes e mantém o manifesto. Não há cleanup em falha/teardown, TRUNCATE, CASCADE ou purge da 4.3. A suíte tem um usuário sentinela próprio que permanece no banco de teste para provar a preservação histórica.

`write-executor.js` inicia e encerra sua própria API compilada (8052 teste / 8051 escala), prepara logins e `/users/me` fora da janela, mantém cookies somente em memória e encaminha JSON aos cinco contratos reais. O transporte só admite as duas origens fixas, métodos/caminhos do manifesto e requests limitados; preserva a chave de idempotência. Timeout10 s, pausa de 1 s, barreira por lote, sem retry. Supervisão reutilizada verifica RAM 2 GiB, CPU sustentada, SQL/locks, PGDATA/WAL e disco Windows. Medições inválidas abortam requests e deixam UNKNOWN, sem cleanup automático. A observação ao vivo termina antes da verificação persistida: comandos síncronos de identidade Docker não pertencem à janela HTTP. Não foi criado endpoint novo.

**Integração implementada, execução de escala ainda proibida:** URL, usuário, porta, marcador SQL, estado completed/small, label, volume e limites são verificados pelo controlador compartilhado. Preparação registra invariantes, contagens e SHA-256 anteriores; valida o grafo preparado; execução confere pós-condições e assinatura histórica; recuperação confere novamente os hashes e invariantes dentro da transação. A fixture de pagamento ordena reserva após reposição com timestamp posterior, evitando desempate lexical entre movimentos.

Testes dedicados: 12 de falha/recuperação e seis de HTTP real, incluindo dois participantes concorrentes em checkout compartilhado/idempotência, pagamento integral e perda da resposta depois do checkout real. São testes funcionais do executor, não resultados de baseline em escala. Relatórios limitados em `load/results/write-*.json`, ignorados; sem cookies, tokens ou bodies por request.

Apenas após aceite futuro: habilitar conscientemente `fixtures.writesEnabled`, confirmar o destino e fornecer aprovação específica. Não executar os comandos seguintes neste handoff:

```powershell
# EXEMPLOS FUTUROS — BLOQUEADOS agora por writesEnabled=false.
# Antes: build, small íntegro, RAM >=2 GiB, porta 8051 livre e aceite humano.
npm.cmd run load:fixture -- prepare cart 2 --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
# Substituir NAMESPACE pelo ID retornado; aprovação vale só para esse cenário/estágio.
npm.cmd run load:fixture -- run smoke NAMESPACE:cart:smoke --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
npm.cmd run load:fixture -- reconcile --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
# API/runner próprios devem estar parados; não é purge da 4.3 nem liberação de reservas.
npm.cmd run load:fixture -- recover API_AND_RUNNER_STOPPED --environment scale --confirm-scale-fixtures marketplace_scale@127.0.0.1:5435:fixtures
```

O executor encerra somente sua API. Recuperação é uma operação separada e explícita. Não iniciar `load:api` de leitura sobre fixtures: sua preflight exige contagens da base intactas. O executor de escrita faz a conferência do grafo experimental e inicia sua própria API corretamente.

## Progressão, métricas e interrupção

| Etapa manual | VUs leitura | Operações leitura / duração máxima | VUs escrita | Operações escrita / duração máxima |
| ------------ | ----------: | ---------------------------------- | ----------: | ---------------------------------- |
| Smoke        |           1 | 5 / 30 s                           |           1 | 2 / 30 s                           |
| Baixa        |           2 | 40 / 90 s                          |           2 | 10 / 90 s                          |
| Gradual      |           5 | 100 / 180 s                        |           4 | 20 / 180 s                         |

Os números são tetos, não duração fixa nem taxa de chegada. Pausa de **1 s/operação**, timeout **10 s/request**, redirects desativados e **zero retry automático**. Requests máximos = operações × requests/operação: leitura simples 5/40/100; dashboard 40/320/800; carrinho 4/20/40. Preparação/logins/oráculos contam separadamente no relatório. Operações adicionais de diagnóstico fora da medição são limitadas e registradas.

Smoke serial não demonstra concorrência. Na 5.2 usar baixa/gradual para disputas, barreira de início dos participantes e dados iguais/controlados; não confundir VUs ativos com prova de simultaneidade no banco. Para idempotência PROCESSING, após resultado incerto permitir no máximo **um replay diagnóstico explícito** com mesma chave/endereço fora da janela medida; persistindo incerteza, parar, sem nova chave/Order.

Medir requests/s e operações/s separadamente, duração da janela, VUs, p50/mediana, p95, p99, `http_req_failed`, timeouts e transporte, `unexpected_results`, checks e `business_results` por resultado. Em escritas adicionar contadores de criação, conflito esperado, replay e invariantes persistidas. Não esconder todo 409 em `expectedStatuses`: o corpo exato e a pós-condição de negócio são necessários. 400/401/403/404/5xx, conflito não previsto, JSON inválido e timeout são inesperados. Não gravar JWT ou IDs por request em logs de alto volume.

Hipóteses locais iniciais: p95 <1.000 ms, p99 <2.000 ms, inesperados <1%; não são SLAs. Read runner interrompe no primeiro resultado inesperado, além dos thresholds; amostras pequenas não sustentam inferência de percentis de cauda. Os conflitos previstos devem ter taxa/latência próprias, nunca inflar throughput de sucesso.

Na supervisão periódica de **1 s** (RAM a 250 ms), interromper se CPU host >85% por 15 s, memória abaixo do piso aplicável (somente smoke de leitura: 1 GiB; demais: 2 GiB), conexões >20, espera de lock >10 s, orçamento 4.3/margem Windows comprometidos ou falha técnica/invariante inesperada. O início exige 1,25 GiB no smoke de leitura ou 2 GiB nos demais. Tetos de tempo/operações prevalecem. Coleta validada em smokes reais não demonstra reação a todo pico de curta duração. Não desabilitar durabilidade, mexer em configuração global ou adicionar observabilidade completa.

## Ordem proposta para 5.2 e pendências concretas

1. Revisar espaço/memória e registrar versões/recursos reais, confirmar small intacto, instalar/verificar k6 fixado e validar o script no runtime k6.
2. Build isolada, API exclusiva, disponibilidade HTTP e sessões fora da medição. Preparar observação/abort de recursos e oráculos de leitura; delimitar aquecimento separado (até uma operação por cenário, registrado).
3. Smoke de catálogo/produto/dashboard **um por vez**; baixa e gradual somente após autorização posterior explícita e disponibilidade >=2 GiB. Separar sellers de maior/menor volume e variantes de filtros/série para comparação.
4. Manifesto, preparação e recuperação foram implementados/testados somente no banco dedicado. A integração de destino/transporte/supervisão foi implementada e testada em marketplace_load_test. Manter preparação/execução real em escala bloqueadas e exigir novo aceite para cada rodada. Não acessar estoque/pedidos-base para obter resultado positivo.
5. Futuramente, após novo aceite: smoke/baixa/gradual de cart, checkout compartilhado/distribuído, idempotência e pagamento. Conferir invariantes e recuperar explicitamente entre cenários; parar em resultado desconhecido. Não executar captura de pagamento.
6. Relatar tamanho do dataset, concorrência, erros técnicos versus resultados de negócio, limites/picos de recursos e condições de máquina compartilhada; guardar apenas agregados em `load/results/` ignorado. Nenhuma conclusão de capacidade ou baseline foi produzida na 5.1.
