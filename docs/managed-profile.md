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

The reporting profile remains read-only. The private host bridge can separately
select the typed campaign profile described below. Cabinet eligibility is still
validated by Telegram, not inferred from a local preview.
Review this change before recording its final immutable SHA as an approved app
runtime. Never install from a moving branch or automatically enable on deploy.

## Private campaign profile (2026-12-06)

A trusted host may set `profile: "campaigns"` on the private bridge stdin envelope.
Omitting it still selects reporting; `managed-stdio.mjs` remains read-only and
standalone behavior is unchanged. The runtime manifest advertises `campaigns_v1`.
This profile allows only `tg_create_ad`, `tg_increase_ad_budget`,
`tg_set_ad_paused`, and read-only `tg_reconcile_ad`. No raw calls, Code Mode,
account funding/transfers, uploads, schedule, deletion or arbitrary edits exist.

Creation takes a UUID `request_key`, explicit currency/CPM, creative and typed
Search or channel targeting. It fixes paused=true, initial_budget=0 and omits all
scheduling controls. A `[cc:request_key]` dashboard-title marker supports read-only
recovery; titles are shortened on Unicode boundaries to fit 128 UTF-8 bytes.
Website destinations need website_name. The API decides cabinet-specific support.
Budget allocation requires a paused ad and an explicit amount in account currency.
Start/pause changes only is_paused. Scheduled ads are rejected. Requests always
verify the token account and currency and request no provider targeting output.

Each mutation receives the request key as Telegram's idempotency key. No mutation
is retried. A separate readback verifies state. Results are verified, rejected or
uncertain; readback errors after a successful mutation are always uncertain.
Safe uppercase provider rejection codes may be returned; arbitrary bodies,
credentials and targeting are not. Reconciliation does not send a mutation.
Funding reconciliation compares observed totals and cannot attribute concurrent
manual changes.

The host **must** enforce its team's write permission and spending authorization,
persist an operation receipt before dispatch, bind request keys to argument
fingerprints/account, and refuse redispatch of uncertain requests. This one-shot
process does not supply a durable journal. Host recovery may require the ad ID
from the cabinet or manual review if a response was lost before an ID was known.
No real ads/spend were used to validate these paths. The catalog is still the
provisional token-API contract; verify accepted destinations, readback, funding
and moderation/delivery on the intended cabinet after review and release.

### Active-ad readback and recovery (2026-12-08)

An observed advertiser API response omitted `is_paused` while reporting
`status: "active"`. The campaign reader now normalizes that combination to
`is_paused: false`, so activation readback, reconciliation and later pausing
can succeed. Explicit boolean flags retain their meaning. Missing flags with
other or absent statuses remain invalid; malformed flags and readbacks return
`INVALID_RESPONSE`, never a guessed state or an `INVALID_ARGUMENT` error.
Regression tests use synthetic equivalents of these responses and do not
connect to Telegram.

For a host receipt already marked uncertain, install the reviewed Composer
runtime and reconcile the **original** activation request key. Reconciliation
reads the existing ad; it does not activate it again or allocate more budget.
Keep the host's unresolved-operation guard and receipts intact. Once verified,
other authorized campaign operations may proceed using their existing budgets.
