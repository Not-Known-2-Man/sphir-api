# Sphir Local API

REST API for the Sphir web and iOS apps. Node.js + Express + PostgreSQL on port 3000.

## Prerequisites

- Node.js 18+
- PostgreSQL 18 running locally (`brew install postgresql@18 && brew services start postgresql@18`)

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Create the database and schema
createdb sphir_dev
psql -d sphir_dev -f database/schema.sql

# 3. Seed test user + sample data (needs SEED_EMAIL and SEED_PASSWORD)
npm run seed

# 4. Start the server
npm start
```

The server starts at **http://localhost:3000**.

## Test credentials

The seed creates a test user from the `SEED_EMAIL` and `SEED_PASSWORD`
environment variables. Set both (for example in `.env`) before `npm run seed`.

## Pointing the iOS app at localhost

In `NetworkService.swift`, change `baseURL` to:

```swift
let baseURL = URL(string: "http://localhost:3000")!
```

> **ATS note** — HTTP (not HTTPS) requires an App Transport Security exception.
> In Xcode, open the target's Info tab and add:
>
> ```
> NSAppTransportSecurity → NSAllowsArbitraryLoads = YES
> ```
>
> Or add to Info.plist:
> ```xml
> <key>NSAppTransportSecurity</key>
> <dict>
>   <key>NSAllowsLocalNetworking</key>
>   <true/>
> </dict>
> ```

## Auth flow

### Sign in
```
POST /api/v1/auth/sign_in
Body: { "email": "...", "password": "..." }

Response: { "token": "...", "uid": "...", "client": "...", "first_name": "...", "last_name": "...", "username": "..." | null }
```

### Sign up
```
POST /api/v1/auth
Body: { "email": "...", "password": "...", "password_confirmation": "...", "account_type": "personal", "domain": "sphir.io" }

Response: { "token": "...", "uid": "...", "client": "...", "first_name": "...", "last_name": "...", "username": null }
```

### Guest mode (no account)
```
GET /api/v1/auth/guest

Response: { "token": "guest_token", "uid": "guest", "client": "guest" }
```

### Sign out
```
DELETE /api/v1/auth/sign_out
Headers: Authorization: Bearer <token>
```

## Protected endpoints

All require `Authorization: Bearer <token>` header.

### Folders
```
GET    /api/v1/folders
POST   /api/v1/folders          Body: { name, description, privacy }
PUT    /api/v1/folders/:id      Body: { name?, description?, privacy? }
DELETE /api/v1/folders/:id
```

Every user has one default collection, "Unfiled Cards" (`is_default: true`), created at sign-up and
by the startup migration for existing users. Cards created without `folder_id` are saved into it, and
deleting a collection moves its cards that have no other collection into it. The default collection
cannot be deleted or renamed: `DELETE` and a `PUT` that changes its name answer `409`
`{"error":"Unfiled Cards can't be deleted or renamed"}`; description and privacy can still change.

### Businesses (Cards)
```
GET    /api/v1/users/get_businesses?page=1&per_page=50
POST   /api/v1/businesses       Body: { title, description, website, email, tags, folder_id, og_image, price, site, published, is_private, content_kind, clip? }
PUT    /api/v1/businesses/:id   Body: { title?, description?, website?, tags?, folder_id?, og_image?, price?, site?, published?, is_private?, content_kind? }
DELETE /api/v1/businesses/:id
GET    /api/v1/clips
```

### Temporary clips

`POST /api/v1/businesses` with `clip: true` creates a clip: a card in no collection with
`clip_expires_at` set 30 days out (`clip: true` plus a `folder_id` answers `422`
`{"error":"A clip cannot be in a collection"}`). `GET /api/v1/clips` lists the user's live clips,
newest first; `get_businesses`, collections, profiles and public links never include clips. Saving a
clip to collections (`PUT /businesses/:id/folders`, or `PUT /businesses/:id` with `folder_id`) makes
it a regular card and clears `clip_expires_at`. A clip cannot be shared (`422`
`{"error":"Save the clip to a collection before sharing it"}`) or related (`422`
`{"error":"Save the clip to a collection before relating it"}`). Expired clips are deleted, with the
same cleanup as `DELETE`, when their owner lists clips and every hour while the server runs. Every
card in a response includes `clip_expires_at` (`null` for regular cards).

`site` is the page's site name (for example `"The Verge"`, trimmed, at most 100 characters) and
`published` its publication date as `YYYY-MM-DD`; any other value is stored as `''`. Both come from
`GET /api/v1/preview` (`site`, `published`). On `PUT`, an absent field keeps the stored value.
Every card in a response includes both fields.

### Card privacy

`is_private` is the card's lock. A new card is private unless `POST` sends `is_private: false`;
existing cards were locked by the migration. On `PUT`, only a boolean changes it. Another user may
see a card only when it is unlocked and in at least one of the owner's `public` collections
(`connections` grants nothing until followers exist).

`GET`/`POST /api/v1/preview` return `already_on_sphir`: `null`, or `{ count, title, description,
type, image, price, content_kind }` taken from the caller's own card or a card visible to others. When every
saved copy is hidden from the caller it is `{ count }` alone (how many people saved the link) and
the preview is filled from the page and the AI as for a new link. If the page cannot be fetched,
`GET` still answers 200 with empty fields and that `{ count }` (a link nobody saved gives 422).

### Public share link

`POST /api/v1/share` `{ kind: "card" | "collection", id, make_public? }` (owner only) returns
`{ token, visible, collection }`. The token is random, created on the first share and reused after;
the web link is `/s/<token>`. `visible` says whether others can see the item now. For a card that no
public collection holds, `collection` is `{ id, name }` of its primary collection, else `null`.
`make_public: true` sets a collection's privacy to `public`, or unlocks a card and makes that primary
collection public. Another user's item, a bad id or a guest change nothing (404, 404, 403); any other
`kind` or a `make_public` other than `true` gives 422.

`GET /api/v1/public/:token` needs no login. It answers `{ kind: "card", card, shared_by }` for a card
visible to others, or `{ kind: "collection", collection: { name, description, card_count, cards },
shared_by }` for a `public` collection, listing only its unlocked cards. A card carries only `title`,
`description`, `type`, `content_kind`, `url`, `image`, `price`, `site`, `published` and `tags`.
`shared_by` is the owner's first name and last initial ("Saul D."), or `null`. Unknown, malformed
and private tokens all get 404 `{ "error": "Not found" }`. Tokens are masked in the request log.

### Related cards and collections

Owner-only endpoints (`Authorization: Bearer <token>`, guests get 403) for linking a card to
another card or a collection owned by the same user:

```
GET    /api/v1/related?kind=card|collection&id=<id>
POST   /api/v1/related    Body: { card_id, target_kind, target_id }
DELETE /api/v1/related    Body: { card_id, target_kind, target_id }
```

- `GET /api/v1/related` returns `{ related: [ { kind: "card" | "collection", id, title, image, card_type } ] }`
  (`title` is the card title or collection name; `image` and `card_type` are `null` for collections).
  For a card, it lists every related card on either side of a card↔card link plus every linked collection;
  for a collection, it lists every card linked to it.
- `POST /api/v1/related` returns `201 { link }` on creation and `200 { link }` when the link already
  exists (including the reversed pair for card↔card links, which are bidirectional and stored once).
- `DELETE /api/v1/related` returns `204`. Deleting `B–A` removes an `A–B` card↔card link.
- Bad `kind`/`target_kind` or self-links return `422`. Missing, malformed, array, or another user's
  items return `404 { "error": "Not found" }`. Deleting a card or collection deletes its links.

### Usernames and followers
```
GET    /api/v1/users/me                        -> { username, display_name } (caller only)
PUT    /api/v1/users/me/username               Body: { username } -> { username }
GET    /api/v1/users/search?q=                 -> [{ username, display_name }] (max 20)
GET    /api/v1/users/:username/profile         -> { username, display_name, follow_status, followers_count, following_count, collections }
GET    /api/v1/users/:username/collections/:id -> { collection: { id, name, privacy }, cards }
POST   /api/v1/follows                         Body: { username } -> { username, display_name, status, created_at }
DELETE /api/v1/follows/:username               -> 204 (cancel pending or unfollow)
GET    /api/v1/follows/requests                -> [{ username, display_name, created_at }]
POST   /api/v1/follows/requests/:username/approve -> { username, display_name, status, created_at }
POST   /api/v1/follows/requests/:username/reject  -> 204
GET    /api/v1/followers                       -> [{ username, display_name }]
GET    /api/v1/following                       -> [{ username, display_name, status }]
DELETE /api/v1/followers/:username             -> 204
```

Usernames are 3–30 characters of `a-z`, `0-9`, `_`, `.` (leading `@` stripped on input), stored lowercase
and unique case-insensitively (`409` on conflict, `422` on invalid format, `403` for guests). Following is
one-way and starts as `pending` until approved or rejected. Deleting an account deletes follows and
requests in both directions.

- `GET /api/v1/users/:username/profile` (auth required; `403` for guests; leading `@` and case ignored)
  returns `{ username, display_name, follow_status, followers_count, following_count, collections }`, where
  `follow_status` is `"self"`, `"approved"`, `"pending"`, or `"none"`, counts include approved follows only,
  and `collections` is `[{ id, name, privacy, card_count }]`.
- `GET /api/v1/users/:username/collections/:id` (auth required; `403` for guests) returns
  `{ collection: { id, name, privacy }, cards }`. `cards` excludes locked (`is_private`) cards, includes
  cards attached via `business_folders` as well as primary `folder_id`, and exposes `id` (for
  `POST /api/v1/reports`) plus the same fields as `GET /api/v1/public/:token` (`title`, `description`, `type`, `content_kind`, `url`, `image`, `price`,
  `site`, `published`, `tags`).
- Visibility rule: approved followers and `self` see `public` and `connections` collections; all other
  viewers (`none`, `pending`, or after reject/unfollow/remove) see `public` only; `private` collections are
  never shown. `card_count` counts only unlocked cards. Unknown usernames, users without a username, guest
  accounts, non-numeric or foreign collection ids, and non-visible collections all return `404 { "error": "Not found" }`.

### Blocking users
```
POST   /api/v1/blocks            Body: { username } -> { username, display_name } (201, or 200 if already blocked)
DELETE /api/v1/blocks/:username  -> 204 (also when no block existed)
GET    /api/v1/blocks            -> [{ username, display_name }] (newest first; [] for guests)
```

- Guests get `403` on writes. Missing `username` or blocking yourself returns `422`; unknown users return `404`.
- Blocking deletes follow rows and pending requests in both directions. While a block exists in either direction, neither user appears in search, follow requests, followers, or following; `follow`, `profile`, and `collections` return `404`. Unblocking restores nothing.
- Deleting an account removes its blocks in both directions.

### Reporting content
```
POST   /api/v1/reports           Body: { username, collection_id?, card_id?, reason, details? } -> 201 { id }
```

- `reason` must be one of `spam`, `harassment`, `sexual`, `violence`, `illegal`, `other`; `details` is optional (max 1000 chars). `card_id` requires `collection_id`. Invalid bodies return `422`; guests get `403`; targets the caller cannot see return `404`.
- A block in either direction does not stop a report about the person (without `collection_id`); their collections and cards return `404`.
- Reporting the same target again while the first report is `open` returns the existing report with `200 { id }`.
- The target's title or name is copied into the report, and reports survive deletion of the reported card or collection. Deleting an account removes reports it made and reports about it.

Operator CLI (`scripts/reports.js`, no HTTP admin endpoint):
```bash
node scripts/reports.js list
node scripts/reports.js hide <reportId>
node scripts/reports.js dismiss <reportId>
```

- `hide` sets `hidden_at` on the reported card; on the reported collection and every card in it, also where those cards are in other collections; or, for a profile report, on all collections and cards of that user. It closes the report as `hidden`. Hidden content is visible only to its owner (not in profiles, collections, public share links, or "Already on Sphir"). `dismiss` closes the report as `dismissed`. Both accept only open reports, and there is no command to show hidden content again.

### Content kind

`content_kind` is a second label beside the card type: one of `book`, `podcast`, `academic_paper`,
`article`, `video`, `course`, `tool`, `news`, `recipe`, `event`, `place`, `other`, or `null`
(not set). On `POST` and `PUT` any other value is rejected with 400 `{ "error": "Invalid content_kind" }`
and nothing is stored; on `PUT`, an absent field keeps the stored value and `null` clears it. The
AI suggests it: `GET`/`POST /api/v1/preview` and `POST /api/v1/ai/card-from-text` return
`content_kind` (`null` when the AI gives none or a value outside the list).

### AI card fill and language

AI-generated card descriptions (link previews and photo/screenshot text) are written in the caller's preferred language based on the `Accept-Language` header (Spanish when the first preference is `es*`, English otherwise). Titles preserve the original language of the source page or work.

`GET /api/v1/preview?ai=false` and `POST /api/v1/preview` with `"ai": false` skip the AI call (consuming no daily AI quota) and answer from page metadata only with `ai: false`. Any other value behaves as normal.

## Environment variables (optional)

`DATABASE_URL` (as provided by Render) takes precedence over the `DB_*` variables.

```
DATABASE_URL=postgres://user:password@host:5432/sphir_dev
DB_HOST=localhost
DB_USER=          # defaults to your OS user
DB_PASSWORD=
DB_NAME=sphir_dev
PORT=3000
SEED_EMAIL=
SEED_PASSWORD=
```

## Migrating legacy MySQL data

`database/migrate-from-mysql.js` copies users, folders and cards from the old MySQL
database (read from the `DB_*` variables) into an empty Postgres database, keeping ids:

```bash
TARGET_DATABASE_URL=postgres://... npm run migrate-from-mysql
```

It aborts if the target already has users.
