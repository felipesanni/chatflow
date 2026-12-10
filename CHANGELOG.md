# Changelog

## 0.2.0 - 2026-12-09

### Added

- Separate company and contact records in ChatFlow, with multiple company links per contact and one primary company.
- Direct CRM API synchronization with incremental imports, checkpoints, idempotent creates, and ETag guarded updates.
- Explicit promotion routes for qualified contacts and locally created companies. New WhatsApp leads remain local until an operator qualifies them.
- Company management, contact-company association, and CRM synchronization status and run endpoints.
- Search and associate existing contacts directly from a company's details, including setting that company as the contact's primary company.
- Search all matching companies from the contact editor using the API's paginated results, instead of filtering only the currently loaded company list.
- Delete companies from their details with a confirmation; associated contacts and tickets remain, and the primary company is reassigned where possible.
- Ticket names retain the current `Contact - Company` pattern and use the linked primary company's trade name, falling back to its legal name or legacy text when needed.
- Automatic consolidation of duplicate customer records when Brazilian phone numbers match with or without country code `55`; linked tickets and companies move to the canonical contact, while CRM identity conflicts remain separate for review.
- Separate agent permissions for viewing and managing companies, with legacy permission compatibility.
- EasyPanel Compose deployment configuration and a manually triggered GitHub Actions workflow that validates and builds before triggering deployment.

### Configuration

- Set `CRM_API_BASE_URL` to the CRM root URL and `CRM_API_TOKEN` on the ChatFlow API service. The default synchronization interval is five minutes.
