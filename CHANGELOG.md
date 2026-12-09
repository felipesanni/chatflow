# Changelog

## 0.2.0 - 2026-12-09

### Added

- Separate company and contact records in ChatFlow, with multiple company links per contact and one primary company.
- Direct CRM API synchronization with incremental imports, checkpoints, idempotent creates, and ETag guarded updates.
- Explicit promotion routes for qualified contacts and locally created companies. New WhatsApp leads remain local until an operator qualifies them.
- Company management, contact-company association, and CRM synchronization status and run endpoints.

### Configuration

- Set `CRM_API_BASE_URL` to the CRM root URL and `CRM_API_TOKEN` on the ChatFlow API service. The default synchronization interval is five minutes.
