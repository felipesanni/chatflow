# Atribuição de conversas iniciadas pelo Site SERMST

A API recebe eventos em `POST /api/whatsapp/attribution/click`, valida a assinatura Ed25519 do Site consultando `SITE_ATTRIBUTION_JWKS_URL`, limita o corpo a 8 KiB e deduplica pelo `click_id`. A atribuição só é lida pelo `GET /tickets/:ticketId` após a autorização existente do ticket.

## Rotação de chave

O Site guarda a chave privada em volume persistente e gira a chave Ed25519 a cada 90 dias. O endpoint público do Site publica apenas o JWKS atual e a chave pública anterior durante 15 minutos. Um `kid` desconhecido força atualização do JWKS no ChatFlow; a rotação normal não exige troca coordenada de segredo nem redeploy do ChatFlow.

Configure `SITE_ATTRIBUTION_JWKS_URL=https://sermst.com.br/.well-known/chatflow-attribution-jwks.json`. A API ainda aceita HMAC v1 apenas durante migração se `SITE_ATTRIBUTION_HMAC_SECRET` estiver presente; remova as chaves HMAC depois que o Site Ed25519 estiver em uso.

## Rede e proxy

O proxy público da Cloudflare é opcional para o funcionamento da atribuição. A comunicação Site → ChatFlow deve usar o hostname privado do serviço Easypanel quando ambos estiverem na mesma rede; esse tráfego não depende dos IPs de saída da Cloudflare. O Traefik do Easypanel continua atendendo os domínios HTTPS públicos existentes.

A rota pública do Site ainda passa pelos middlewares do gateway. Nesta instalação, a allowlist `sermst-click-cloudflare-only` contém faixas estáticas da Cloudflare e o rate limit `sermst-whatsapp-click-limit` usa `CF-Connecting-IP` (média 60/minuto, rajada 20). A lista fixa pode ficar desatualizada se a Cloudflare alterar os CIDRs publicados. Não remova a proteção sem uma alternativa validada; para eliminar a manutenção manual, automatize a sincronização das faixas ou migre a entrada pública para uma solução validada sem allowlist estática.

## Associação e retenção

Quando a primeira mensagem contém o marcador invisível correspondente, o ChatFlow o remove do texto exibido, grava o `click_id` na mensagem e associa a atribuição ao ticket. O clique e a mensagem podem chegar em qualquer ordem. O marcador só deve ser ativado depois de confirmar que esta versão implantada extrai e remove o código corretamente.

A retenção padrão é 90 dias (`WHATSAPP_ATTRIBUTION_RETENTION_DAYS`, de 1 a 365). Ao expirar uma atribuição, o ChatFlow remove também o `attribution_click_id` das mensagens associadas; não apaga tickets, mensagens nem conteúdo.