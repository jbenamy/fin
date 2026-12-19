# Fin

Read-only family dashboard of bank balances and transactions, backed by Plaid. Node 26+/TypeScript server (Express 5,
SQLite via `better-sqlite3-multiple-ciphers`), a Svelte 5 + Vite single-page app in `web/` (its own pnpm workspace package). See `README.md` for user-facing docs.

## Commands
```
pnpm dev          # tsx server with .env (Node >= 26); serves the last `pnpm build` of the web app
pnpm dev:web      # Vite on :5173 with live reload, /api proxied to pnpm dev
pnpm test         # node:test: logic, API (temp DB), auth (software passkey in test/webauthn.ts), sync with Plaid stubbed
pnpm typecheck    # server (tsconfig.json, strict + noUnused*) AND web (svelte-check --fail-on-warnings, strict)
pnpm build        # vite build -> dist/web, tsc -p tsconfig.build.json -> dist/ (tests excluded), then scripts/build-info.ts -> dist/build-info.json
```
Run `pnpm typecheck && pnpm test` before committing. pnpm 12: `pnpm-workspace.yaml` allow-lists esbuild's build script.

## Architecture
- `src/app.ts` builds the Express app (`createApp()`, no listen/cron so tests can use it); `src/server.ts` adds the daily cron and listens.
- `src/routes/`: `auth` (passkey login, invites, passkey list/remove), `link` (Plaid Link token/exchange, SSE sync), `accounts`, `register` (transactions + payee search), `holdings` (an investment account's positions + allocation, and `/api/performance`), `connections` (status, duplicates, rename, unlink), `about` (versions: Fin's from `dist/build-info.json`, runtime ones live).
- **About page versions**: `scripts/build-info.ts` (run by `pnpm build`, Node's type stripping) records `package.json` `version`, the commit (`FIN_COMMIT`, else git), pnpm and every direct dependency's installed version; dev dependencies are pruned from the image, so they're only knowable at build time. `src/paths.ts` locates it beside the web build.
- **Passkey login guard** (`src/auth.ts`, `requireSession`): runs before static files and routers. Only `/healthz`, `/login`, the favicons, web app manifest and its icons (the `PUBLIC` set; browsers fetch the manifest without cookies), `/assets/*` (the app bundle: the login page is the same app, and no data is in it), and `/api/auth/*` are open; pages redirect to `/login?next=...`, the API answers 401 (and `api()` sends the browser to `/login`). No user accounts: any registered passkey signs in. Sessions are 30-day sliding cookies (`fin_session`, sha256 stored in `sessions`). A new page address goes in `PAGES` (`src/app.ts`), the router table in `web/src/App.svelte`, and the manifest's `shortcuts` (`web/public/manifest.webmanifest`: the installed app's icon menu).
- Route errors: just throw (or reject). Express 5 forwards them to `jsonErrors` (`src/http.ts`, the last middleware), which logs and answers `{ error }` with Plaid's message or a client error's, never an unexpected exception's text; no per-route wrapper.
- `src/sync.ts` per-connection sync: balances (`accountsGet`) -> transactions (`transactionsSync`, non-investment accounts) -> investment activity (`investments.getTransactions`, every investment account, into `investment_transactions`; accounts with a register get it copied into `transactions`) -> holdings
  (`investmentsHoldingsGet`, Items with any investment account; replaced per Item; "unavailable" codes keep the old rows).
  Each sync also writes today's (UTC) row to `balance_history` (every account) and `holding_history`: Plaid has no
  history, so these tables are the only source for value-over-time charts. Unlink deletes them too.
- **Performance** (`src/performance.ts`): per investment account, value from `balance_history`, money moved in/out
  (`externalFlow`: deposits, withdrawals, transfers, buy/contribution, sell/distribution) from `investment_transactions`;
  gain = end − start − net contributions, Modified Dietz return. Periods only when the snapshots cover them, and none
  until the account's activity has synced (`inv_activity_synced`), since contributions would otherwise read as gains.
- **Display rules live on the server.** `src/dto.ts` (`accountDto`) supplies `balance` (credit/loan already negative), `kind` (cash/investment/debt), `group`, `group_rank`. Pages must not re-derive these. `GROUP_ORDER` exists only in `src/classify.ts`, as does `ASSET_CLASSES` (allocation classes; the index is the chart color slot `--c<n>` in `web/src/components/accounts/Holdings.svelte`).
- **Effective owner = `account_view.owner`** (manual `owner_override`, else `owner_detected`, else "Unassigned"; `owner_detected` and `items.identity_status` are leftovers from the removed Identity product, no longer written). Query the view, never re-write the COALESCE.
- Connection labels (`connectionInfo()` in `routes/connections.ts`) tell apart several logins at one bank: nickname, else all owners on the login, else the item-id tail. `/api/accounts` gives each account its own `connection` label (nickname, else that account's owner) so cards never list everyone on a shared login; the Connections page keeps the login-wide label.
- `src/plaidStatus.ts` caches `/item/get` for 5 min (`?refresh=1` bypasses; sync/unlink/consent invalidate).
- `src/db.ts`: `openDb` + tables + `addColumn` migrations (additive only) + the view. DB is `$DATA_DIR/fin.db`, encrypted
  (ChaCha20, SQLite3MultipleCiphers) when `DB_KEY` (64 hex chars) is set; a plaintext DB is encrypted in place on the
  first start with a key, and a wrong/missing key fails at startup. Tests and `pnpm dev` run without a key. The
  package's `exports` lacks types, hence `src/better-sqlite3-multiple-ciphers.d.ts`; it ships prebuilt binaries, so
  `allowBuilds` disables its node-gyp script.
- Frontend (`web/src`): `App.svelte` routes by path (no router library: `lib/router.svelte.ts`, plain `<a href>` links are intercepted), `/login` renders bare and every other page inside `components/Shell.svelte` (nav rail; top bar + bottom tabs under 820px; global Sync now / Connect bank / sign out). Every page starts with `PageHeader` and uses the same content width (`--page-max`). Shared state in runes modules: `lib/data.svelte.ts` (accounts; `changed()` after any write, `data.version` for pages with their own fetches), `lib/sync.svelte.ts`, `lib/link.svelte.ts` (loads Plaid's script only when Link opens). Tokens and base styles in `app.css`; component styles stay in their `.svelte` file. Icons are `@lucide/svelte`; group icons map in `lib/icons.ts`. Dark theme only.
- Clean URLs: `/`, `/accounts`, `/connections`, `/passkeys`, `/about`, `/login` all serve `dist/web/index.html`; `*.html` 301-redirects. Always link to the clean form. The Accounts selection lives in the hash (`/accounts#<account id>` or `#o:<owner>`).
- `web/` pins TypeScript 6 because `svelte-check` needs TypeScript's JS API, which TypeScript 7 doesn't ship; the server stays on 7. Tests point `WEB_DIR` at a stub build (`test/helpers.ts`).

## Conventions
- Use `api()` (`lib/api.ts`) for JSON requests, `perAccount` (`lib/perAccount.svelte.ts`) for an account card's own fetch, `store` for localStorage, `Dialog.svelte` for modal forms, `byName`/`cmp` for sorting (case-insensitive, numeric-aware), `usd` for money, `latest` for the newest timestamp (all in `lib/`). Server dates go through `src/dates.ts` (`isoDate`, `DAY_MS`). Status shows as `Pill` (icon + word, never color alone).
- Svelte escapes interpolated text; never use `{@html}` with data.
- Don't print or log Plaid tokens, secrets, or account owner names/PII in tool output or logs (log request ids and error codes).
- Keep behavior stable when refactoring. UI changes were checked by screenshotting every page at 390/900/1440px from a seeded DB with headless Chrome over CDP (Playwright's headless shell is in `~/.cache/ms-playwright`); that harness isn't in the repo. The README screenshots come from the same sample data.

## Plaid facts
- Link requests `transactions` (required) and `investments` as `additional_consented_products` (consented at Link, billed only from the first `/investments/*` call, so bank-only Items aren't billed for it; Items linked before 2026-10-23 had it in `required_if_supported_products`, which billed Holdings at link). Holdings and Investment Transactions are separate subscriptions. `products` is an intersection filter, so adding required products hides banks. Plaid rejects a token with no product. Identity is not used (removed 2026-10-24); there is no update-mode Link.
- OAuth banks (Wells Fargo, Amex, Schwab) need `PLAID_REDIRECT_URI=https://<host>/accounts` registered in the Plaid Dashboard; Link resumes on `/accounts` via `resumeOAuth()`.
- Billing is per Item (one login at one institution). The account was approved for full Production access in Oct 2026, so the Free Trial's 10-Item cap no longer applies. Unlink calls `itemRemove` (ends billing) then deletes local rows.
- Brokerage/401(k)/IRA accounts have no register by design (the page shows performance and holdings instead), except investment accounts with a register (`account_view.register`: subtype `cash management`, or `register_override`). `/transactions/sync` never covers investment accounts; `/investments/transactions/get` runs for every investment account (24 months first, then a replaced 30-day window from `inv_activity_synced`; `inv_tx_synced` is unused). That bills Investment Transactions on every Item with an investment account (chosen 2026-11-20, for performance net of contributions).

## Deployment
- Host `user@your-host.example.com` (placeholder: the repo is public; the real host is the one in `~/.ssh/config`, user root, and is not recorded here), stack dir `/opt/stacks/fin`, compose project `fin`, DB bind-mounted from `/opt/stacks/fin/data` (`/data/fin.db` in the container) so the Kopia stack, which backs up `/opt/stacks`, includes it. Don't move it to a named volume: that silently drops it from backups (happened 2026-10-16 to 10-18). URL `https://fin.example.com` (internal, via the shared Caddy docker-proxy on the external `apps` network; no published ports).
- Deploy: rsync the repo (`--delete`, excluding `node_modules data dist .env .git test`), then `FIN_COMMIT=<git rev-parse --short=10 HEAD> docker compose up -d --build` in `/opt/stacks/fin` (the build has no `.git`; the About page shows the commit). `.env` lives only on the VM (mode 600); never copy secrets into the repo.
- Secrets: `.env` on the VM holds `op://<host vault>/fin/PLAID_...` references (one 1Password vault named after the host,
  one item per stack, fields named after the env vars); `fin-entrypoint.sh` resolves them with `op read` before
  exec'ing node, using the read-only service-account token at `/etc/op/token` (uid 1000, mode 400, outside the
  rsync'd stack dir), mounted as the `op_token` compose secret. Families-plan rate limit is 1,000 requests/day.
- **Use one multiplexed SSH connection per deploy** (`-o ControlMaster=auto -o ControlPath=/tmp/sa-%C -o ControlPersist=...`). Bursts of separate connections used to hang: the home router's IPS flags rapid outbound
  port-22 SSH as scanning and blocks it for minutes (ping still works). `~/.ssh/config` now routes the host over
  WireGuard and GitHub over port 443; if SSH hangs again, check the router's blocked flows before the VM. If ssh reports "The agent has no identities", the local SSH key agent needs unlocking; retrying won't help.
- Verify a deploy by hashing `dist/` (server + `dist/web`) inside the container (`docker compose exec -T app`, workdir `/app`; no wget/curl in the image) against a fresh local `pnpm build`. The healthcheck takes ~30s to leave "starting".

## Gotchas
- Auth is passkeys (WebAuthn via `@simplewebauthn/server`) on top of network-level access. While **no passkey exists**, anyone who reaches the app can create the first one; after that, new passkeys need a session or a one-time 24 h invite link. Removing the last passkey is refused for that reason. Passkeys are bound to the hostname (RP id): moving to a new host means re-enrolling, and a passkey made on one of several `HOSTNAMES` works only there. Plaid access tokens are in SQLite (encrypted at rest when `DB_KEY` is set).
- WebAuthn challenges live in memory (5 min); a restart mid-ceremony just means "try again".
- Daily sync runs in-process: run a single instance.
- `signedBalance` avoids `-0` (it formats as "-$0.00").
- TypeScript 7: `baseUrl` is removed; `paths` entries need a leading `./`.
- Node's `dialog` `close` event fires asynchronously, so handlers on it run a tick after the click.
