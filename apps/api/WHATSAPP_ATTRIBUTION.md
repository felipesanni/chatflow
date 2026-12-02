# Atribuição de conversas iniciadas pelo site

## Endpoint do Site

`POST /api/whatsapp/attribution/click`

O endpoint aceita apenas `application/json`, com corpo de até 8 KiB. Não há rota pública de leitura. Os dados só são aceitos quando a assinatura servidor a servidor é válida.

## Autenticação

Configure `SITE_ATTRIBUTION_HMAC_SECRET` no ambiente do servidor da API do ChatFlow. Use o mesmo valor de `CHATFLOW_ATTRIBUTION_HMAC_SECRET` no ambiente do servidor do Site. O segredo deve ter no mínimo 32 bytes e nunca deve ser enviado ao navegador.

O Site assina os bytes UTF-8 exatos do JSON enviado:

```text
timestamp = Unix time em segundos
signed_message = timestamp + "." + corpo JSON UTF-8 exato
signature = lowercase_hex(HMAC_SHA256(secret, signed_message))
```

Cabeçalhos obrigatórios:

```text
X-Site-Timestamp: <timestamp>
X-Site-Signature: v1=<64 caracteres hexadecimais>
Idempotency-Key: <click_id UUID v4>
```

O timestamp deve estar a até cinco minutos do relógio do servidor. Comparações da assinatura são feitas em tempo constante. Requisições repetidas com o mesmo `click_id` são aceitas sem sobrescrever o primeiro registro.

## Corpo aceito

O formato é o evento `whatsapp_click` documentado em `WHATSAPP-CHATFLOW-CONTRACT.md` no Site. O receptor permite somente `schema_version`, `event`, `click_id`, `occurred_at`, `button_id`, `entry_page`, `click_page` e `attribution`. Cada toque contém somente `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term` e `origem`.

Resposta de aceite: HTTP `202` com `{ "accepted": true, "duplicate": false }`. Uma repetição idempotente retorna `202` com `duplicate: true`.

## Retenção

O backend remove atribuições após 90 dias por padrão. Configure `WHATSAPP_ATTRIBUTION_RETENTION_DAYS` no ambiente da API para outro prazo entre 1 e 365 dias. A limpeza roda 15 segundos após a inicialização e depois diariamente, em lotes de até 5.000 registros.

Ao expirar uma atribuição, o ChatFlow também apaga o `attribution_click_id` das mensagens associadas. O processo não remove tickets nem mensagens ou seus conteúdos. O prazo é contado a partir de `received_at`, quando o ChatFlow recebeu o evento.

## Persistência e associação

Os campos permitidos são armazenados em `whatsapp_click_attributions`, no PostgreSQL acessado apenas pelo backend do ChatFlow. Quando a primeira mensagem recebida contém o marcador invisível correspondente, o ChatFlow remove o marcador do texto exibido, guarda o `click_id` na mensagem e associa o registro ao ticket.

O marcador usa U+2063, 32 seletores de variação U+FE00–U+FE0F que codificam o UUID sem hífens, e outro U+2063. O registro do clique e a mensagem podem chegar em qualquer ordem; ambos os caminhos tentam completar a associação.

## Publicação segura

O receptor permanece fechado e responde HTTP 503 enquanto `SITE_ATTRIBUTION_HMAC_SECRET` não estiver configurado. Ele exige a assinatura HMAC e não expõe rota de leitura. Antes de ativar a captura no Site, publique esta API, configure o segredo correspondente no servidor dos dois projetos e valide o controle de taxa na rota pública do Site pelo gateway ativo. O tráfego deve passar pelo domínio HTTPS do Easypanel; não publique a porta da API diretamente na VPS.

