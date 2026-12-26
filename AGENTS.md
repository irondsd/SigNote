# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Commands

```bash
bun run dev          # Start dev server on port 5000
bun run build        # Production build
bun run lint         # ESLint + TypeScript type check (also separately: lint:code, typecheck)
bun run format       # Prettier format (format:check only reports)
bun run check        # lint + format:check + unit tests: run before opening a PR
bun run test         # Run unit tests (Jest)
bun run test:e2e:prepare # Explicitly download PostgreSQL + Playwright Chromium
bun run test:e2e     # Run all Playwright E2E tests (no Docker required)
bun install          # We use bun as package manager. Everything else is still npm
bun run local:up     # Start local development Postgres on :5434 and MinIO on :9100
bun run local:down   # Stop them again
bun run db:push      # Sync src/db/schema.ts into the LOCAL db (there are no migration files)
bun run db:studio    # Drizzle Studio against the local db
bun run db:push:prod # …the same two against PRODUCTION (reads .env.prod)
bun run db:studio:prod
bun run email        # react-email preview app for the templates in email/
npx playwright test tests/specs/notes.spec.ts  # Run a single test file
npx playwright test --ui  # Run tests with Playwright UI
```

Unit tests use Jest + ts-jest. Test files are co-located at `src/**/__tests__/*.test.ts`. DB-backed unit tests run against an in-process **PGlite** instance (`src/test/db.ts`) with the real schema applied (DDL generated from `src/db/schema.ts` by `src/test/schemaSql.ts`) — this is why the `test` script sets `NODE_OPTIONS=--experimental-vm-modules` (PGlite loads its wasm through a dynamic import).

E2E tests own their database and dev server. Run `bun run test:e2e:prepare` once
(after `bun install`) to download pinned native PostgreSQL binaries and Playwright
Chromium. PostgreSQL is installed in `.cache/e2e/postgres/` with all install
scripts disabled; the prepare command explicitly restores its binary symlinks.
No Docker or preinstalled PostgreSQL is needed. Re-run prepare after changing
Playwright or the PostgreSQL version; use `bun run test:e2e:prepare --with-deps`
on Linux CI if browser OS libraries are missing, then run the suite as a non-root user.
Global setup creates a fresh temporary cluster on an available loopback port,
pushes the real schema into it, and exports its `DATABASE_URL` to Next.js
and all parallel workers. It never uses an incoming `DATABASE_URL` or
`TEST_DATABASE_URL`. Teardown stops the owned processes and deletes test data;
setup failures also clean up. `.env.test` still supplies the app's test settings.

`E2E_WORKERS` sets how many Playwright workers run at once (default 2, or 1 on CI).
It describes the machine, so set it in the environment or in `.env.local`, and
don't raise it on a machine you don't know: too many workers starve each other and
fail tests that are fine.

## Node / npm

`npm` is not on the default PATH (Node is managed via fnm). Always set up the environment before running npm commands:

```bash
eval "$(/opt/homebrew/bin/fnm env --shell zsh)" && npm run dev
```

## Database

Postgres (Supabase in production) via **Drizzle ORM**, using the `postgres` (postgres.js) driver.

- Schema: `src/db/schema.ts` — the single source of truth. Change it, then `bun run db:push`. There are no migration files; a data change (backfill, copy-then-drop) is a one-off script.
- Connection: `src/db/client.ts` — one lazily-created pool, cached on `globalThis` so hot reload doesn't leak pools. The schema is **not** synced on boot; run `db:push` deliberately.
- Local dev: `docker-compose.yml` (`bun run local:up`) — `signote` on :5434 for dev. E2E uses a fresh native PostgreSQL cluster on an automatically selected port.

**Every table has RLS on with no policies (`.enableRLS()` in the schema).** Supabase exposes `public` via PostgREST and grants `anon`/`authenticated` CRUD on every table, and the anon key is meant to be public. This app never uses PostgREST, so rather than writing policies it default-denies: the app connects as the table owner, which RLS exempts. `src/db/__tests__/rls.test.ts` checks every table.

Two things not to do: never add `FORCE ROW LEVEL SECURITY` (the app connects as the table owner, which is exempt — forcing it would default-deny the application itself), and if you add a table, make sure RLS is enabled on it. The Supabase linter will flag it as an ERROR if you forget.

**Supabase connection strings.** The direct endpoint (`db.<ref>.supabase.co`) is IPv6-only without the IPv4 add-on and does not resolve on a typical machine — drizzle-kit reports this as a bare `exit 1`, so confirm the host resolves before running a `:prod` command — every drizzle-kit run prints the host it resolved. Use pooler strings from Dashboard → Connect: **session mode** (`...pooler.supabase.com:5432`) for drizzle-kit, **transaction mode** (`:6543`) for the serverless runtime. Pooler usernames are `postgres.<project-ref>`, not `postgres`, so copy the whole string rather than swapping the host.

**Which database a command hits.** `.env.local` holds the local container URL and is what the app and every bare drizzle-kit command use. `.env.prod` (gitignored, not committed) holds only the production `DATABASE_URL` and is read solely by the `:prod` scripts via `DRIZZLE_ENV=.env.prod`. `drizzle.config.ts` loads the selected file with `override: true` — that matters, because Bun auto-loads `.env.local` and dotenv won't replace an existing variable, so without it `db:push:prod` would silently hit local. Every drizzle-kit run prints the host it resolved. Day to day: `db:push` locally while iterating, `db:push:prod` at release. Read the statements push prints before confirming — a rename or type change can drop data. It also proposes dropping and re-adding the composite primary keys (`*_note_tags`, `rotation_items`) on every run; that's a drizzle-kit 0.31 quirk, not drift.

Conventions worth knowing:

- **Ids are `TEXT`, not `uuid`.** Live data holds two shapes: 24-char hex ids on older rows and UUIDv7 on everything newer. Both are permanent. An unknown id therefore can't raise a cast error — it just matches nothing, so a bad id 404s rather than 400s.
- **The API still exposes `_id`.** `src/db/tier.ts` maps Postgres `id` → `_id` on the way out so no client code had to change. A rename is a deliberate follow-up, not an accident.
- **`updatedAt` auto-bumps only on the auth tables** (`updatedAtAuto()` in the schema). On the note tiers it means "when the content was last saved", so a color/position/pin change must not touch it — it drives both the search sort and the "edited" label.
- **Nothing expires rows on its own.** Postgres has no TTL index, so `src/controllers/cleanup.ts` is the only thing that deletes expired/soft-deleted rows, driven by the daily `/api/service/storage` cron.
- **Search is a weighted `tsvector`.** Generated `search_tsv` columns (title weight A, tier-1 content weight B) with GIN indexes, queried through `buildPrefixTsQuery` in `src/db/tierSearch.ts`, which appends `:*` to every term so incremental typing still matches.

## Architecture

### Where things live

| Folder             | Holds                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/`         | Routes. A page that outgrows one file keeps its cards, steps and hooks beside its `page.tsx`                                              |
| `src/components/`  | UI shared between routes, one folder per component                                                                                        |
| `src/hooks/`       | Queries, mutations and UI behaviour. `hooks/internal/` is the tier machinery the hooks are built from                                     |
| `src/contexts/`    | App-wide client state: `EncryptionContext`, `OtpVaultContext` (split up in `contexts/otpVault/`)                                          |
| `src/lib/`         | Framework-free client code, and code both sides share: crypto, rotation engine, backup format                                             |
| `src/server/`      | tRPC routers, and everything that must never reach the browser: `auth/`, `mail/`, `storage/`, `rotation/`, `vaultExport/`, `vaultImport/` |
| `src/controllers/` | Database operations by domain, called by routers and route handlers                                                                       |
| `src/db/`          | Schema, connection and the tier repository                                                                                                |

**Client code may import only _types_ from `@/server`, `@/db`, `@/controllers` and
`@/config/auth`.** ESLint enforces it: a value import would pull the database client into
the browser bundle. What the client knows about a response comes from the router itself, through
`RouterOutputs` (`src/lib/routerOutputs.ts`) — don't restate or cast a response type.

### Three-Tier Note Security Model

Notes exist in three security tiers, each with its own table, tRPC router, and UI:

| Tier        | tRPC router | Tables                                  | Encryption                                    |
| ----------- | ----------- | --------------------------------------- | --------------------------------------------- |
| 1 – Notes   | `notes`     | `notes` + `note_versions` + `note_tags` | None — plaintext, full-text searchable        |
| 2 – Secrets | `secrets`   | `secret_notes` + versions + tags        | AES-GCM, shared session key derived from MEK  |
| 3 – Seals   | `seals`     | `seal_notes` + versions + tags          | AES-GCM, unique per-note key wrapped with MEK |

The three tiers differ only in their content columns, so all shared behaviour — list/search/paginate, version recording with its compression window and `MAX_VERSIONS` cap, restore, tag replacement — lives once in `src/db/tier.ts` (`makeTierRepo`) and is wired per tier in `src/db/tiers.ts`. Code that sweeps all three iterates `NOTE_TIERS` in `src/db/tierTables.ts`; client code takes the tier names and cached row types from `src/lib/tiers.ts`. Version history is a child table ordered by a `seq` identity column (insertion order, **not** `createdAt` — a restore snapshot carries the displaced head's older save time, so sorting by timestamp breaks restore); tags are a join table with `sort_order`.

### Encryption Key Management

All crypto operations are in `src/lib/crypto.ts` using the Web Crypto API only.

The Master Encryption Key (MEK) is never stored:

- `deviceShare` = PBKDF2(passphrase, salt, 600k iterations) → stored in `sessionStorage`
- `serverShare` = random 32 bytes stored in Postgres (`encryption_profiles`)
- `MEK = deviceShare XOR serverShare` — reconstructed in memory on unlock

`src/contexts/EncryptionContext.tsx` manages MEK lifecycle across the app. Working keys for each tier are derived via HKDF with domain-specific `info` strings.

### Attachments

**A file lives exactly as long as a live note, or a version kept for it, mentions it.** Nothing links or deletes a file by hand:

- Every head and version row carries `file_ids`, the attachments its body mentions. The server reads them out of a Note; for Secrets and Seals the browser sends them with the ciphertext (`fileIds`). `NULL` means unknown, and keeps every file filed under that note until the browser reports it on the next open (`useReportFiles`).
- `reconcileFiles(userId)` in `src/controllers/fileMentions.ts` is the only thing that decides. Whatever changes what notes mention, or whether a note counts, calls it at the end of the same transaction; the daily job repeats it for every account. **A new way to create, change, delete or restore notes must call it too.**
- **The browser makes the id of a file**, encrypts it, and keeps it in the `files` store (`src/lib/sync/files.ts`):
  `unsent`, `uploaded`, or a `copy` of one that was opened. Online it is uploaded at once, otherwise before the note
  that mentions it (`uploads.ts`). Uploading the same id again is safe. Files of replaced keys are never uploaded.
- `file_attachments`: `deleted_at` is the deletion queue (objects go after 24 hours, see `fileCleanup.ts`), `pending_until` how long an unsaved upload waits for its note (7 days), `uploading` a row whose object may not exist yet. The row is written before the object, always, so that no object is ever unknown to the database. `note_id` is one of the notes that use the file, not the only one.
- `src/controllers/__tests__/fileLifecycle.random.test.ts` checks the rule through random sequences of operations; add a new operation to its steps. `bun run audit:files` compares a real bucket with its database, read-only.

### Data Flow

The JSON API is **tRPC** (`@trpc/server` v11). Only auth (NextAuth/SIWE/OAuth redirects, nonce) and binary file up/download remain Next.js route handlers.

- **tRPC routers** (`src/server/routers/`) validate input with Zod and call controllers. `_app.ts` is the root router; `_tier.ts` holds the procedures notes/secrets/seals share (`setColor`/`setTags`/`setMeta`/versions/…), `_meta.ts` the pure pin/expiry/burn mutex, `_errors.ts` the mapping from a service's error codes to tRPC ones. Auth is enforced by `protectedProcedure` (`src/server/trpc.ts`), which reuses `authenticateRequest` from `server/auth/routeAuth.ts`. Fetch handler: `src/app/api/trpc/[trpc]/route.ts`.
- **Controllers** (`src/controllers/`) are the database operations of one domain each; the note-tier routers use the repositories in `src/db/tiers.ts` directly
- **Multi-step operations** — key rotation, vault export, vault import — are modules under `src/server/`, one file per stage (`begin`/`plan`/`staging`/`apply`/`commit`/`cleanup`…). `operation.ts` holds the lock and fence every stage goes through
- **Client** uses two tRPC clients: `trpc` (`@trpc/react-query`, in `lib/trpc.ts`) for the `tags` hooks, and a vanilla `trpcClient` (`lib/trpcClient.ts`) used by the note-tier/version/session/etc. hooks and by the sync engine. Changes to notes, tags and Authenticator records go through an outbox instead, see below. A shared `unauthorizedLink` (`lib/trpcLinks.ts`) does 401→sign-out.
- **Hooks** (`src/hooks/`) wrap TanStack Query v5 — `useNotes`, `useSecrets`, `useSeals` for infinite queries; `useNoteMutations` etc. for mutations
- **Components** consume hooks and render UI; `TiptapEditor` handles rich text input

### Change numbers and the change feed

Devices learn what changed from `sync.pull` (`src/controllers/sync.ts`), which goes by numbers from one
counter per account. A write that skips them is invisible to other devices, and nothing else notices:

- **Changing a note or tag sets `rev = await nextRev(db, userId)`** (`src/db/changes.ts`). `makeTierRepo`
  does it for everything that goes through it. `content_rev` moves with `updatedAt`: title or body only.
- **Physically removing one calls `leaveTombstones`**, or `raiseSyncFloor` for a whole tier or account.
- A new tier mutation takes an optional `op` and goes through `onOwned` in `_tier.ts`, which handles
  repeats and notes that are gone. Add it to `ops.test.ts`, and to the steps of `sync.random.test.ts`.

With an `op`, an edit or deletion may have waited on a device for days. The later of two edits becomes the
note and the other goes into its history; an edit beats a deletion, but never brings back a note that
destroyed itself.

### Unsent changes

Notes are changed on the device first and sent from there, online or not (`src/lib/sync/`, without React):
`outbox` (IndexedDB, one record per note), `queue` (what a new change or an answer does to that record),
`applyPending` (what a list shows meanwhile), `engine` (sending), `client` (the app's one engine).
The same database holds this device's copy of the account: `replica`, filled from the change feed by `pull`,
and read by `localLists` when there is no connection.

- **The query cache holds only what the server said.** `useNoteTier` lays pending changes on top. Don't write
  optimistic values into the cache: they would be shown twice or survive a refusal.
- **So does the copy.** `outbox.update` with the server's answer moves a change into it in one step. A write for
  an account without a `CopyState` is ignored, so that nothing comes back after signing out.
  An answer can come after a page of the feed with something later, and that page does not come again: `rev` and
  `CopyState.upTo` tell. Anything new that writes into the copy has to compare them.
- **Whatever is stored under an account, or sends its changes, names that account** (`assertAccount`): all tabs share
  the cookie, and one of them may still show the account from before.
- **`localLists.ts` must agree with `buildListQuery`** in `src/db/tierSearch.ts`; `localLists.test.ts` compares them.
- **A mutation succeeds once the change is on disk.** Work the server does with a note, such as moving it up a
  tier, first waits for `settleNote`.
- **Restoring a version is an edit** with an old text and `keepReplaced`, so that the text it replaces is always
  recorded; deleting one is a `dropVersion` change. `pendingHistory` shows what a history will look like.
- **Tags go through the same outbox** (`tagQueue`), before the notes that use them. A tag that turns out to exist
  gets the id the server has; `tagAliases` remembers the other one, so look tags up with their aliases applied.
- **A change that was sent is never altered or dropped before its answer**: the server may have applied it.
- An editor passes the `TextSource` its text came from, or an edit made elsewhere is overwritten silently. So does a
  deletion: it does not take a text with it that the user had not seen (`overlooks`).
- **Text of Secrets and Seals is encrypted before it is queued** (`sealed.ts`) and carries the encryption
  generation of its keys. After a key change `supersede` sets it aside as `outdated`; never relabel it. A row
  with `outdated` holds a body of replaced keys. `rescue.ts` has the ways out for blocked texts.
- `convergence.random.test.ts` runs several devices against the real routers and loses requests, answers
  and tabs. Run it after any change here, and keep a seed that failed as a fixed case.

**The Authenticator has a queue of its own** in `src/lib/otp/` (`changes` the rules, `send`, `outbox`, `sync`,
`pending` what the UI shows), because its records have revisions instead of `op`s:

- One `OtpChange` per record. Whether it has arrived shows in the IV of the record's payload; `sent` lists ours.
- If a credential was changed elsewhere, or deleted, ours becomes a new record: no seed is ever dropped. That
  takes the key, as a payload is bound to its record's id. Everything else can be sent from any page.
- Fetch the records and send changes only inside `exclusively`, or a stale list undoes what was just sent.
- Before removing a vault the user did not ask to remove, call `keepOtpKeysForChanges`.
- `send.random.test.ts` is its convergence test.

### Offline use

`plans/offline.md` holds the design and why it is the way it is; read it before touching the service worker, the
persisted query cache, drafts, note mutations or sign-out. `src/docs/15.offline.md` is what users are told.

### State & Rendering

- TanStack Query v5 manages all server state with infinite scroll (30 first page, 10 subsequent)
- Notes content is stored as HTML (Tiptap output); `NoteCard` strips tags for plain-text preview
- `EncryptionContext` provides `mek`, `isUnlocked`, `unlock()`, `lock()`, `setupProfile()` app-wide

### Styling

- Tailwind CSS v4 (no `tailwind.config.ts` — configured inline in `src/styles/globals.css`)
- SCSS Modules for component-level styles (co-located `.module.scss` files)
- CSS variables for color tokens defined in `globals.css`
- shadcn/ui components in `src/components/ui/`
- Every dropdown (menus, pickers, the tag palette) is `src/components/Dropdown` — a trigger plus swappable content. Don't reach for `ui/popover` directly: Radix skips its outside-press dismissal when a click's propagation is stopped (the note modal does this), and `Dropdown` closes on any outside press regardless.

### Auth

SIWE (Sign-In with Ethereum) via NextAuth credentials provider in `src/config/auth.ts`. Sessions use JWT strategy (7-day max age). Wallet address is injected into the session token and available as `session.user.address`.

**The email address lives on `users`, not on an identity.** "One address = one
account" is a constraint _across_ providers, and `auth_identities` is keyed
`(provider, subject)` — it cannot express it. `users.email` carries a unique
index on `lower(email)`; `auth_identities.email` survives only as a record of
what a provider reported, verified or not, and must never be mailed.

One rule governs the column (`src/controllers/userEmail.ts`): **an address
attaches to a user only on proof of control.** A one-time code is proof by
definition; an OIDC provider is proof only when it asserts `email_verified:
true`. So an unverified Google sign-in creates an account with _no_ address
rather than claiming one — and because the claim re-runs on every sign-in, that
account picks the address up by itself once Google verifies it.

`users.email_owner_identity_id` records which identity proved it, and is what
makes the address read-only in the UI ("via Google"). Unlinking that identity
clears the owner but **keeps the address** — removing one sign-in method must
not silently remove a second. Ownership is stored rather than derived so a
provider flipping `email_verified` can't move an address or make it
un-removable behind the user's back.

### Signing in with an emailed code

`CredentialsProvider({ id: 'email-otp' })` in `src/config/auth.ts`. Two steps:
`emailAuth.requestCode` (public tRPC) issues one, then `signIn('email-otp')`
burns it. It creates the account if the address is new, so signing in and
signing up are the same call — which is also why there is no account
enumeration to defend against: the two cases are genuinely identical.

Codes live in `email_sign_in_codes` (`src/controllers/emailSignInCodes.ts`).
The code is **never stored** — the column holds an HMAC peppered with
`NEXTAUTH_SECRET`, six digits being a space a leaked table would give up
instantly. One live code per address, single-use, 10 minutes, five wrong
guesses and it dies. Rate limited per address and per IP; the per-IP cap is
overridable via `EMAIL_CODE_MAX_PER_IP` because the E2E suite drives every
account from loopback.

Every failure mode — wrong, expired, never issued — returns the same thing to
the caller on purpose. Which one it was is only useful to someone guessing.

Attaching an address to an account that already exists (`emailAuth.requestLinkCode`
/ `verifyLink`) runs the same two steps and then calls `claimEmailForUser` with
no owning identity, so a code-proved address stays detachable. Unlike sign-in it
_does_ refuse a taken address before sending anything: the caller is a known
user, so there is nothing to enumerate.

**Reading a code in tests.** With no `RESEND_API_KEY` the mailer prints each
message and, when `MAIL_CAPTURE_PATH` is set, appends it as one JSON line.
`globalSetup` points that at `.mail-capture.jsonl` and `tests/utils/emailInbox.ts`
reads codes back out — the only way to get one, since the server stores a hash
and runs in a process Playwright doesn't share. `tests/specs/email.spec.ts`
covers the flows end to end.

### Brand Assets

The logo is one shape, drawn on a 64px grid, used in two forms:

- `public/images/logo.svg` — the bare amber mark (`#DC7702` = `--primary`). `src/app/icon.svg` is a copy of it.
- `scripts/icons/signote-tile.svg` — the same mark knocked out of a full-bleed amber tile. Every raster web icon is rendered from it.

Never hand-edit the PNGs or `.ico`/`.icns`. Change the source SVG, then regenerate:

```bash
npm run icons:web    # favicon.ico, icon1.png, apple-icon.png, web-app-manifest-*.png
bun run --cwd desktop icon   # desktop/assets/icon.{png,icns,ico} from desktop/assets/icon.svg
```

### Email

Templates live in `email/` (outside `src/`, since the `react-email` preview
server renders them too) and reach `src/` through the `@email/*` alias.
`EmailLayout` is the shell all three share. `email/README.md` has the details.

```bash
bun run email        # react-email preview app on :3001
```

The send path is `src/server/mail/mailer.ts` (Resend transport) and
`src/server/mail/notificationEmails.tsx` (recipient + opt-out + render). **`RESEND_API_KEY`
is optional**: without it each message is summarised to the server console
instead of sent — the template's inputs (code, browser, os, when), never its
rendered body. Who sends what:

| Email        | Fired from                                                                         | Opt-out              |
| ------------ | ---------------------------------------------------------------------------------- | -------------------- |
| Welcome      | `config/auth.ts`, when a user row is created                                       | none — one-time      |
| New sign-in  | `server/auth/routeAuth.ts` / `server/auth/desktopSession.ts`, on a new session row | "New sign-ins"       |
| Sign-in code | `emailAuth.requestCode` / `requestLinkCode`                                        | none — transactional |

The two courtesy emails go out through `after()` and swallow their errors; the
sign-in code throws, because its caller is a sign-in that has to know.

The mark the emails use, `public/images/email/signote-mark-52.png`, is rendered
from `public/images/logo.svg` by `npm run icons:web` — mail clients don't render SVG.

### Path Alias

`@/*` maps to `src/*`.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
