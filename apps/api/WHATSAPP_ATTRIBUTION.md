# Atribuição de conversas iniciadas pelo Site SERMST

## Fluxo e segurança

O navegador registra o clique no Site e envia o evento para `https://click.sermst.com.br/api/whatsapp/click`. Essa entrada usa um hostname dedicado por Cloudflare Tunnel e encaminha somente para o container do Site na porta interna 80 do serviço Easypanel `site-sermst_site`. O Site valida o evento e assina a chamada server-to-server com Ed25519 antes de enviá-la para `POST /api/whatsapp/attribution/click` no ChatFlow.

A API valida timestamp e assinatura consultando `SITE_ATTRIBUTION_JWKS_URL`, limita o corpo a 8 KiB e deduplica pelo `click_id`. A atribuição só é retornada pelo `GET /tickets/:ticketId` depois da autorização existente do ticket, e a interface exibe origem e primeiro/último toque.

A rede privada foi validada a partir do container Site: `chatflow_api` resolve e aceita TCP na porta 3333. Configure no Site `CHATFLOW_ATTRIBUTION_ENDPOINT=http://chatflow_api:3333/api/whatsapp/attribution/click`; não publique a porta 3333. O receptor atual da `main` aceita POST HMAC v1; o envio Ed25519 requer publicar o verificador deste PR. Um GET retorna 404 porque o receptor é POST-only, portanto esse GET não testa a aceitação do evento. HTTPS do serviço da API é fallback se a rede interna deixar de funcionar.

## Rotação de chave

O Site mantém a chave privada em volume persistente e gira a chave Ed25519 a cada 90 dias. O endpoint público do Site publica a chave atual e mantém a anterior por 15 minutos. Um `kid` desconhecido força a atualização do JWKS no ChatFlow; a rotação normal não exige troca coordenada de segredo nem redeploy do ChatFlow.

Configure `SITE_ATTRIBUTION_JWKS_URL=https://sermst.com.br/.well-known/chatflow-attribution-jwks.json`. HMAC v1 é apenas um fallback temporário de migração, caso `SITE_ATTRIBUTION_HMAC_SECRET` esteja configurado. Remova esse segredo após a transição para Ed25519.

## Entrada web sem allowlist estática de IPs Cloudflare

O hostname `click.sermst.com.br` é dedicado à captura. Cloudflare já tem o hostname público `click.sermst.com.br`, CNAME para o Tunnel `964e933d-3f8e-44b5-a24c-72b269d8e063`, com a rota `/api/whatsapp/click` ao serviço Easypanel `site-sermst_site:80`. O Tunnel está íntegro com uma réplica ativa. Como o conector `cloudflared` inicia conexões de saída, a troca do IP público do VPS não exige mudança de DNS nem allowlist dos IPs de entrada Cloudflare. O conector tenta restabelecer conexões; uma queda da VPS/único conector ainda interrompe a rota até a recuperação. Não crie um registro A para o IP do VPS.

Mantenha os domínios `sermst.com.br` e `www.sermst.com.br`, seus registros DNS e middlewares atuais do Traefik como estão. O novo hostname afeta somente a captura de atribuição. O Tunnel do Easypanel é experimental, então qualquer falha fica limitada à medição: o botão ainda abre o WhatsApp, mas o clique pode não ser registrado. O processo do Next.js na porta 3000 deve continuar inacessível diretamente pela Internet; o Tunnel entra pelo serviço interno Easypanel na porta 80.

O Tunnel não passa pelas middlewares do Traefik. Aplique o limite na borda Cloudflare para o caminho exato `/api/whatsapp/click`, contado por IP. Em 2026-12-03, a zona `sermst.com.br` já tinha uma regra ativa: 30 chamadas por IP em 10 segundos, bloqueio por 10 segundos. Um teste de excesso observou HTTP 429; os GETs restantes retornaram 405 porque a rota aceita apenas POST, sem criar mensagens ou tickets. Como a regra Free corresponde ao caminho, ela também alcança esse caminho em outros hosts da zona.

A configuração proposta é 30 requisições por IP em 10 segundos, bloqueio por 10 segundos. O preflight CORS `OPTIONS` também pode contar. A Cloudflare pode aplicar o limite com alguns segundos de atraso, então ele reduz abuso, mas não é uma contagem exata de cliques.

Na configuração de ambiente do Site, use `NEXT_PUBLIC_WHATSAPP_CLICK_ENDPOINT=https://click.sermst.com.br/api/whatsapp/click` no build e `WHATSAPP_CLICK_INGRESS_HOST=click.sermst.com.br` no servidor. O endpoint aceita as origens exatas `https://sermst.com.br` e `https://www.sermst.com.br`; o navegador omite cookies. A regra de limite está ativa e um GET no hostname dedicado retornou 405, como esperado. O preflight CORS e o POST assinado ainda dependem de publicar os PRs e executar o teste ponta a ponta. Mantenha a captura do navegador controlada por `NEXT_PUBLIC_WHATSAPP_ATTRIBUTION_CAPTURE_ENABLED` no build.

## Associação, marcador e retenção

Quando a primeira mensagem contém o marcador invisível correspondente, o ChatFlow o remove do texto exibido, grava o `click_id` na mensagem e associa a atribuição ao ticket. O clique e a mensagem podem chegar em qualquer ordem. O ChatFlow `main` já extrai o marcador invisível de mensagens de texto inbound e o remove do corpo gravado. A captura do Site e o receptor Ed25519 ainda precisam ser implantados em conjunto e associados a um ticket de teste antes da liberação geral.

A retenção padrão é 90 dias (`WHATSAPP_ATTRIBUTION_RETENTION_DAYS`, de 1 a 365). Ao expirar uma atribuição, o ChatFlow também remove `attribution_click_id` das mensagens associadas; não apaga tickets, mensagens nem conteúdo.

## Publicação gradual

1. Revise e publique primeiro o ChatFlow com verificação Ed25519, JWKS, deduplicação e painel de origem; `SITE_ATTRIBUTION_JWKS_URL` já está salvo.
2. Publique depois o Site com o volume persistente `/app/data/whatsapp-attribution`; o serviço atual tem uma réplica, compatível com o volume sem compartilhamento.
3. O Tunnel, a rota pública, o CNAME e o limite Cloudflare já estão configurados; preserve essa rota única e os domínios principais.
4. Valide CORS, assinatura Ed25519, gravação no ChatFlow e HTTP 429 após os deploys. O POST não foi validado ainda; só então considere a captura ativa para contatos reais.
5. Faça um clique e uma mensagem no número de teste e confirme a origem no detalhe do ticket. Mantenha o marcador desligado até validar que a mensagem chega sem o marcador visível.