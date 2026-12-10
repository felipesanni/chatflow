# ChatFlow

Base nova do ChatFlow para uso interno, pronta para implantacao via EasyPanel com quatro servicos:

- `web`: Next.js
- `api`: Fastify + Prisma
- `postgres`: banco principal
- `redis`: filas de eventos e mensagens agendadas

## Arquitetura

- O frontend nao acessa banco diretamente.
- O Next.js usa um proxy interno em `/api-proxy/*` para falar com a API.
- O realtime do painel usa `Socket.IO` apontando para a URL publica da API.
- A API concentra autenticacao, regras de negocio, webhooks e envio para a Evolution.
- Chaves da Evolution sao armazenadas cifradas no banco.
- O PostgreSQL guarda tickets, mensagens, usuarios, filas e auditoria.
- A Evolution API continua na VPS como integracao com WhatsApp.

## Deploy pelo GitHub com EasyPanel

O GitHub armazena o codigo; o EasyPanel executa a aplicacao e os servicos. O ChatFlow precisa de frontend, API, PostgreSQL e Redis, entao o GitHub Pages nao atende ao deploy completo.

No EasyPanel, crie um servico Compose apontando para `felipesanni/chatflow`, branch `main`, caminho de build `/` e arquivo `docker-compose.yaml`. O Compose cria os quatro servicos abaixo. Para implantar, execute manualmente o workflow `Deploy ChatFlow to EasyPanel` na aba Actions do GitHub.

Para uma configuracao inicial, o EasyPanel importa o arquivo [`.env.example`](.env.example) para o ambiente Compose. Substitua todos os valores `change-*` antes de implantar. Gere segredos hexadecimais com `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` e execute o comando separadamente para cada senha/segredo.

- `POSTGRES_PASSWORD`: senha do banco. Use o mesmo valor na senha da URL em `DATABASE_URL`; o valor hexadecimal gerado acima nao precisa de codificacao adicional.
- `DATABASE_URL`: use o host interno `postgres`, a porta `5432` e o banco `chatflow`.
- `SESSION_SECRET`: gere um segredo aleatorio forte e mantenha o mesmo valor entre deploys; ele protege sessoes e dados cifrados.
- `WEB_APP_URL`: dominio publico do frontend.
- `API_PUBLIC_URL`: dominio publico da API, sem `/api`; usado pela descoberta e pelos enderecos OAuth do MCP.
- `NEXT_PUBLIC_SOCKET_URL`: dominio publico da API, sem `/api`. Este valor e incorporado no build do frontend, entao altere-o antes do deploy e reconstrua o servico `web`.
- `ADMIN_BOOTSTRAP_EMAIL` e `ADMIN_BOOTSTRAP_PASSWORD`: credenciais iniciais do primeiro administrador.

As variaveis `CRM_API_BASE_URL` e `CRM_API_TOKEN` sao opcionais, mas precisam ser configuradas juntas. Mantenha os segredos no ambiente do EasyPanel; nao os grave no repositorio.

No EasyPanel, configure os dominios para `web:3000` e `api:3333`; PostgreSQL e Redis devem permanecer internos, sem dominios publicos. O Compose nao publica portas no host, evitando conflitos com outros servicos do servidor.

Para iniciar um deploy pelo GitHub, copie a URL secreta de `Deployments > Deployment Trigger URL` do servico Compose e salve-a no repositorio em `Settings > Secrets and variables > Actions` com o nome `EASYPANEL_DEPLOY_TRIGGER_URL`. Em seguida, execute `Actions > Deploy ChatFlow to EasyPanel`, usando a branch `main`. O workflow valida e constroi as imagens do frontend e da API antes de acionar o EasyPanel; acompanhe a conclusao nos logs de deploy do painel.

### Servicos

- `postgres`
- `redis`
- `api`
- `web`

### Variaveis importantes da API

- `DATABASE_URL`
- `REDIS_URL` (obrigatoria para filas e mensagens agendadas; no Compose usa `redis://redis:6379`)
- `SESSION_SECRET`
- `WEB_APP_URL`
- `API_PUBLIC_URL` (dominio publico da API para a conexao MCP via OAuth)
- `API_PORT`
- `ADMIN_BOOTSTRAP_EMAIL`
- `ADMIN_BOOTSTRAP_PASSWORD`
- `ADMIN_BOOTSTRAP_NAME`
- `CRM_API_BASE_URL` (URL do CRM, configurada somente no servico da API)
- `CRM_API_TOKEN` (token Bearer do CRM, somente no servico da API)
- `CRM_SYNC_INTERVAL_SECONDS` (intervalo da sincronizacao, padrao: 300)

### Variaveis importantes do web

- `API_PROXY_TARGET`
- `NEXT_PUBLIC_SOCKET_URL` (argumento de build; o Compose envia esse valor ao Dockerfile)

## Primeira subida

1. Configure as variaveis do Compose com valores reais, usando `.env.example` como referencia. O Compose recusa iniciar se faltarem as credenciais de producao ou os dominios.
2. Em producao, use a URL publica do frontend em `WEB_APP_URL`.
3. Em producao, use a URL publica da API em `NEXT_PUBLIC_SOCKET_URL`.
4. Suba `postgres`, `redis`, `api` e `web`. O Compose configura `REDIS_URL` da API para o servico Redis interno.
5. Execute as migrations do Prisma no container da API: `./node_modules/.bin/prisma migrate deploy --schema packages/db/prisma/schema.prisma`.
6. Se o banco estiver vazio, a API cria o primeiro admin automaticamente usando `ADMIN_BOOTSTRAP_*`.
7. Abra o web e confirme o login.
8. Cadastre a instancia Evolution no painel.
9. Se voce definir `webhookSecret` na instancia, envie esse valor no header `x-webhook-secret` ou na query `?secret=`.
10. Configure o webhook da Evolution apontando para `/api/webhooks/evolution`.

## Endpoints ja funcionais

- `GET /api/health`
- `POST /api/auth/bootstrap`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/agents`
- `POST /api/agents`
- `GET /api/queues`
- `POST /api/queues`
- `POST /api/queues/:queueId/agents`
- `GET /api/tickets`
- `GET /api/tickets/:ticketId`
- `POST /api/tickets/:ticketId/accept`
- `POST /api/tickets/:ticketId/close`
- `GET /api/tickets/:ticketId/messages`
- `POST /api/tickets/:ticketId/messages`
- `POST /api/webhooks/evolution`
- `GET /api/whatsapp/instances`
- `POST /api/whatsapp/instances`

## O que o painel ja cobre

- bootstrap do primeiro admin
- login e logout
- listagem de tickets
- leitura de mensagens
- envio de texto via Evolution
- assumir e encerrar ticket
- cadastro de instancias Evolution com chave cifrada em repouso
- cadastro de agentes
- cadastro de filas
- vinculacao de agentes em filas
- atualizacao realtime via `Socket.IO`

## Integracao com o CRM

- O CRM continua sendo a fonte principal de empresas e contatos; o ChatFlow guarda uma copia operacional ligada por IDs externos.
- Empresas sao entidades separadas. Contatos podem estar ligados a varias empresas, com uma relacao principal.
- No modulo de Empresas, operadores com permissao de gerenciamento podem pesquisar contatos por nome, telefone ou e-mail, associar varios de uma vez e marcar a empresa principal no vinculo.
- Tickets exibem o contato seguido do nome fantasia da empresa principal vinculada, usando a razao social ou o nome antigo como alternativa quando nao houver nome fantasia.
- Ao iniciar, a API padroniza telefones brasileiros com o codigo `55` e consolida contatos duplicados com o mesmo numero, transferindo tickets e vinculos de empresas para a ficha mantida. Se o mesmo numero estiver ligado a IDs diferentes do CRM, as fichas ficam separadas e a API registra um aviso para revisao.
- A API do ChatFlow consulta as rotas `/api/v1/companies` e `/api/v1/contacts` do CRM a cada cinco minutos por padrao, usando paginacao e `updatedAt`. `CRM_API_BASE_URL` deve apontar para a raiz publica do CRM, sem acrescentar `/api/v1`.
- Alteracoes locais em registros ja vinculados voltam ao CRM com `If-Match`; conflitos priorizam a versao mais recente do CRM.
- Contatos criados ao receber mensagens permanecem leads locais durante o atendimento e a triagem. Eles nao sao exportados automaticamente; apos a qualificacao, um operador pode chamar `POST /api/crm-sync/contacts/:customerId/push`, que procura uma correspondencia por telefone e cria no CRM quando nao encontra uma unica correspondencia.
- Empresas criadas localmente tambem ficam no ChatFlow ate um operador chamar `POST /api/crm-sync/companies/:companyId/push`. Empresas e contatos vinculados ao CRM passam a sincronizar alteracoes elegiveis nos ciclos seguintes.
- Empresas podem ser consultadas, criadas, atualizadas e excluidas por `GET/POST /api/companies`, `GET/PUT/DELETE /api/companies/:companyId`. A tela de contato pesquisa empresas paginadas por `GET /api/companies/contact-options`; a tela de empresa pesquisa e associa contatos por `GET /api/companies/:companyId/contact-candidates` e `PUT /api/companies/:companyId/contacts`. Vinculos de empresas de um contato continuam disponiveis por `GET/PUT /api/customers/:customerId/companies`.
- Administradores podem consultar `GET /api/crm-sync/status` e iniciar uma rodada com `POST /api/crm-sync/run`.
- O token do CRM nunca vai para o navegador. Sem as variaveis `CRM_API_BASE_URL` e `CRM_API_TOKEN`, a sincronizacao fica desativada e o ChatFlow continua operando.

## Estrutura atual

- [apps/api/README.md](/C:/Users/Felipe.Sannino/Desktop/ChatFlow/apps/api/README.md)
- [docs/postgres-evolution-architecture.md](/C:/Users/Felipe.Sannino/Desktop/ChatFlow/docs/postgres-evolution-architecture.md)
- [docs/postgres-initial-schema.sql](/C:/Users/Felipe.Sannino/Desktop/ChatFlow/docs/postgres-initial-schema.sql)
- [packages/db/prisma/schema.prisma](/C:/Users/Felipe.Sannino/Desktop/ChatFlow/packages/db/prisma/schema.prisma)

## Comandos

```bash
npm run dev
npm run api:dev
npm run db:generate
npm run db:migrate
```

## Proximo passo operacional

- Para desenvolvimento local fora do Compose, copie `deploy/development.env.example` para `.env`.
- Mantenha a versao do projeto em `0.2.0` durante este deploy.
- Configure a URL do webhook da Evolution para a API publicada.

## Observacoes

- O Compose foi validado com `docker compose --env-file .env.example config --quiet`.
- O workflow de deploy constroi as imagens, mas a execucao real depende de configurar `EASYPANEL_DEPLOY_TRIGGER_URL` nos segredos do repositorio.
