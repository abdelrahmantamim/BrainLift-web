# Offline study and multi-device sync

This document is the specification for BrainLift's offline-first behaviour on
the web: what is stored on the device, how it reaches the server, how edits
from several devices are merged, and what happens when they cannot be merged
automatically. The server implementation lives in `server/sync/`, the browser
implementation in `web/src/sync/`.

## 1. Guarantees

1. **Study works offline.** Flashcard decks, cards, quizzes and their review
   schedules are stored on the device. Studying, taking a quiz, creating and
   editing decks and quizzes all work with no connection, including behind a
   captive portal or "connected but dead" Wi-Fi (a request that fails or times
   out is treated exactly like being offline).
2. **Nothing typed is lost.** Every change is written to durable storage on the
   device *before* the screen updates. Closing or crashing the tab cannot lose
   it.
3. **Sync is automatic.** There is no sync button. Changes are sent in the
   background and other devices' changes are fetched in the background.
4. **No silent overwrites.** Edits that do not collide are merged without
   asking. Edits that collide, or that cannot be merged with confidence, keep
   **every device's copy** and ask the student to choose inside the section
   where the item lives.
5. **Exactly once.** A change that is sent twice (lost response, retry, two
   tabs) is applied once.
6. **Accounts are isolated.** One student's cached or unsent data is never
   shown to, or sent as, another student on the same browser.

## 2. Architecture

```
 browser (per signed-in user)                      server
 ┌──────────────────────────────────┐             ┌───────────────────────────┐
 │ IndexedDB  brainlift-u-<userId>  │   push ops  │ POST /api/sync/push       │
 │  entities  server copy + local   │ ──────────▶ │  merge core (pure)        │
 │  outbox    ordered pending ops   │             │  + PostgreSQL store       │
 │  conflicts open conflicts        │ ◀────────── │ GET  /api/sync/pull       │
 │  attention ops the server refused│   changes   │  per-user version counter │
 │  drafts    UI state / half-typed │             │  sync_trash, sync_history │
 │  uploads   queued file blobs     │             │  sync_conflicts, sync_ops │
 └──────────────────────────────────┘             └───────────────────────────┘
```

* The **entities** store holds, per item, the last server copy and the local
  view (server copy with this device's pending operations applied on top).
* A local change writes the operation to the **outbox** and updates the local
  view **in one IndexedDB transaction**. The UI reads only the local view.
* The sync loop pushes the outbox in order, then pulls changes newer than its
  cursor, then rebuilds each local view from the new server copy plus whatever
  is still in the outbox.
* Only one tab syncs at a time (Web Locks, with a timed lease fallback). Tabs
  tell each other about changes over a `BroadcastChannel`.

Sync runs when a change is made (debounced), when the browser reports it is
back online, when a tab becomes visible, and on a timer. Failed attempts back
off exponentially with jitter (1 s → 60 s) and reset on the next success.

## 3. What is synced

| Entity | Fields (`data`) | Server table |
|---|---|---|
| `deck` | `name`, `category`, `tags[]`, `language`, `fileId`, `fileName`, `createdAt`, `lastReviewed` | `flashcard_decks` |
| `card` | `deckId`, `question`, `answer`, `citation`, `position`, `easeFactor`, `interval`, `repetitions`, `nextDue`, `lastReviewed`, `createdAt` | `flashcards` |
| `quiz` | `title`, `description`, `questions[]`, `tags[]`, `category`, `difficulty`, `sourceType`, `createdAt`, `stats` (read-only) | `quizzes` |

A quiz question is `{ id, question, options[], correctAnswer, explanation }`.
Question ids are stable strings. A question stored without an id (or repeating
an id already used in the same quiz) is given its 1-based position in the list
as its id — the id the REST scoring code already assumes for such questions —
every time the quiz is read, so the id is the same on every device.

`stats` is `{ attempts, bestScore, lastAttempt }`, computed from
`quiz_attempts`. A device cannot write it; recording an attempt gives the quiz
a new version so the new stats reach every device.

All ids are lowercase UUIDs; all timestamps are ISO-8601 in UTC with
milliseconds (`2026-01-01T10:00:00.000Z`).

Three kinds of **events** are also sent through the same outbox. Events are
append-only and can never conflict:

| Event | Meaning |
|---|---|
| `review` | One flashcard was rated. Carries the rating, the time, and the schedule computed from it. |
| `flashcard_session` | A study session was completed. Awards XP once per `completionId`. |
| `quiz_attempt` | A quiz was finished. Recorded once per attempt id; awards XP once. |

Every item is identified by a UUID generated on the device that created it, so
items created offline never need renumbering.

## 4. Protocol

### 4.1 Operations

```jsonc
{
  "opId": "uuid",          // generated once, when the student makes the change
  "kind": "put" | "patch" | "delete" | "review" | "flashcard_session" | "quiz_attempt" | "resolve",
  "entity": "deck" | "card" | "quiz",   // put / patch / delete
  "id": "uuid",                         // the item (or the event's own id)
  "patch": { "field": "new value" },    // put: every field; patch: changed fields
  "base":  { "field": "value this device saw before the change" },
  "at": "2026-01-01T10:00:00.000Z"      // device clock, informational except for reviews
}
```

`base` is what makes a three-way merge possible without the server keeping
every old version: for each changed field the device says what it started
from.

* `patch` — `base` has the same keys as `patch`.
* `delete` — `base` has every content field of the item. For a deck it also
  has `cards`: a map of card id → `{ question, answer }` for every card the
  device saw in the deck.
* `put` — no `base`. `patch` holds the whole item.
* `resolve` — `{ opId, kind, conflictId, choice }`, see §6.3.
* `review` — `{ opId, kind, id: <card id>, quality: 0–5, at: <when it was
  reviewed>, schedule: { easeFactor, interval, repetitions, nextDue } }`.
* `flashcard_session` — `{ opId, kind, id: <completion id>, deckId, cardIds[],
  correctAnswers, startTime, endTime }`.
* `quiz_attempt` — `{ opId, kind, id: <attempt id>, quizId, score,
  totalQuestions, answers[], timeSpent, startTime?, endTime? }`. The server
  recomputes the score from the stored questions.

A field a device may not set (`stats`, a schedule field in a `patch`, a fixed
field after creation, anything unknown) is ignored, not an error.

### 4.2 Push

`POST /api/sync/push` with `{ deviceId, deviceLabel, ops }` (at most 100 ops,
applied in order). Response:
`{ results: [{ opId, status, record?, records?, conflict?, error?, originalStatus?, conflictId? }] }`,
one result per op, in the order sent.

| `status` | Meaning | What the device does |
|---|---|---|
| `applied` | Applied; nobody else had changed the item. | Remove from outbox. |
| `merged` | Applied, but what is stored is not exactly what the device sent: its tags or quiz questions were combined with another device's, its review was logged but a later review keeps the schedule, or its tags/ordering were kept on a deleted copy. | Remove from outbox; take the stored copy from `record` / the next pull. |
| `noop` | Nothing to do (already equal, or a conflict already resolved). | Remove from outbox. |
| `duplicate` | This `opId` was processed before. `originalStatus` is the status it got then (with `error` or `conflictId` if it had one); the item itself is not repeated — it arrives by pull. | Act on `originalStatus`: `rejected` → attention store, anything else → remove from outbox. |
| `conflict` | Not applied. The device's copy was stored as a candidate (§6). | Remove from outbox; show "to review". |
| `rejected` | Permanently invalid. `error.code` says why: `VALIDATION` (malformed op), `FORBIDDEN` (the id belongs to another account — nothing about it is revealed), `NOT_FOUND` (a patch, review or event for something that never existed, or an event for a deck/quiz that has been deleted), `INVALID` (the database refused the value), or the code of the session/attempt service (e.g. `CARDS_NOT_IN_DECK`, `ATTEMPT_ID_CONFLICT`). | Move to the **attention** store; never dropped. |

`record` is the op's item as it is stored now (`{ entity, id, version,
deleted, data }`, the same shape a pull returns). When one op changed more
than one item — deleting a deck trashes its cards, an edit under a deleted deck
restores the deck and its cards, "keep all" creates items — `records` lists
every changed item. A device replaces its copy of an item only with a
**higher** `version`, wherever the copy came from (a result or a pull).

`conflict` is the open conflict (§6.1) that the op created, joined or — for a
`resolve` naming a copy that no longer exists — left open.

One bad op never fails the push: it is `rejected` and the rest are applied.
The request as a whole is refused with HTTP 400 only when its envelope is
wrong (`VALIDATION`: no `deviceId`, `ops` not a list) or it carries more than
100 ops (`TOO_MANY_OPS`); nothing is applied then.

Anything else — no response, timeout, HTTP 5xx, 429 — leaves the outbox
untouched and the push is retried later. When the database cannot be reached
the answer is always HTTP 503 with `Retry-After: 5` and
`{ error: { message, code: "SERVICE_UNAVAILABLE", retryable: true } }`; ops
before the failure are already applied and will answer `duplicate` on the
retry. HTTP 401 pauses sync until the student signs in again; the outbox
stays. `/api/sync` sits behind the same checks as `/api/flashcards` (signed
in, and the web paywall), with its own per-account rate limit.

Request bodies of `/api/sync` are not passed through the server-wide HTML
stripping: study text is stored exactly as typed.

Each op is applied in its own database transaction together with a row in
`sync_ops` keyed by `(user_id, op_id)` that stores the result. A retried op
finds that row and answers `duplicate`, which is what makes push safe to
repeat. Pushes for one account are applied one at a time (a per-user advisory
lock), also when two devices push at the same moment.

The two events that award XP are handed to the existing services
(`completeFlashcardSession`, `recordQuizAttempt`), which are idempotent on the
event's own `id`: the same completion or attempt sent under a new `opId`
answers `noop`.

### 4.3 Pull

`GET /api/sync/pull?cursor=<n>&limit=<1…500>` returns

```jsonc
{
  "changes":   [{ "entity": "card", "id": "…", "version": 42, "deleted": false, "data": { … } }],
  "conflicts": [ /* every open conflict for this user */ ],
  "cursor": 42,
  "hasMore": false
}
```

`version` comes from a counter kept **per user** and incremented under a row
lock, so versions are committed in order and a cursor can never skip a change.
The counter is advanced by database triggers on the three tables, so changes
made through the older REST endpoints (and the mobile app) are picked up by
sync as well. Rows removed from the tables are copied to `sync_trash` by a
trigger and are returned as `deleted: true` with their last content.

Changes come in `version` order, at most `limit` per page (default and
maximum 500); `cursor` is the version of the last change returned, and
`hasMore` says whether to pull again. An item changed several times is
returned once, at its latest version. A deck can arrive after one of its cards
(the card was changed later than the deck), so a device must not assume
parents come first.

The full list of open conflicts is returned on every pull. That keeps every
device's "to review" list correct even when a conflict is resolved elsewhere.

## 5. Merge rules

Every field belongs to one class.

| Class | Fields | Rule |
|---|---|---|
| **content** | deck `name`, `category`; card `question`, `answer`, `citation`; quiz `title`, `description`, `category`, `difficulty` | Three-way. If the server value equals `base`, take the new value. If it already equals the new value, nothing to do. Otherwise **conflict**. |
| **set** | `tags` | Three-way on set membership: additions and removals from both sides are combined. Never conflicts. When the result holds exactly the tags the device sent, they are stored in the device's order (so undoing a removal puts the tag back where it was); otherwise the stored order is kept and new tags go to the end. |
| **list** | quiz `questions` | Three-way per question id (below). |
| **order** | card `position`, deck `language` | The most recently received value wins, silently. Ordering is not study work and is never worth a prompt. |
| **schedule** | card `easeFactor`, `interval`, `repetitions`, `nextDue`, `lastReviewed`; deck `lastReviewed` | Changed only by `review` events (and by the session service). The review with the latest `reviewedAt` sets the card's schedule and moves the deck's `lastReviewed` forward. Every review is kept in `flashcard_review_log`, also one that arrives too late to set the schedule (`merged`) or for a card that is in the trash (`noop`; the trashed copy keeps the schedule for when it returns). |
| **fixed** | `deckId`, `createdAt`, `sourceType`, `fileId`, `fileName` | Set when the item is created; later values are ignored. |

A `patch` is evaluated field by field. If **no** field conflicts the patch is
applied: `applied` when every value is stored as sent, `merged` when a set or
list field was combined with someone else's change, `noop` when nothing
differed.
If **any** content field conflicts, none of the patch's content fields are
applied — the device's whole intended copy becomes a conflict candidate, so the
student compares complete versions rather than half-merged ones. `set` and
`order` fields in the same patch are still applied.

### 5.1 Quiz questions

`questions` is merged per question id using `base.questions`:

* a question added on either side is kept;
* a question removed on one side and untouched on the other is removed;
* a question edited on one side only takes that edit;
* the same question edited differently on both sides, or edited on one side
  and removed on the other → the quiz is in **conflict**;
* order: if only one side reordered, that order is used; if both did, the
  incoming order is used and any question it does not mention keeps its
  relative position after its previous neighbour.

### 5.2 Creating (`put`)

* The id does not exist → created.
* The id exists with identical content → `noop`.
* The id exists with different content → treated as a patch with no `base`,
  which conflicts wherever the content differs (reason `create_collision`).
  With no `base` nothing can be told apart from "never had it", so tags are
  united and questions the server has are kept.
* The id is in the trash → the item is restored from the trash (keeping its
  review schedule; a deck comes back with the cards that were deleted with
  it), and the put is then treated like a put onto an existing id: identical
  content is the exact undo of a delete, different content becomes a
  candidate next to the restored copy rather than overwriting it.
* A card created without a `position` is placed after the last card of its
  deck.
* A deck's `fileId` is kept only if the file belongs to the same account.

### 5.3 Deleting, and the low-confidence cases

A `delete` is applied only if the server copy still matches what the deleting
device saw: every content field equals `base`, for a deck every live card
is in `base.cards` with the same question and answer, and neither the item
nor (for a deck) any of its cards has an open conflict. A delete without
`base` therefore never removes content. The item (and a deck's cards) is
moved to `sync_trash`, from where it can be restored.

The merge is treated as **low confidence**, and becomes a conflict instead of
being guessed, when:

| Situation | Result |
|---|---|
| Delete arrives, but the item was edited elsewhere since the deleter saw it | Item stays. Conflict with the candidate "deleted on *device*". |
| Delete arrives for a deck that gained or changed cards elsewhere | Deck stays. Same conflict. |
| Delete arrives for an item that has an open conflict, or a deck with a card that has one | Item stays. "Deleted on *device*" joins the candidates. |
| Edit arrives for an item that is in the trash | Item stays deleted. Conflict with the candidate "edited on *device*" (the trashed copy with the edit applied). Tags and ordering in the same edit are kept on the trashed copy (`merged` when that is all the edit contained), so they are there if the item comes back. |
| A card is created in a deck that is in the trash, or a card that was deleted *with* its deck is edited | The deck and the cards deleted with it are **restored**, the card op is applied, and a conflict on the deck records that another device deleted it (no conflict when the device bringing it back is the one that deleted it). A card that had been deleted on its own before its deck was deleted is the row above. |
| `put` for an id that already exists with different content | Conflict, as in 5.2. |
| A `patch` arrives without `base` for a field whose server value differs | Conflict. |
| The same quiz question diverged (5.1) | Conflict on the quiz. |

Deleting something that is already deleted, and editing something into the
value it already has, are `noop`.

A conflict's `reason` names the situation: `edit_edit`; `edit_delete` (the
item is live, a delete is a candidate); `delete_edit` (the item is deleted, an
edit is a candidate); `parent_deleted` (a deck restored because a card under
it changed); `create_collision` (a `put` onto an existing id).

## 6. Conflicts

### 6.1 States

```
            conflicting op arrives
  (none) ───────────────────────────▶ OPEN ──── another device conflicts ───┐
                                        │  ◀──── candidate added/replaced ──┘
                                        │
             resolve: pick one / keep all
                                        ▼
                                    RESOLVED   (unchosen copies → sync_history)
```

There is at most one open conflict per item. It holds

* `current` — the copy that is live on the server (or a "deleted" marker), and
* `candidates` — one entry **per other device**, each a complete copy of the
  item as that device intended it, with the device's label and the time.

While a conflict is open the live item keeps working: it can be studied, and
edits to *other* fields still merge. A later conflicting edit from a device
that already has a candidate replaces that candidate (the replaced copy goes
to history). A conflicting edit from a third, fourth, … device adds a
candidate. If the device whose copy is `current` edits the conflicted field
again, `current` changes and the candidates stay.

If a candidate becomes identical to `current` it is dropped, and a conflict
with no candidates left resolves itself.

A candidate records what its device wanted for the fields it disagreed on. On
every other field it follows the live item: when the item changes there (a
merged edit, or a write by the older REST endpoints) the candidates change
with it, so choosing a candidate never undoes unrelated later work.

On the wire a conflict is

```jsonc
{
  "id": "uuid", "entity": "card", "entityId": "uuid", "deckId": "uuid | null",
  "reason": "edit_edit", "fields": ["answer"], "createdAt": "…",
  "current":    { "deviceId": "… | null", "deviceLabel": "… | null", "at": "…", "deleted": false, "data": { /* whole item */ } },
  "candidates": [{ "id": "uuid", "deviceId": "…", "deviceLabel": "…", "at": "…", "deleted": false, "data": { /* whole item */ } }]
}
```

`fields` lists the fields on which some candidate differs from `current`.
`current.deviceId` is `null` when the server does not know which device made
the live copy (it was made before the conflict, or outside sync). A deleted
copy has `deleted: true` and carries the last content for display.

### 6.2 Where it is shown

Conflicts are shown **inside the section that owns the item**: card and deck
conflicts on the Flashcards page (and inside the deck they belong to), quiz
conflicts on the Quizzes page. The banner reads "1 to review" / "N to review"
and opens a comparison view showing every copy side by side, labelled by
device and time, with the differing fields highlighted.

The same banner carries one more line when the server has permanently
refused a change (`rejected`, 4.2): "1 change couldn't be saved". Opening it
lists each refused change with the server's reason. A refused change stays
on the device, and in that list, until the student dismisses it.

The Home page shows no conflict prompts. The header shows only the save state:
"All changes saved", "Saving…", or "Saved on this device" while offline.

### 6.3 Resolving

Resolving is itself an operation (`kind: "resolve"`), so it works offline and
is applied exactly once.

| Choice | Effect |
|---|---|
| a specific copy (`current` or a candidate id) | That copy becomes the live item. Every other copy is written to `sync_history`. |
| `all` (`keep_all` is accepted too) | `current` stays live. Each candidate becomes a new item next to it (a card: a new card after the original; a deck or quiz: a copy whose name is suffixed with the device label, including a deck's cards). A "deleted" candidate is simply dropped. |

`choice` is `"current"`, a candidate's `id`, or `"all"`. Choosing a deleted
copy moves the item to the trash; choosing an edited copy of a deleted item
brings the item back with that edit.

If two devices resolve the same conflict differently, the first resolution to
arrive wins; the second returns `noop` and the second device's unchosen copies
are already in history, so nothing is lost. A resolution that names a
candidate which has since been replaced (its device sent a newer copy) is not
applied: it answers `conflict` with the conflict as it is now, for another
look.

### 6.4 History

On the web, history is opened from the link "Earlier copies and deleted
items" at the foot of the Flashcards page and of the Quizzes page, and from
the review dialog straight after a choice. Each lists that section's entries
with a Restore button.

`sync_history` holds every copy that lost a conflict and every candidate that
was replaced. `sync_trash` holds everything deleted. `GET /api/sync/history`
lists both — `?section=flashcards|quizzes`, or `?entity=…&entityId=…` — newest
first, as `{ entries: [{ id, entity, entityId, section, reason, deviceLabel,
at, data }] }` with `reason` one of `conflict_unchosen`, `conflict_replaced`,
`deleted`. `POST /api/sync/history/:id/restore` brings a copy back **as a new
item** with a new id (a deleted deck: with copies of the cards that were
deleted with it) and answers `{ records }`; the entry itself stays. Restoring
a card whose deck no longer exists is refused with HTTP 409
`PARENT_DELETED`. Nothing in this baseline purges either table
automatically, nor `sync_ops`.

## 7. Continuous persistence

Independently of sync, the app saves its own place continuously to the
**drafts** store (per user): the current quiz question and selected answers,
the current card and which side is showing, the study queue, text being typed
in creation and edit forms, the open editor's undo history, and list filters
and search text. Drafts are written on every change (debounced by ≤150 ms) and
flushed on `visibilitychange` and `pagehide`, so switching tabs, navigating
away, closing the tab or a crash all restore the same place on return.

A draft is removed when the thing it describes is finished (quiz submitted,
session completed, form saved or explicitly discarded).

## 8. Offline file uploads

Choosing files while offline stores them (the bytes) in the **uploads** store
and shows them as "Waiting to upload". When the connection returns they are
uploaded automatically, oldest first, one at a time, each with an idempotency
key so a retried upload does not create a duplicate file. A file the server
permanently refuses (too large, unsupported type) is marked failed with the
reason and stays in the list until the student removes it.

## 9. Signing out, and several students on one browser

* Each user has their own IndexedDB database, named after their user id, plus
  per-user keys for anything kept in `localStorage`. Nothing is read across
  databases.
* Signing out first tries to send the outbox (bounded to a few seconds). Then
  it clears everything in memory, clears the synced copies that have nothing
  pending, and **keeps** the outbox, attention list, queued uploads and
  drafts. Those are sent or restored the next time the same student signs in
  on that browser, whichever sign-in method they use (password, Google or
  Apple), because the database is keyed by the canonical user id.
* The session is taken out of the browser's storage while the server is
  still being asked to end it. The student's other tabs on that browser see
  that at once and sign out too, so none of them goes on using a session
  the server has just ended. If the server cannot be reached, the request is
  kept and sent the next time the app starts.
* The next student to sign in opens a different database. They cannot see the
  previous student's data and their session can never send it.
* An expired session (HTTP 401) is handled the same way as being offline for
  the purposes of storage: nothing is cleared.

## 10. What stays online-only

Deleting files, AI generation (flashcards or quizzes from files, topics or
pasted notes) and the Tutor chat need a connection. While offline their
controls are disabled with an explanation. Everything else in Flashcards and
Quizzes works offline.

## 11. Edge cases

| Case | Behaviour |
|---|---|
| Response to a push is lost | The ops are re-sent; `sync_ops` returns the stored result (`duplicate`). |
| Tab closes midway through a push | Same as above on next start. |
| Two tabs open | One holds the sync lock; the other writes to the same outbox and is notified of changes. |
| Device clock is wrong | Only review ordering uses device time. Content merging never does. |
| Device offline for weeks | Its ops carry their own `base`, so they merge or conflict correctly however much has changed. |
| Item created offline on two devices | Different UUIDs, so both exist. No conflict. |
| Card edited on A, its deck deleted on B | Deck restored with a conflict on the deck (5.3). |
| Card deleted on A, edited on B | Conflict on the card; either order of arrival. |
| A and B make the same edit | `noop` for the second. |
| A edits the question, B edits the answer | Merged silently. |
| A, B and C edit the same field differently | One open conflict with `current` and two candidates. |
| Reorder on A, reorder on B | Last received position wins per card; no card is lost. |
| Shuffle on A while B adds a card | Both apply; the new card keeps the position B gave it. |
| Quiz attempt sent twice | Recorded once; XP awarded once. |
| Session completion sent twice | Recorded once; XP awarded once. |
| Storage quota exceeded | The change is refused on screen ("Couldn't save — storage is full") rather than accepted and lost. |
| Sign-out while offline | Outbox kept; sent after the next sign-in by the same student. |
| Different student signs in | Separate database; previous student's outbox untouched and unsent. |
| Change made through the old REST API or the mobile app | Picked up by the version triggers and delivered on pull. The write itself is last-writer-wins because it carries no `base`; a sync edit that had not seen it then conflicts with it instead of overwriting it. |
| Deck deleted through the old REST API | Tombstones for the deck and its cards; a device that edits one of those cards later brings the deck back with a conflict, as in 5.3. |
| Review arrives for a card that is in the trash | Logged; the trashed copy keeps the schedule. `noop`. |
| The server refuses a whole push with an unexpected 4xx (not 401/402/403/429) | Nothing is removed from the outbox; the push is retried with backoff (1 s up to 60 s). 401/402/403 pause sync until the session is valid again; 429 waits for `Retry-After`. |
| Session or attempt arrives for a deck or quiz that was deleted | `rejected` (`NOT_FOUND`): it goes to the attention store, it is not dropped. |
| Two devices push at the same moment | Applied one after the other; the second sees the first's result. |
| Account deleted | Everything sync kept for it (trash, history, conflicts, op results, review log, counter) goes with the profile row. |

## 12. Tests

* `server/test/sync/` — unit tests for the merge core, and a randomized
  simulator that replays thousands of generated histories (2–3 devices,
  dropped requests, lost responses, duplicated sends, tab crashes) and checks
  after every history that all devices converge and that every value any
  device ever wrote is still present in the live item, an open conflict, the
  history or the trash.
* `server/test/integration/sync.itest.js` — the HTTP API against real
  PostgreSQL: the three-device walkthrough, edit against delete in both
  orders, concurrent and duplicate pushes, writes made with plain SQL,
  isolation between accounts, and the upgrade of a database that already has
  study data.
* `server/test/integration/syncSimulator.itest.js` — a slice of the same
  generated histories played on PostgreSQL and on the in-memory server, which
  must end in exactly the same state.
* `web/src/sync/__tests__/` — the browser engine against an in-memory
  IndexedDB and the real merge core.
* `web/e2e/` — Chromium tests against the real server and PostgreSQL: offline
  study and uploads, recovery after reloads and crashes, two and three
  devices merging and conflicting (resolved inside Flashcards and Quizzes),
  sign-out and the next student on the same browser, and undo in the editors.
  `web/e2e/README.md` lists the files.
