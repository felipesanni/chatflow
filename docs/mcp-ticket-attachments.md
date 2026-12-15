# Leitura de anexos pelo MCP

Use o token de leitura já configurado para chamar `get_ticket_attachment` com os IDs retornados por `list_ticket_messages`.

```json
{
  "name": "get_ticket_attachment",
  "arguments": {
    "ticketId": "00000000-0000-4000-8000-000000000001",
    "attachmentId": "00000000-0000-4000-8000-000000000002"
  }
}
```

A resposta contém um bloco de texto com `fileName`, `mimeType` e `sizeBytes`, seguido do conteúdo em base64. Imagens e áudios usam os blocos `image` e `audio` do MCP. PDFs usam um recurso incorporado com `blob` e URI identificadora `chatflow://`, sem endereço público de download. O cliente precisa aceitar esses tipos de conteúdo MCP.

Para baixar ou reproduzir áudio OGG/Opus, chame `get_ticket_attachment` com `delivery: "url"`. A resposta contém `url`, `expiresAt`, `expiresInSeconds`, `fileName` e `mimeType`. Sem `delivery`, a resposta de áudio inclui também o link temporário. O link aceita reprodução com requisições de intervalo de bytes e download do arquivo completo.

O link vale por 5 minutos e funciona como acesso temporário somente àquele anexo. Quem possui o link pode usá-lo durante esse período. A API verifica novamente a validade do token que emitiu o link, suas permissões e o vínculo do anexo com o ticket em cada acesso. Revogar o token ou remover sua permissão impede novos downloads. Evite compartilhar ou registrar o link. Configure `API_PUBLIC_URL` com a origem HTTPS pública da API e evite registrar o caminho `/api/external/attachment-downloads/` nos logs do proxy.

O servidor verifica o vínculo do anexo com o ticket e o escopo do token para instância, fila e agente. A leitura de tickets fechados respeita também a permissão de arquivo para usuários OAuth. A recuperação usa a instância Evolution configurada no servidor. Não são retornadas chaves, credenciais ou URLs permanentes de mídia.

O limite é 12 MiB por arquivo. Os códigos de erro incluem `attachment_not_found`, `attachment_forbidden`, `attachment_too_large`, `attachment_unavailable`, `attachment_invalid` e `attachment_provider_unavailable`. Um arquivo pode estar indisponível se a integração já não tiver acesso à mídia original.

Para validar após o deploy, liste os anexos de tickets de teste e abra um OGG/Opus, um JPEG ou PNG e um PDF com o token de leitura. Verifique também que um ticket de outra instância é recusado. Nenhuma permissão de envio ou alteração é necessária.
