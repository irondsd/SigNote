# Offline use: the plan

**Goal.** SigNote works the same with or without a connection. Whatever you do offline is saved on
the device at once, and reaches the server and your other devices when the connection returns.

**How to use this file.** Work through the phases in order. From Phase 1 on, all of it is
built on one branch and released as one pull request, with one `db:push:prod` just before it is merged.
Tick a step when it is done and tested, and write down here anything that turned out differently. The code is right when the two disagree.

| Phase                                                        | What you get                                                    | Size | Status |
| ------------------------------------------------------------ | --------------------------------------------------------------- | ---- | ------ |
| [0. Safe ground](#phase-0-safe-ground)                       | Offline reading that never wipes itself or misleads; test tools | M    | done   |
| [1. Server protocol](#phase-1-server-protocol)               | Nothing visible: safe retries, conflict detection, change feed  | L    | done   |
| [2. Notes offline](#phase-2-notes-offline)                   | Create, edit, organise and delete Notes offline                 | L    | done   |
| [3. Secrets and Seals offline](#phase-3-secrets-and-seals)   | The same for the encrypted tiers                                | M    | done   |
| [4. Everything on the device](#phase-4-everything-on-device) | Every note readable offline, search, archive, tag filters       | L    | done   |
| [5. Tags offline](#phase-5-tags)                             | Create, rename, recolour and delete tags                        | S    | done   |
| [6. Attachments offline](#phase-6-attachments)               | Open and add files                                              | L    | done   |
| [7. The rest](#phase-7-the-rest)                             | Version history, Authenticator changes                          | M    | done   |
| [8. Desktop app and clean-up](#phase-8-desktop-and-clean-up) | Desktop starts offline; old code paths removed                  | S    | done   |

**What stays online-only, on purpose:** signing in, linking accounts, passkeys, sessions, setting up
encryption, changing the passphrase, changing keys, moving a note up a tier, vault import and export, erasing data. Each of
these is a decision the server has to take part in. Offline they should say so instead of failing.

---

## Where things stand

Measured on 2026-12-25, before Phase 0, against a production build with the service worker running,
unless marked _(code)_, which means read from the source only.

### Reading

- The home page reloads offline and shows its notes, but only those already loaded: 30 of 45 in the
  test. Notes further down, the archive, tag filters and searches exist only if they were opened.
- **A page you have not opened before cannot be loaded offline.** `/archive` and `/secrets` fail with
  the browser's own error page. So does `/?id=…`, a link to a note, even though `/` works, because the
  cache compares the whole URL.
- **The archive claims to be empty** when it simply was not downloaded. The page reads
  `query.isLoading`, which is false for a query that is paused because there is no network.
- **Local data is wiped when the session cannot be checked.** One HTTP 500 from `/api/auth/session`,
  or being offline without a cached session, shows the signed-out page and deletes the offline notes
  and the service worker's caches. `next-auth` returns `null` for any failure, and `SessionCleanup`
  takes that for a sign-out. Harmless while the server has everything; **data loss once unsynced
  changes live on the device.**
- The offline copy is dropped on every release, because its `buster` contains the app version _(code)_.
- After an offline reload `navigator.onLine` was `true` and the banner was missing. This may be
  Playwright's emulation, but the flag is unreliable in real life too (captive portals, dead Wi-Fi).

### Writing

- Every write is tried at once, fails, and is rolled back (`networkMode: 'always'`). The text of a
  create or edit is kept as a draft. Any other change, such as a colour, tag, pin or deletion, is lost.
- **There is no conflict detection on notes.** The last request to arrive wins. That is tolerable while
  devices are seconds apart, not when one of them has been offline for a week.
- Only Seals accept an id made by the browser. Notes, Secrets, tags and files get theirs from the
  server _(code)_.
- Deleted notes are physically removed after about an hour (`cleanup.ts`), so a device that was away
  cannot be told what was deleted _(code)_.

### What we can build on

- **The Authenticator has the pattern already**: browser-made ids, a `revision` checked on every write,
  the current row returned with a conflict (`ConflictCause`), and 30-day tombstones.
- **Every write already takes a per-account lock** (`withAccountLock`), so a per-account change counter
  is safe: numbers become visible in the order they were given out.
- `confirmedQueryState` already separates confirmed rows from pending edits.
- Drafts already handle encryption, account ownership, and the freeze during a key change.
- `fileLifecycle.random.test.ts` is the model for the most important test in this plan.
- All app pages are prerendered and hold no user data, so they can be stored ahead of time.

---

## Design

### In short

```
 UI ──reads──▶ confirmed rows + pending changes laid on top
  │
  └─writes──▶ outbox (IndexedDB) ──push──▶ existing tRPC procedures ──▶ Postgres
                                                                          │
              confirmed rows ◀──pull── sync.pull(cursor) ◀── change counter
```

1. **One way to write, online or offline.** Every change goes into the outbox first and is then sent
   straight away if possible. There is no separate offline mode, so the existing E2E suite exercises
   the same path that offline use depends on.
2. **Confirmed data and pending changes stay apart.** What is on screen is
   `applyPending(confirmed, pending)`, a pure function. A refetch can then never erase a change that
   has not been sent, and undoing a refused change means dropping it from the list.
3. **The server decides.** Devices send what the user did and what it was based on. They never merge
   among themselves.

### Why not an existing sync library

Bodies are ciphertext to the server, so it cannot merge them, and CRDTs would need all their history
encrypted and re-encrypted at each key change. We also have rules no library knows: version history,
attachment reconciliation, the encryption generation. What remains is a queue and a change feed for a
handful of record types. TanStack Query's own persisted mutations were considered too: they have no
conflict handling, no coalescing, and store the entire cache as one string.

### The outbox

A new IndexedDB database, `signote-sync`, with real object stores. (`idb-keyval` allows one store per
database; use the small `idb` package.) As
designed, one entry; `src/lib/sync/types.ts` is what came of it:

```ts
type PendingOp = {
  id: string; // UUIDv7; the server uses it to recognise a retry
  userId: string;
  tier: Tier;
  noteId: string;
  kind:
    | 'create'
    | 'content'
    | 'delete'
    | 'restore'
    | 'archived'
    | 'snooze'
    | 'color'
    | 'pattern'
    | 'tags'
    | 'position'
    | 'meta';
  payload: unknown; // ciphertext for Secret and Seal bodies, never plaintext
  baseContentRev: number | null; // what a content change or deletion was based on
  editedAt: string;
  generation: number; // the encryption generation the payload belongs to
  state: 'queued' | 'sending' | 'needs-user';
  attempts: number;
};
```

- **Order** is kept per note. A stuck note does not hold up the others.
- **Coalescing**: a new edit replaces a queued one for the same note and keeps the older base. A note
  created and deleted before it was ever sent disappears. An entry that has been sent, even without an
  answer, is never altered or dropped, because the server may have applied it.
- **Sending** happens in one tab at a time (Web Locks), on start, on reconnect, on focus, after each
  change, and on a timer with backoff. Other tabs follow through a `BroadcastChannel`. No Background
  Sync: Safari lacks it, and the service worker should not write on the user's behalf.
- **The draft is cleared only once the outbox entry is on disk.** Drafts keep covering text that has
  not been saved.

What happens on failure:

| Answer                                      | What we do                                                              |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| No answer, 5xx, 429, `ROTATION_IN_PROGRESS` | Keep it, try again later                                                |
| 401                                         | Stop. Keep everything until the same account signs in again             |
| `GENERATION_MISMATCH`                       | Reconcile first; see [key changes](#phase-3-secrets-and-seals)          |
| Refused for good (too long, not allowed, …) | `needs-user`: show it with its text and offer to retry, copy or discard |

### Ids

The browser makes every id (UUIDv7), as it does for Seals today. Replacing temporary ids later is not
an option: a Secret's ciphertext contains the ids of its files, and a Seal's encryption is bound to
the Seal's id. `temp-` ids go away.

### Change numbers

- `encryption_states.change_seq`: a counter per account, raised under the lock every write holds.
- `rev` on each note and tag: the counter's value at its last change of any kind.
- `content_rev` on each note: the same, for title and body only. This is what conflicts are judged by,
  so recolouring a note on one device never conflicts with editing it on another.
- `updatedAt` keeps its meaning: when the content was last saved.

### Conflicts

- **Metadata** (colour, pin, archive, tags, position, …): the last to arrive wins, field by field. The
  procedures already change one thing at a time.
- **Title and body**: if the note's `content_rev` is still the one the edit was based on, it is simply
  saved. Otherwise both texts are kept: **the one edited later becomes the note, the other goes into
  its version history**, outside the five-minute compression, and the user is told, with a link to
  compare. `editedAt` is never allowed to be later than the server's clock.
- **Edited here, deleted there** (either way round): the edit wins and the note comes back.
- **Except self-destruct.** A note that expired or burned stays gone, edits included. That is a promise.

This works the same for ciphertext, because nothing has to be read to apply it. Combining both texts
into one is not planned; for Secrets and Seals only the browser could do it.

### Retries

A request can succeed and its answer get lost. The server therefore records each applied `op.id` in
`sync_receipts`, in the same transaction, and answers a repeat with the recorded outcome. Without this
a retried edit would look like a conflict with itself.

### The change feed

`sync.pull({ cursor })` returns every note and tag with `rev > cursor`, plus tombstones, page by page.

- `sync_tombstones` holds `(user_id, kind, id, rev)` and nothing of the content, so deleted text is
  still gone after an hour. Kept for 90 days.
- `encryption_states.sync_floor`: a device whose cursor is below it starts over with a full download.
  Raised when old tombstones are removed, by erasing and by changing keys. Vault import and merging
  accounts only add or replace rows, so they give those a new `rev` instead.

### What is stored on the device

Same rule as today: Notes and all titles in plaintext, Secret and Seal bodies only as ciphertext, no
key unless the user chose "Unlock without a network". New is the amount: everything instead of the
last pages seen (Phase 4). The device also has to keep the promises the server makes, and delete
expired, burned and deleted notes itself.

---

## Phases

### Phase 0: safe ground

No unsynced data may live on the device before 0.2 is done.

- [x] **0.0** `E2E_WORKERS` sets the number of Playwright workers (default 2, 1 on CI).
- [x] **0.1 Test tools.** `tests/utils/offline.ts` starts with a controlling service worker, goes
      offline and online, loses a request, or loses only the answer. `tests/specs/offline.spec.ts` uses it.
- [x] **0.2 Not reaching the server is not signing out.** `next-auth` reports "no session" for any
      failure, so `SteadySession` asks the server itself and keeps the known session until it is told
      otherwise. Only that answer deletes local data. The service worker answers a 5xx for
      `/api/auth/session` from its cache, as it does for no answer at all.
- [x] **0.3 Every page opens offline.** `next.config.ts` lists all app pages, and the service worker
      stores them when it installs. They are looked up by path, so `/?id=…` works. While online, pages
      still come from the network; the copy also steps in after 3 seconds or a 5xx.
- [x] **0.4 Say "not downloaded", not "empty".** `useAvailability` tells "none" from "not here" and
      `NotAvailable` says so: lists, tags, search, profile, sessions, passkeys, notifications. The
      encryption context has a phase `unavailable`, because Secrets used to offer to set up encryption
      that already existed.
- [x] **0.5 Keep the offline copy across releases.** `QUERY_DATA_VERSION` in `QueryPersister` replaces
      the app version. Raise it when the shape of cached data changes.
- [x] **0.6 Know whether we are online.** `lib/connectivity.ts`: "offline" is taken from the browser,
      "online" only from an answer by `/api/online`. It asks at the start, after a request got no answer,
      and with growing pauses while offline. Banner, queries, session and Authenticator use it.

**What turned out differently**

- `navigator.onLine` being `true` after an offline reload was Playwright's emulation: it reports a
  short "online" while a new page loads. The app no longer depends on it.
- **Serwist reloaded the page each time the connection returned** (`reloadOnOnline`, on by default). In
  Phase 2 that would have interrupted sending, and it already locked an open vault and dropped a
  half-typed note. It is off now.
- Mutations without a `networkMode` waited silently for a connection, their button spinning, and were
  sent later. They now fail at once like the others, until the outbox takes over.
- Following a link offline works without a reload only if the router has fetched that page before.
  Otherwise the page loads as a document, which works but forgets the unlocked vault. The archives, tags
  and search are therefore fetched when idle. What Next has fetched expires, so 3.2 must not rely on it.
- Signing out while offline does nothing, because the server has to end the session. Phase 7 decides
  what it should do.

**Tests.** Unit: `AuthSessionProvider`, `connectivity`, `QueryPersister`, `useAvailability`. E2E:
`offline.spec.ts`, with `service-worker-cache.spec.ts` for a real sign-out removing everything.

### Phase 1: server protocol

Nothing changes for the user. Every new field is optional, and leaving it out means today's behaviour,
because installed apps keep running old code for a while. Schema changes only add.

- [x] **1.1 Change numbers.** `change_seq`, `rev`, `content_rev`, raised in `makeTierRepo`, promotions,
      tags and account merging. Tag deletion does not touch the notes: unknown tag ids are ignored.
- [x] **1.2 Browser-made ids** for Notes, Secrets and tags. Reusing an id is a conflict. `tags.id` is
      unique across all accounts, so a clash there must not reveal that someone else has it. A tag whose
      name exists returns the existing tag, with its id.
- [x] **1.3 Receipts.** Optional `op: { id, editedAt, baseContentRev }` on every tier mutation, handled
      once in `_tier.ts`.
- [x] **1.4 Conflict rule** as above, for content and deletion. Tells the client which side won.
- [x] **1.5 Late arrivals.** `setSnooze` refuses a date in the past, which a queued snooze easily is by
      the time it arrives: with an `op`, accept it as a snooze that has ended. A change to a note that
      is gone answers "gone", not an error.
- [x] **1.6 Tombstones and `sync.pull`**, including `sync_floor`. Add `sync.` to
      `ROTATION_SENSITIVE_PROCEDURES` in `sw.ts`, so that it is never answered from a cache.
      New tables need `.enableRLS()`.

**Tests.** Unit, on PGlite: each rule by itself; old clients behave as before; a repeat of every
mutation changes nothing; `reconcileFiles` still runs wherever it has to (add the new operations to
`fileLifecycle.random.test.ts`). Most important, **a test that runs every way to change a note and
requires `rev` to have moved**. A write that forgets it would be invisible to other devices, and
nothing else would notice. E2E: the existing suite, unchanged.

**Release.** `bun run db:push:prod` first, then deploy.

**What turned out differently, and what Phase 2 needs to know**

- **What a call with `op` answers**: `{ outcome, reason, versionId, note }`, see `OpAnswer` in `_tier.ts`.
  `applied`, `won` or `lost` (`versionId` is the other text), or `gone`. The TypeScript types are still
  those of calls without `op`; the new sender needs its own.
- **`baseContentRev` is required for edits and deletions**, and not asked for elsewhere. A second edit made
  before the first was answered therefore waits for that answer, and takes its `contentRev` as its base.
- **`updatedAt` becomes the time of the edit, not of its arrival.** Otherwise an edit from Monday that
  arrives on Friday would beat one from Wednesday that arrives on Saturday.
- **An edit can find its note already removed**, an hour after the deletion. The server only has the edit,
  not the colour, tags or key. It answers `gone` with a `reason`, and after `deleted` the device creates the
  note again from its own copy, under the same id. After `expired` or `moved` the server refuses that too.
  `unknown` means erased or forgotten; Phase 2 decides what to do then. A timer that was set on the
  note is not part of `create` and has to be set again.
- **A tag id that cannot be had is replaced, not refused**: a refusal would say that someone has it. The
  device has to accept a different id anyway, for a name that exists.
- Attachment bookkeeping (`file_ids`) moves no number, because no device shows it.
- Rows from before this phase all have `rev` 0, so a cursor names a row and not just a number.

**Tests.** `ops.test.ts` lists the mutations from the routers themselves, so a new one without a case
fails. `sync.random.test.ts` has devices follow the feed through random changes and compares them with
a full download; `src/test/device.ts` is that device.

### Phase 2: Notes offline

The first phase the user notices, and the one that answers the original request.

- [x] **2.1 The engine**, in `src/lib/sync/` without React: `outbox`, `queue`, `applyPending`,
      `classifyFailure`, `transport`, `engine`.
- [x] **2.2 Notes through the outbox**: create and edit, then colour, pattern, tags, pin, archive,
      snooze, self-destruct, order, delete and undo. `useNoteTier` lays pending changes over its rows.
      `useTierMutations` loses its snapshot and rollback code for Notes.
- [x] **2.3 Show it.** A quiet mark on notes waiting to be sent; the banner counts them ("Offline – 3
      changes waiting"); a list of the ones that need attention; the notice after a conflict.
- [x] **2.4 Protect it.** Signing out with unsent changes asks: send, discard, or stay. After an expired
      session they wait for the same account. Switching accounts never sends one account's changes as
      another. Ask for persistent storage (`requestPersistentStorage` exists), and report a full disk
      instead of claiming that something was saved.
- [x] **2.5 Things now done offline** that were skipped so far: waking a returned note on opening
      (`useNoteModalMeta`), and burn after reading, which hides the note at once.

**Tests**

- Unit: coalescing and `applyPending` as tables of cases; the outbox on `fake-indexeddb`, including two
  tabs, a crash between any two steps, and an account switch.
- **The convergence test**, `src/lib/sync/__tests__/convergence.random.test.ts`: two or three simulated
  devices with the real engine, against the real routers on PGlite. Random actions, random loss of
  requests and answers, restarts, clock differences. At the end all devices show the same, and **every
  text anybody saved is in a note, in its history, or in the list needing attention**, unless the note
  was deleted or self-destructed. A failing seed is printed and kept as a fixed case.
- E2E in `offline-changes.spec.ts`: create, close and reopen offline, reconnect, find it on the server; edit
  the same note on two devices; delete here while editing there; an answer that gets lost does not
  create a second note; sign out with unsent changes.
- **These specs change on purpose:** `save-failure`, `optimistic` and `draft` expect a 500 to roll the
  note back. It will stay, marked as waiting. Change them in the same pull request and say why.

**What turned out differently**

- **One record per note** instead of one per change: the last confirmed copy of the note and its changes
  in order. Everything that belongs together is written at once, so no crash can tear it apart.
- **`queued`, `sent` or `blocked`.** `sent` stays until there is an answer, over restarts too. `blocked`
  is what the plan calls `needs-user`.
- **An edit names what it was based on**: a `contentRev`, or an earlier change that has not been answered
  yet. Only an edit made on top of a queued one replaces it. Two tabs therefore both get their text sent.
- **No clock offset on the device.** Each change says when it was made and when it was sent, both by the
  device's clock, and the server puts the difference on its own.
- **Each change names its account**, and the server refuses it for any other (`ACCOUNT_MISMATCH`). Cookies
  are shared between tabs, so checking on the device alone would leave a gap.
- **Changes are sent one after the other over all notes**, in the order they were made. That is slower than
  one queue per note, but the lists look the same on the way. A blocked note does not hold up the rest.
- **The query cache holds only what the server said.** Pending changes are laid on top when a list is
  read. A filtered or searched list shows a changed note only as far as the device can tell; the list is
  fetched again when all is sent.
- **`unknown` and `moved` wait for the user.** An edit of a note that was erased may be the only copy, but
  recreating it by itself would undo the erasing. It is offered as a new note.
- Version history, promotion and restoring a version first wait until the note's changes are sent.

**Still open**

- Merging accounts does not look for unsent changes of the account that disappears. See Phase 8.
- Two more points were settled later: files go with their note however long it waits (6.2), and the vault export
  sends first and says what is missing.

### Phase 3: Secrets and Seals

- [x] **3.1 Metadata and deletion.** No key needed, so the same as for Notes, with the vault locked too.
- [x] **3.2 Content.** Encrypted first (`src/lib/sync/sealed.ts`), then queued. After an offline reload that
      is possible only with "Unlock without a network" on; otherwise the unlock dialog says so. A Seal is
      created in one write.
- [x] **3.3 Key changes.** Queued ciphertext is useless once the key it was made with is replaced. The
      wizard on _this_ device sends everything first and does not start otherwise. On _another_ device the
      outbox stays, and `supersede` sets aside what was encrypted with the old keys.

**Tests.** `convergence.random.test.ts` runs with Notes and with Secrets, whose keys are replaced now and
then: no text of an earlier generation may arrive at the server. `keyChange`, `sealed` and `rescue` have the
rules by themselves. E2E: `offline-sealed.spec.ts`. `save-failure` and `optimistic` changed on purpose: a
Secret or Seal the server failed to save stays and waits, like a Note.

**What turned out differently**

- **Two devices that both give an empty Seal its key** now choose the same one: the first key is derived
  from the vault's key and the Seal's id (`mintFirstSealKey`), and a Seal gets it when it is created.
- **A queue knows its generation**, and so does the text of an editor (`AddInput.generation`). What does not
  match is `blocked` as `outdated`, never sent. The engine checks once more right before sending, because
  the number can change in between.
- **Outdated texts can be opened with the old passphrase** if this device had what goes with it, that is,
  with "Unlock without a network" on. It is kept (`oldKeys`) only as long as there is such a text. The
  session usually ends with the key change, so the end of a session leaves it alone too as long as there
  are unsent changes to Secrets or Seals. Without it the change is listed by title until it is discarded.
- **An edit follows its Note to the Secrets** after asking for the passphrase, and an edit of a Secret that
  became a Seal can stay as a Secret of its own.
- What an erased note leaves behind is saved again under the same id, not as a new note.

**Known limit.** Erasing the encryption profile and setting up a new one does not change the generation. If
another device still has unsent Secrets of the erased vault, they arrive and nobody can read them.

### Phase 4: everything on device

- [x] **4.1 Local store.** `signote-sync` has `notes`, `tags` and `copies` (cursor and state). Filled by
      `sync.pull` when idle and kept current after start, focus, reconnect and sending (`replica.ts`,
      `pull.ts`). One record per note, instead of one string for the entire cache.
- [x] **4.2 Lists from the local store**: active, archived, tags, in the order of `buildListQuery`,
      including snoozed notes that are due (`localLists.ts`).
- [x] **4.3 Search offline**: titles of all tiers and text of Notes, by the beginning of words, titles
      first. Online search stays with Postgres. Results differ slightly: Postgres also matches
      word forms ("running" finds "run").
- [x] **4.4 Clean up locally**: expired, burned and deleted notes, by the device's own clock.
- [x] **4.5 A setting** under Security to keep only recent notes on this device, and the space used.
- [x] **4.6 Remove what it replaces**: note lists in `QueryPersister`, and `notes.` responses in the
      service worker's cache, which were a second copy nobody looked after.

**Tests.** Unit: `localLists` runs one set of notes and filters through Postgres and the device and wants
the same order; `replica` interrupts the feed anywhere, with a cursor below the floor too; the convergence
test now follows the real feed and compares every device with the server. E2E in `offline.spec.ts`.

**What turned out differently**

- **The device is a second server, not the source of the lists.** Online a list is still asked of the
  server; it only starts with what the device has (`startWithLocalPage`). Offline the same query is answered
  from the copy. Everything above it stayed as it was, and no flag was needed.
- **The copy holds only what the server said**, like the query cache. An answer moves a change from the
  outbox into the copy in one transaction (`outbox.update(…, answer)`), or the change would be nowhere for a
  moment.
- **A page of the feed can be overtaken** by an answer or a deletion while it is on its way. The copy has a
  version, and a page asked for under an earlier one is asked for again.
- **An incomplete copy shows what it has but never says that there is nothing.** The same goes for a device
  that keeps only recent notes.
- After a key change, the whole copy is dropped and fetched again.

### Phase 5: tags

- [x] **5.1** Create, rename, recolour and delete through the outbox, with an `op` as the tiers have. Tag changes go before the notes that
      use them: `getOwnedTagIds` silently drops unknown ids, so the wrong order would lose tags.
- [x] **5.2** The same tag created on two devices becomes one. The server returns the existing one, and the
      device replaces its own id in stored notes and in queued changes.

**Tests.** Add tags to the convergence test. E2E: a new tag on a new note, both made offline.

**What turned out differently**

- **An id that lost stays known** (`tagAliases`). Notes, queued changes and open pages can still name it, so
  it is translated when read instead of being hunted down everywhere.
- A tag the server refuses, for example a name that was taken meanwhile, is dropped with a notice. Nobody
  has to decide about a tag.

### Phase 6: attachments

- [x] **6.1 Open offline.** Keep opened files, still encrypted as downloaded, in their own store with a
      size limit, oldest out first. Key changes remove them. Not in the service worker's cache: the
      reasons in `sw.ts` still hold.
- [x] **6.2 Add offline.** Browser-made file ids, accepted by the upload route and safe to repeat. The
      file is stored encrypted and sent before the note that mentions it.
- [x] **6.3 Limits.** Size and type are checked when adding. A full quota only shows when sending: the
      note then waits as `needs-user` with a clear explanation.

**Tests.** Unit: extend `fileLifecycle.random.test.ts` with repeated uploads and uploads whose note
comes late. E2E: add an image offline in each tier, reload, reconnect, open it on another device.
`rotation-files` specs.

**What turned out differently**

- **Online a file is still uploaded when it is added**, not when the note is saved, as before. Only without a
  connection, or when that fails, it waits and goes with its note. A note never leaves before its files.
- **An uploaded file waits 7 days for its note** on the server. If the note comes later the device uploads the
  file again under the same id, so it keeps every file until its note has arrived.
- **Files that go with outdated texts** are encrypted anew, under new ids, when the text is rescued.

### Phase 7: the rest

- [x] **7.1 Version history.** Keep what has been opened, plus the versions of recently edited notes.
      Restoring is a content change with an old text, so it needs nothing new.
- [x] **7.2 Authenticator.** Queue changes with the `revision` it already has, replacing the "changes need
      a connection" state. The test `offline keeps codes but disables writes` changes on purpose.
- [x] **7.3 Moving a note up a tier** says that it needs a connection: all versions and files would have to be on
      the device. Build it only if someone misses it.

- [x] **7.4 Signing out offline.** It says that it needs a connection, and leaves everything in place.
      Clearing the device at once would leave a session open that nobody can end.

**What turned out differently**

- **Restoring did need something new**: the server normally combines saves within five minutes into one version,
  so a restored text could have replaced the one before it without a trace. `keepReplaced` prevents that.
- **Histories are fetched ahead** for the 20 notes edited last, up to a limited size, and otherwise when opened.
- **The Authenticator keeps both** when two devices changed the same credential, where notes have a history for
  it. Losing a seed can lock someone out of an account; an extra card can be deleted.
- **Looks and order merge field by field**, and a list that was put into a new order goes as one request.
- **Changes wait outside the vault**, which is removed when a session ends. If the keys are replaced meanwhile, the
  old Authenticator key is kept as long as a waiting change needs it, and the change is encrypted anew after the
  device was set up again. With biometrics that takes a tap.

### Phase 8: desktop and clean-up

- [x] **8.1** The desktop app starts offline.
- [x] **8.2** Remove flags, `temp-` ids, `stableKeyStore`, `tierWriteQueue`, `confirmedQueryState` and
      whatever else is no longer called.
- [x] **8.3** Count conflicts and changes that wait for a decision: `sync_conflict` and `sync_blocked` in the
      analytics, with tier and outcome only.

**What turned out differently**

- The desktop shell removed its service worker on every start, and the page unregistered it again. Without both it
  opens offline like the installed web app. Only a first start without a network still shows the shell's own page.
  Shells up to 0.3.1 go on removing the worker, so the change needs a new desktop release.

**Still open**

- After some weeks, look at the counts and decide whether combining two texts is worth building.
- **Accounts that are merged while another device has unsent changes of the one that disappears.** They stay on
  that device but are not offered to the remaining account: the server keeps no record of which account went where.
  The docs on linking accounts say to open the other devices first.

---

## Cases that are easy to miss

- **A Note is moved to Secrets on one device while another has an unsent edit of it.** The edit is
  plaintext and must not be sent to a Secret. It waits until the vault is open, is encrypted, and is
  then sent as an edit of the Secret.
- **An old app version is still open** in another tab after an update. It writes without `op`, straight to
  the server. That has to stay correct, and the new tab learns of it through the feed.
- **Two tabs edit the same note offline.** The outbox is shared, but each tab has its own base. The
  second save must not silently replace the first.
- **The device's clock is wrong.** Judge `editedAt` by the offset to the server's clock, as the
  Authenticator does.
- **The browser deletes its storage.** Safari does so after a week without a visit unless the app is
  installed. Unsent changes are then gone. Say so in the docs, and suggest installing.
- **Accounts are merged while a device holds unsent changes of the one that disappears.** They need to
  be offered to the remaining account, not dropped.

## Regression rules

1. `bun run check` before every pull request, plus the specs that touch the change.
2. The full E2E suite before merging anything from Phase 1 on. Two workers on the small machine, more
   where `E2E_WORKERS` allows. Don't raise it to save time: starved workers fail tests that are fine.
3. A test may change only if the behaviour changes on purpose. This file names those tests; if another
   one breaks, the code is wrong.
4. Prefer unit tests for rules and combinations, E2E for the few paths a user would notice. Every offline
   spec needs the service worker and is slow.
5. A bug found by the convergence test gets a fixed case with its seed.
6. Update the public docs with the phase that makes them wrong: `9.file-uploads.md` (never served
   offline), `13.authenticator.md`, `10.encryption.md`, `11.threat-model.md` and `14.key-rotation.md`.

## Decisions

Recommended answers are what the plan assumes. 1 and 2 were agreed before Phase 1, as the server is
built around them.

| #   | Question                                  | Recommended                                                                 | Decided |
| --- | ----------------------------------------- | --------------------------------------------------------------------------- | ------- |
| 1   | The same note is edited on two devices    | The later edit is the note, the other goes to its history, with a notice    | Yes     |
| 2   | Edited on one device, deleted on another  | The edit wins, except for notes that self-destructed                        | Yes     |
| 3   | Keep all notes on every device?           | Yes, with a setting to keep only recent ones                                |         |
| 4   | Secrets and Seals after an offline reload | Need "Unlock without a network", which stays off until the user turns it on |         |
| 5   | Which attachments to keep for offline     | Those opened on this device, up to a size limit                             |         |
