# ထွယ်ဂျီဂွမ်Caculator — API

Calculation service for the English/Burmese severance calculator. It provides Normal statutory severance, DB baseline estimates, DC required-contribution estimates, eligibility explanations, and official source metadata. Estimates are gross KRW amounts before tax. No database or account is needed.

## Development

```sh
npm ci
cp .env.example .env
npm run dev
```

Use Node.js 24. Defaults to `http://127.0.0.1:3001`. Scripts read `.env` when present. Salary payloads are never logged; responses use `Cache-Control: no-store`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | HTTP listening port |
| `HOST` | `127.0.0.1` | Listening interface; use `0.0.0.0` for device access or containers |
| `ALLOWED_ORIGINS` | Local web/Expo origins in `.env.example` | Comma-separated browser origins allowed to access the API |
| `TRUSTED_PROXIES` | Empty | Comma-separated IP addresses or CIDR ranges of reverse proxies whose forwarded client IPs Fastify may trust |

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Health check |
| GET | `/v1/rules` | Rule version, sources, and display-rounding convention |
| POST | `/v1/calculations/context` | Service duration, eligibility, calendar wage-entry periods |
| POST | `/v1/calculations` | Normal, DB, or DC calculation |
| GET | `/v1/exchange-rates/krw-mmk` | Official KRW/MMK reference metadata |
| POST | `/v1/currency-conversions` | Official-rate KRW ↔ MMK conversion |
| POST | `/v1/currency-conversions/hundi` | User-rate (hundi) KRW ↔ MMK conversion |

The exported [OpenAPI contract](contract/openapi.json) defines every request and response. Monetary values are decimal strings; employment dates use `YYYY-MM-DD`. `lastWorkingDate` is inclusive. The retirement date is the following day. Clients supply actual wages for the exact generated periods.

Check that the service is running and inspect the available rules:

```sh
curl http://127.0.0.1:3001/health
curl http://127.0.0.1:3001/v1/rules
```

Call `/v1/calculations/context` with employment details first, then use its wage-entry periods when submitting `/v1/calculations`.

## Checks and production build

```sh
npm run typecheck
npm test
npm run build
npm run contract
npm start
```

`npm run contract` exports the OpenAPI schema to `contract/openapi.json` without starting a listening HTTP server. Results include a separate `rulesVersion` identifying the calculation rules used.

## Rules and supported cases

- Normal/DB: reference-period wages plus eligible annual bonus and annual leave-pay portions; use ordinary daily wage if it is higher; multiply by 30 and service days divided by 365.
- DC: total eligible wage earnings divided by 12, with yearly details and a separately entered statement balance.
- Decimal arithmetic retains intermediate precision; only the final whole-won display is rounded down.
- Eligibility uses one calendar year of continuous service and scheduled weekly hours of at least 15 for stable schedules.
- Special adjustments and employment beginning before 2013 require review. A zero reference wage also requires review.
- Missing ordinary daily wage makes a Normal/DB result provisional. No result is returned for review-required or ineligible cases.

Calculation revision `2026.10.29.1` corrects whole-won boundary rounding by evaluating the full wage fraction before final rounding. It also validates supplied ordinary daily wages before eligibility returns. The official-source verification date is unchanged.

Official references and their verification date are defined in `src/rules.ts`. Tests include the [MOEL worked example](https://moel.go.kr/retirementpayCal.do), calendar boundaries, ordinary-wage selection, DC partial years, invalid requests, and response caching behavior. Production launch still needs independent labor-rule review.

## Container

```sh
docker build -t e9-severance-api .
docker run --rm -p 3001:3001 -e ALLOWED_ORIGINS=https://your-web-origin.example e9-severance-api
```

Use HTTPS at the deployment boundary and set the exact browser origins. When a reverse proxy fronts the API, set `TRUSTED_PROXIES` to that proxy's IP address or CIDR range so rate limits apply per client. Keep the API origin unreachable directly from the internet. Do not set `TRUSTED_PROXIES` to all addresses: an untrusted caller could then spoof forwarded IP headers and evade rate limits. No deployment service is provisioned by this repository.

## Salary estimate from work time

`POST /v1/salary-estimates` estimates gross KRW from a selected month, decimal-string pay settings, and unique daily normal/overtime/night hour records. The full basic salary covers normal weekday hours; weekday overtime and full weekend rates add pay, with an overlapping extra night premium. The normal rate is reference-only. These user-entered rates do not implement statutory payroll, deductions, or proration. Responses include categorized hours, components, formula version and final whole-won rounding. No records are stored server-side; request/response caching and payload logging remain disabled. See the exported OpenAPI contract for bounded inputs and structured errors.

## KRW ↔ MMK conversion

Two options are supported in both directions:

- **Legacy Korean reference** — `GET /v1/exchange-rates/krw-mmk` returns reference metadata and `?refresh=true` requests a quota-aware refresh. `POST /v1/currency-conversions` accepts only `from`, `to`, and decimal-string `amount`; the server selects the quote.
- **Hundi Rate** — `POST /v1/currency-conversions/hundi` accepts `from`, `to`, `amount`, `mmkPerUsd`, and `usdPerKrw`. It applies **KRW → MMK = KRW × MMK/USD ÷ USD/KRW** and **MMK → KRW = MMK × USD/KRW ÷ MMK/USD** using the entered decimal rates.

Calculation uses decimal.js with 80 significant digits, the original quoted MMK unit or the exact user rates, and one final floor to whole KRW or two decimal places in MMK. Hundi rates must be positive decimals with at most six whole and four fractional digits; invalid input returns `INVALID_HUNDI_RATE` or `INVALID_USD_KRW_RATE` with the field. User amounts and user rates never go to the rate supplier. No database/history is created; all HTTP responses remain `no-store`.

### Legacy Korean reference sources

The legacy reference option uses Korean publications, tried in this order. The result always names the institution that actually supplied it, with its own publication metadata; sources are never averaged or relabelled.

1. **KB Kookmin Bank** — the public 환율조회 (전체통화) table at `https://obank.kbstar.com/quics?page=C101423`. The API reads the MMK `매매기준율` (KRW per 1 kyat) and the page's rate-registration stamp and round, so the quote carries second-level publication time in KST. KB publishes MMK to two decimal places, so the applied rate is exactly the published figure (for example `0.64` KRW per kyat).
2. **Licensed normalized feed** — optional, only when configured and approved. This is the path for Hana Open API or IBK Open API once client credentials are issued; an operator-owned adapter maps the licensed response to the documented shape below.
3. **Korea Money Brokerage Corp.** — the public official interbank table at `https://www.kmbco.com/kor/rate/financial_rate.do`. The API reads the MMK `대원화환율` (KRW per 1 kyat) and the `기준일자`; the page publishes no time, so the result is date-only precision.

Set `EXCHANGE_RATE_PROVIDER=none` to disable official conversion and return `503 RATE_UNAVAILABLE`; clients then show an unavailable/retry state while hundi conversion remains usable.

| Variable | Purpose |
| --- | --- |
| `EXCHANGE_RATE_PROVIDER` | `auto` (default: KB → licensed feed when configured → KMB), `kb`, `kmb`, `hana` (licensed feed only), or `none` |
| `EXCHANGE_RATE_ACCESS_APPROVED` | Exact `true` enables the licensed normalized feed; default `false` |
| `EXCHANGE_RATE_FEED_PROVIDER` | Licensed feed attribution: `hana` (default), `kb`, or `kmb` |
| `EXCHANGE_RATE_FEED_URL` | Trusted HTTPS normalized feed endpoint, without userinfo, query, fragment, or redirects |
| `EXCHANGE_RATE_FEED_TOKEN` | Optional server-only Bearer credential; never put it into a client environment variable |

The licensed feed must return `application/json` and this shape (values below are a **synthetic example**, never a production fallback):

```json
{
  "provider": "hana",
  "rateType": "REFERENCE",
  "publicationDate": "2026-11-08",
  "publishedAt": null,
  "krwPerQuotedUnit": "0.5",
  "mmkUnit": "1"
}
```

`krwPerQuotedUnit` is Q KRW per U MMK. U is any positive decimal quoted unit; Q must be positive, at most 15 integer and 18 fractional digits. `publishedAt` is optional/null for date-only data; otherwise use seconds precision with an explicit timezone and a date matching the publication's Korean date. The configured provider must match the feed. Institution name and official source URL are set by the API, never accepted as arbitrary links from the feed. An adapter must map the institutional **reference** column and preserve published precision; it must not substitute a cash/transfer price or mix institutions/dates.

A source row is rejected unless the MMK reference rate is a positive decimal in a plausible `0.05`–`5` KRW-per-kyat range and the controller's publication stamp is present and valid. A missing MMK row, a zero or implausible rate, a changed layout, or a malformed/future stamp is an invalid/unavailable rate, never a free conversion.

Source reads are server-side only, with a fixed browser identity, a 10-second header/body timeout, redirects rejected, and bounded bodies (64 KiB for JSON feeds, 512 KiB for KB, 256 KiB for KMB). Valid quotes are reused for up to 15 minutes. Manual refreshes/upstream attempts are limited to once a minute per source and concurrent requests share a retrieval. Before enabling a source, confirm this cadence satisfies its terms; use an appropriately controlled adapter if stricter limits apply. No periodic background polling occurs. A failed refresh may retain only an unexpired cached quote within that cache TTL and never changes its retrieval/publication timestamps. When the primary cannot serve a fresh valid quote, the next configured source is tried; if every source fails, the API returns `RATE_UNAVAILABLE` (or `RATE_EXPIRED` when all reached data is stale).

Rates dated today in KST are `PUBLISHED_TODAY`; 1–3 calendar days old are `PREVIOUS_PUBLISHED_RATE`; older rates are rejected as `RATE_EXPIRED`, including long holidays. Source publication time and retrieval time remain distinct. The API validates the pair/amount before loading a rate and returns structured currency errors. Reference previews are rounded to 12 decimal places; conversion uses the original Q/U values, never those previews. A result below display precision is explicitly flagged.

Run `npm test` for synthetic precision, units, KST/expiry, KB/KMB parsing and failover, licensed-feed validation, cache behavior, hundi formulas and rate validation, HTTP contracts, and existing salary/severance regression checks. Export the API contract with `npm run contract`; client copies are independent pinned artifacts.

### Mobile Official Rate — CBM market-based rate

Mobile Official Rate now calls `GET /v1/exchange-rates/krw-mmk/cbm` (`?refresh=true` supported) and `POST /v1/currency-conversions/cbm` with the usual `from`, `to`, `amount` body. These additive endpoints leave the legacy reference contracts and `/v1/currency-conversions/hundi` unchanged. No additional credential or environment variable is required; `EXCHANGE_RATE_PROVIDER` continues to configure only the legacy Korean reference endpoints.

`src/cbm.ts` owns the promoted CBM parser, cache and pure calculation. It retrieves the fixed official CBM website plus Reference Rate API, verifies their date and reference value, and uses only the market-based KRW cross rate for conversion. For R MMK per 100 KRW: KRW → MMK is amount × R / 100; reverse is amount × 100 / R. Values use decimal.js at 80-digit precision and floor once to 2 decimal MMK / whole KRW. Original R, normalized per-1 quote and reference comparison remain separate in the response, which identifies provider `cbm`, type `MARKET_TRADING`, timezone `Asia/Yangon`, and calculation version `krw-mmk-cbm-market-1`.

Dates are classified/expired at Myanmar midnight: today / previous 1–3 days / expired over three days. API timestamp is not invented as a publication instant. Only public rate snapshots are cached for 15 minutes in memory, concurrent reads share a fetch, attempts are spaced at least 60 seconds, longer numeric Retry-After is respected up to an hour, and manual refresh obeys the interval. Failed expired-cache retrieval does not return stale data. Fetches use fixed official HTTPS URLs, no redirects, 10-second whole-body deadlines and HTML 256 KiB / JSON 64 KiB limits. Invalid rows, units, dates, values and cross-source mismatches return translated structured errors. No financial input is sent to CBM, logged or cached.

Run `npm test` for production CBM calculation/HTTP/cache and Hundi regressions. The original `node --import tsx experiments/cbm/run-cbm.ts` live probe still works through the production implementation; its historical test results are not a current rate guarantee. Technical availability is not a statement of commercial source/reuse permission. API hosting and native store release remain separate operations.

## Verify an online deployment

Run `API_BASE_URL=https://YOUR-ACTUAL-API-ORIGIN npm run smoke:deployed` after deployment, substituting the actual assigned HTTPS origin. This verifies health, context, severance, salary and Hundi with public synthetic examples, checks JSON/no-store responses, and never prints financial payloads. Only health requests retry while a test host wakes (up to 90 seconds); financial POSTs are not retried automatically. For local verification only, run `API_BASE_URL=http://127.0.0.1:3001 npm run smoke:deployed -- --local`. Verify CBM separately because source availability/freshness is independent of core calculations.

Before enabling user submissions, verify the hosting provider, region, infrastructure request logging and retention. Application financial payload logging remains disabled; this does not establish provider log practices.

### Render free service for closed testing

`render.yaml` defines one free Docker web service in Singapore, without a database/disk or licensed-feed credentials. Deploy the **API repository** (`devDrozan/api`) from `codex/v1-ui-redesign`; its Dockerfile binds the provider-assigned port on `0.0.0.0`, and Render checks `/health`. Automatic redeployment is off. A native mobile client does not need a browser CORS origin. Forwarded IP trust remains disabled until provider proxy ranges have been verified, so rate limits may be shared conservatively across clients.

Use the actual HTTPS origin assigned by Render, never a guessed service URL. The free service can sleep after 15 minutes and take about a minute to wake; it is for testing, not production. Run the deployment smoke check, inspect CBM availability, and verify provider logs/retention before enabling the mobile connection. Set both `EXPO_PUBLIC_API_BASE_URL` (actual origin) and `EXPO_PUBLIC_API_WARMUP=true` in the Expo production environment, then create a new AAB. The latter makes public health checks wait for the sleeping test server before financial inputs are submitted. Existing local records are unaffected.

### Active closed-test service

The verified HTTPS origin is `https://e9-mate-calculation-api.onrender.com` (Render Free, Singapore, deployed API commit `27b5949`). Health, context, severance, salary, Hundi and CBM conversion checks passed with synthetic inputs on 16 November 2026. Automatic deployment is off. The local `render.yaml` is a reproducible configuration template; this service was created from the already-published API repository through Render’s dashboard. Its browser CORS/proxy settings currently use source defaults.

## Public mobile remote configuration

`GET /v1/mobile-config` returns schema version 1 presentation data. Its original environment-backed mode uses the existing Render service without an additional database or account. The separately gated Web Admin extension below can project published Supabase content into this same compatible endpoint. Existing CORS, rate limits, security headers, logging exclusions and financial `no-store` behavior remain unchanged.

Set optional `REMOTE_CONFIG_JSON` to a complete JSON object (at most 32 KiB). `config/mobile-config.example.json` is an editable example, **not active configuration**. Minify an edited file for copying into Render with `node -e "console.log(JSON.stringify(require('./config/mobile-config.example.json')))"`. Validate locally by starting this API with the value and inspecting `/v1/mobile-config`; `revision` identifies the loaded version. Unknown keys, wrong types, duplicate IDs, unsupported versions, or malformed/oversized values cause the entire server setting to fall back to `revision: bundled-v1`. The value is read once at process startup. Do not put secrets or personal data in it.

Supported fields:

- `theme.light` / `theme.dark`: optional semantic colors in `#RRGGBB`. The original `primary`, `onPrimary`, `brandBackground`, `brandText` fields remain supported. Additional optional keys cover `background`, `surface`, `surfaceSubtle`, `text`, `muted`, `border`, `divider`, `accent`, `onAccent`, `secondary`, `secondaryBorder`, `selected`, `selectedBorder`, `link`, `placeholder`, `error`, `errorBackground`, `errorBorder`, `resultBackground`, `resultText`, `resultMuted`, `resultWarning`, `switchOn`, and `switchOff`. Missing values use the bundled blue/yellow palette. Mobile validates text across every applicable surface, button/accent/brand/result/error pairs and control boundaries; an unsafe combination restores the entire bundled palette for that appearance. The editable example includes valid complete light/dark palettes.
- `carousel`: up to 8 bilingual items; `[]` preserves the existing bundled carousel. Each item needs a unique lowercase/hyphen `id`, `label`, `title`, `body`, and `action` objects with `en` and `my`, a dark `color`, `art` (`calculator`, `coins`, `insurance`), and one bundled route (`/severance`, `/severance/guide`, `/insurance`). No remote code, HTML, images, or external URLs are accepted. Mobile replaces low-contrast slide backgrounds with its safe default.
- `notices`: up to 20 plain-text items with a unique `id`, bilingual `title` and `body`. `[]` clears notices.
- `features`: `carouselVisible`, `carouselAutoplay`, `carouselIntervalMs` (4000–30000), `noticesVisible`. These affect presentation only; every existing service remains available. AdMob, consent, calculations, API origins and security settings cannot be controlled here.

On Render Free, update the environment value and restart/deploy the **existing** service only after owner approval. This does not require an Android rebuild or EAS update once the new app is installed. Restore the previous value to roll back; clearing it restores bundled defaults. Sleeping Render instances can delay refresh; the mobile client keeps valid cached settings (up to seven days), then uses bundled defaults, and retries on a later foreground visit after an hour. There is no keepalive or polling service. Source changes still need a separately approved backend deployment. No deployment was performed by this setup.

## Web Admin — setup and operation

The sibling admin app calls this API with a Supabase Auth bearer token. No calculator login is introduced. Existing Supabase `remittance_rates` remains untouched; admin drafts and snapshots live in new tables. Admin flags default off for a new installation. The existing migration was applied once to staging on 23 November 2026 and, after explicit owner approval and a fresh absence check, to production during the 24–25 November rollout. Do not rerun it on either configured project.

The approved production API commit `0fc0e6e` is live with both admin flags enabled; the authorized operator uses a local production admin on port 4174. Login, authorization, CORS and unchanged public response baselines passed after activation on 25 November. No rate or content was published during rollout. Public signup is disabled. The following steps describe setup for a new isolated environment; they are not a request to recreate the existing schema. Further infrastructure changes/deployments remain separately approved.

1. In an isolated staging Supabase project, review/apply `supabase/migrations/202611220001_admin.sql`. It creates `admin_members`, `admin_documents`, `admin_history` and a transaction function. RLS is on; anonymous and authenticated browser roles have no table/function privileges. Do not run this against production without owner approval. It is a one-time migration, not a startup script.
2. Create the operator through the trusted Supabase Auth dashboard, using a strong password. Insert its Auth user UUID into `admin_members` via a trusted SQL console. The dashboard has no membership-management endpoint. Disable public signup if the project does not otherwise need it. Review Auth rate limits/password policy and email settings in staging. Revoke membership by setting `active=false`; each request and mutation rechecks it.
3. Configure server-only `SUPABASE_URL` and `SUPABASE_SECRET_KEY` with the existing project credentials. Never copy the secret key into `admin` or `mobile`. Set `ADMIN_ENABLED=true` for admin routes. Keep `ADMIN_PUBLIC_CONTENT_ENABLED=false` throughout preparation. Missing configuration fails closed. Add the exact local admin origin `http://127.0.0.1:5174` to `ALLOWED_ORIGINS` for browser development, preserving other required origins. Use exact HTTPS origins outside local development.
4. Run the API and the separately configured admin app. Save drafts, preview, publish test data and restore history in staging. Publishing with the public flag off changes admin state only. Every edit uses `expectedVersion`; concurrent stale edits return 409. Restore puts a snapshot into the draft; it needs another preview and publish. History is append-only through the app and the API shows the newest 50 entries per document.
5. After owner approval of staging checks, separately approve production migration, operator provisioning, API/admin hosting and `ADMIN_PUBLIC_CONTENT_ENABLED=true`. This flag makes existing `/v1/remittance-rates/krw-mmk` and `/v1/mobile-config` use validated published snapshots. Thus enabling it can affect installed users and must never be bundled into an unapproved deployment. Clearing the flag restores legacy reads. Restoring a previous snapshot to draft and publishing rolls back one document.

Admin routes: `GET /v1/admin/session`, `GET /v1/admin/documents/:kind`, `POST /v1/admin/documents/:kind/draft`, `/publish`, `/rollback`, where kind is `remittance` or `content`. All require live Auth validation and active membership. JSON bodies reject unknown fields, URLs must use HTTPS or an allowlisted internal route, verification times cannot be future dates, rates remain decimal strings, and the 32 KiB body limit/rate limits apply. The API never fetches banner URLs, so this does not create a URL proxy. Existing logging remains disabled. Public endpoints never return drafts/history. `GET /v1/app-content` is additive and returns safe published config with visible, ordered banners; existing schema-1 config clients stay compatible.

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run contract`. Tests include a local embedded PostgreSQL runtime for migration, role/function privilege, stale-version, revoked-admin and history checks; no live database is used. Supabase-specific staging Auth/RLS verification and physical mobile QA remain required. Existing REST schema inspection confirmed remittance table columns but did not expose RLS policy definitions. Supabase Auth validation uses [getUser](https://supabase.com/docs/reference/javascript/auth-getuser); database grants follow [Supabase RLS guidance](https://supabase.com/docs/guides/database/postgres/row-level-security).

## Push notifications — local next-release preparation

Push alerts are separate from in-app Notices. This source adds no end-user login and never uses financial inputs or local records as notification data. Both `PUSH_ENABLED` and `PUSH_DELIVERY_ENABLED` default off. Nothing applies migrations or provisions provider credentials on startup.

Migration order for a new isolated database:

1. `supabase/migrations/202611220001_admin.sql` (existing admin objects; **already applied** in the configured staging and production projects, so do not rerun there).
2. `supabase/migrations/20261211135805_push_notifications.sql` (**applied once to staging on 29 December 2026, still absent from production per the last audit**). It adds private installations, immutable campaigns, delivery attempts and restricted invoker functions. It does not alter the existing remittance/content/Auth tables. The filename was generated with the official CLI. Inspect object absence before applying the second migration once to an owner-approved staging target; stop on conflicts instead of creating a duplicate schema or dropping objects.

The SQL is verified in isolated PostgreSQL tests. Before a separately approved hosted apply, verify the project identity, RLS and all browser-role grants, run Supabase security advisors and test with real staging Auth. No hosted advisor/migration action is part of this local preparation.

**Current hosted state — 12 December 2026:** the production Render API was deployed before the uncommitted push routes, so `/v1/admin/push` and `/v1/push/installations/register` return `404` there. Both configured Supabase projects have the existing `admin_members` table but no `push_*` tables. The hosted dashboard therefore showed a generic admin error; its "Sending off" and "0 active installations" values were fallback UI state, not data. See `../compliance/push-dashboard-review-2026-12-12.md`. Do not deploy or apply production changes until the staging verification below is complete and separately approved.

Server-only configuration for a future approved staging activation:

| Variable | Purpose |
| --- | --- |
| `ADMIN_ENABLED=true` | Existing live-token and active-membership admin authorization |
| `PUSH_ENABLED=true` | Explicitly enable device registration and campaign drafts with valid storage/project setup |
| `PUSH_DELIVERY_ENABLED=false` | Keep delivery off until test devices/provider credentials are approved; set true only for that approved environment |
| `PUSH_PROJECT_ID` | Existing Expo project UUID, matching mobile; use project-specific test builds, never another project's tokens |
| `EXPO_ACCESS_TOKEN` | Server-only Expo access token; configure Expo enhanced push security before activation |

Keep existing Supabase server credentials and exact admin CORS origins. Never place the Expo access token or a device management secret into the admin bundle, logs, a public environment variable, URLs or Git. No `.env` value is changed by this preparation.

Public capability endpoints: `POST /v1/push/installations/register` and `/revoke`. Registration needs a stable installation UUID, a 256-bit random secret, valid Expo token, locale, platform and matching project ID. The server stores only the management secret's SHA-256 hash, rejects ownership/token takeover and limits requests. Registration confirms the user's opt-in in mobile; these credentials authorize only that installation. Revocation is idempotent and remains available with sending/registration off when storage is configured. Native device tokens are not accepted as Expo tokens.

Admin endpoints: `GET /v1/admin/push`, `POST /v1/admin/push/campaigns`, `POST /v1/admin/push/campaigns/:id/send`, and `POST /v1/admin/push/process`. They reuse live Supabase token validation/active membership; mutating SQL rechecks membership. Plain-text bilingual titles/messages are bounded, unknown fields rejected, and navigation restricted to known internal screens. A saved campaign is immutable. Retrying its UUID with changed content fails; queueing the same campaign twice cannot create duplicate deliveries. The browser receives only summaries and campaign content, never push tokens or secret hashes.

With both gates and the provider configured, the server processes up to 100 claims per five-second cycle. Claims use `FOR UPDATE SKIP LOCKED`, survive restarts and skip opted-out/expired registrations and revoked senders. The dashboard's **Process pending batch** can process one bounded batch when delivery is enabled. Receipts are polled after 15 minutes; ticket acceptance is distinguished from provider acceptance and device arrival is never guaranteed. Definitive HTTP 429 rejection gets bounded exponential retries (five attempts); ambiguous network/provider attempts are marked uncertain and never resent automatically. Stalled claims become uncertain after 15 minutes; unavailable receipts expire after 24 hours. Invalid tokens are deactivated only if they still match the attempted token, preserving token rotations.

New campaigns stop attempting after one hour. Active installations expire after 30 days unless the consenting app refreshes them. Opt-out deletes registration and pending deliveries become ineligible. The worker cleans expired registrations and campaigns/delivery history older than 30 days; cleanup runs while push is enabled even with sending off. Retention cleanup requires a running backend and resumes when a sleeping host wakes. No new external scheduler or keepalive is provisioned. Disable `PUSH_DELIVERY_ENABLED` to stop new send attempts; already transmitted alerts cannot be recalled. Keep the API available for opt-out processing.

First physical-device test: complete the separately approved native integration described in the mobile repository's `next-release/push/README.md`, opt in on a staging device, copy its installation ID into **One test device**, then Save alert → Preview saved alert → Send alert. Verify provider receipts and actual foreground/background/cold-start delivery before any all-device activation. Update privacy/store disclosures before distributing this new data-collection capability. A sleeping Render Free instance delays queue processing; always-on delivery infrastructure requires a separate hosting decision.


### Verified staging push database — 29 December 2026

The existing push migration was applied to `inyvbsgzuarmvsxjmppw` after checking for conflicting push tables, sequences and functions. Hosted history is `20261229144602 / push_notifications`. Keep the original source filename and do not rerun it. Three push tables have RLS enabled and no anon/authenticated table privileges. All nine push functions use invoker security and deny both browser roles. Transactional hosted draft/overview/admin-denial checks passed and rolled back all synthetic rows. No delivery was queued.

`render.staging.yaml` prepares an independent Free service using `codex/push-staging`. That branch is proposed and has not been committed or pushed. Verify Render workspace free-hour, bandwidth and build quotas and zero overage spending before provisioning. The existing production service and admin Worker remain live production resources. Do not infer staging from the account subdomain. Staging needs a separate admin origin built from staging public credentials and an approved staging API origin.

Local staging push gates are explicitly false. Enabling draft creation currently also requires a valid staging Expo project UUID. No UUID or provider credential has been invented. Keep delivery false until physical test devices and provider setup are complete. See the workspace compliance report `push-staging-database-2026-12-29.md`.
