# Atribuição de conversas iniciadas pelo Site SERMST

A API recebe eventos em `POST /api/whatsapp/attribution/click`, valida a assinatura Ed25519 do Site consultando `SITE_ATTRIBUTION_JWKS_URL`, limita o corpo a 8 KiB e deduplica pelo `click_id`. A atribuição só é lida pelo `GET /tickets/:ticketId` após a autorização existente do ticket.

## Rotação de chave

O Site guarda a chave privada em volume persistente e gira a chave Ed25519 a cada 90 dias. O endpoint público do Site publica apenas o JWKS atual e a chave pública anterior durante 15 minutos. Um `kid` desconhecido força atualização do JWKS no ChatFlow; a rotação normal não exige troca coordenada de segredo nem redeploy do ChatFlow.

Configure `SITE_ATTRIBUTION_JWKS_URL=https://sermst.com.br/.well-known/chatflow-attribution-jwks.json`. A API ainda aceita HMAC v1 apenas durante migração se `SITE_ATTRIBUTION_HMAC_SECRET` estiver presente; remova as chaves HMAC depois que o Site Ed25519 estiver em uso.

## Rede e proxy

O receptor Site → ChatFlow deve usar o hostname privado do Easypanel quando ambos estiverem na mesma rede. Essa comunicação não passa pela Cloudflare nem depende dos IPs de saída dela. O Traefik continua sendo a entrada pública para os domínios HTTPS já publicados.

A rota de cliques do navegador está no Site, não no ChatFlow. A configuração atual observada no gateway do Site usa uma allowlist estática de faixas Cloudflare (`sermst-click-cloudflare-only`) e limita pelo cabeçalho `CF-Connecting-IP` (`sermst-whatsapp-click-limit`, média 60/minuto, rajada 20). Essa dependência pode bloquear tráfego quando as faixas mudarem; o cabeçalho só é confiável quando a origem aceita tráfego exclusivamente do proxy confiável.

Para evitar manutenção de faixas rotativas, o caminho direto é DNS-only até o Traefik do Easypanel e limite pelo endereço real da conexão. Antes de alterar DNS, valide TLS direto, firewall e a privacidade da porta interna 3000. DNS-only remove a proteção de proxy/CDN/WAF da Cloudflare para esses domínios. Se a Cloudflare continuar como proxy, automatize a sincronização e confiança das faixas oficiais; uma allowlist estática não atende à rotação sem intervenção manual.

O endpoint de atribuição do ChatFlow deve ficar privado na rede do Easypanel sempre que possível. A API valida assinatura Ed25519, timestamp, tamanho do corpo e deduplicação mesmo quando o tráfego usa HTTPS público.
## Associação e retenção

Quando a primeira mensagem contém o marcador invisível correspondente, o ChatFlow o remove do texto exibido, grava o `click_id` na mensagem e associa a atribuição ao ticket. O clique e a mensagem podem chegar em qualquer ordem. O marcador só deve ser ativado depois de confirmar que esta versão implantada extrai e remove o código corretamente.

A retenção padrão é 90 dias (`WHATSAPP_ATTRIBUTION_RETENTION_DAYS`, de 1 a 365). Ao expirar uma atribuição, o ChatFlow remove também o `attribution_click_id` das mensagens associadas; não apaga tickets, mensagens nem conteúdo.