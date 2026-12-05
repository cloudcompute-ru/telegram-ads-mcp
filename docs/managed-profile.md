# Managed reporting contract (2026-12-05)

Composer applications can install the committed self-contained runtime without
an npm build or deployment hook; see [composer-runtime.md](composer-runtime.md).
The `runtime/*.mjs` entries use the same managed contract described below.

`node dist/managed-stdio.js` is an opt-in profile. The existing `dist/cli.js`
standalone entry and its settings are unchanged. The managed profile reads only
host-injected `TELEGRAM_ADS_TOKEN` and `TG_ADS_ACCOUNT_ID`; it ignores standalone
base URL, write, Code Mode and audit settings. No credential files, telemetry,
logs, raw calls, resources, prompts, uploads or write tools are used.

A fresh account-bound reader permits only `tg_get_account`, `tg_list_ads`,
`tg_get_ads`, `tg_get_stats`, and `tg_get_report`. The API origin is fixed to
HTTPS `promoteapi.telegram.org`; redirects are errors. Every invocation checks
`getCurrentAccount.account_id` against the configured account before any other
read. Agency/related accounts are deliberately unsupported. Requests are bounded,
time-limited and not automatically retried. Pages are explicit: pass the returned
`next_offset`; never silently treat a page as the complete account. Daily ranges
are UTC, `from` inclusive, `to` exclusive, maximum 366 days. Currency is retained
per row (EUR/TON/XTR); no conversion or cross-currency sum is performed. Provider
fields are projected through schemas: creative text, URLs, raw search terms,
targeting, contact details and arbitrary error bodies are excluded.

`node dist/managed-bridge.js` is the private host's one-request adapter. It takes
one JSON object on stdin (max 64 KiB) with `protocol_version: 1`, `tool`,
`arguments`, `credentials: {token, account_id}`. It emits one versioned JSON
response and exits. The host must clear inherited secrets and bound process time
and output. Never pass credentials on the command line or persist this input.

## Evidence and limits

Source baseline: `e93c2fe` from cloudcompute-ru/telegram-ads-mcp main. Its bundled
`src/api/catalog.ts`, types and client describe a bearer-token advertiser API,
POST JSON methods, account identity, cursor paging, currencies and timed stats.
This is distinct from Bot API, MTProto and browser cookie/session wrappers.

On 2026-12-05, https://ads.telegram.org/docs/api redirected unauthenticated reads
to the landing page. The bundled catalog is therefore a provisional contract,
**not independent verification**. Tests use synthetic fixtures, not captured
customer data. The public https://ads.telegram.org/getting-started describes
channel placements and unfunded stopped ads; https://ads.telegram.org/guidelines
mentions search keywords and bot start parameters. Neither proves token API
Search creation, paused/zero-budget guarantees, or cabinet destination parity.

Before enabling any intended direct or reseller cabinet, separately verify:

- Advertiser API token eligibility, scopes, revocation and whether IP allowlisting
  applies; do not substitute a Bot API token or web session cookie.
- Exact account ID, currency/precision, paging semantics, date boundaries,
  reporting timezone, empty intervals and totals against that cabinet's UI.
- Search availability (`search_result`, target `search_queries`), query limits,
  allowed channel/bot/website destinations and permitted bot deep links.
- Direct versus reseller behavior independently. MTS restrictions are not a
  universal contract. Unknown capabilities remain unknown.

No managed creation path exists. Search preparation must remain preview-only
until non-delivery and destination support are established for the cabinet.
Review this change before recording its final immutable SHA as an approved app
runtime. Never install from a moving branch or automatically enable on deploy.
