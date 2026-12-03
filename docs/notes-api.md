# Notes API

A token-authenticated API for creating, updating, renaming, and soft-deleting
notes from something that is not the browser admin panel: an Obsidian plugin,
a small CLI, maybe a Telegram bot later. Studio at `/admin/studio` is unchanged
and still uses its session cookie. Renames and deletes made here do not show
up in Studio's file tree: a renamed note is just the note at its new path, and
a deleted note is in the trash, not the garden.

The API is off until at least one of the tokens below is set. Until then every
route answers `503` with `{"code":"notes_api_disabled"}`. A placeholder such as
`your_notes_api_token` counts as unset, same as the other secrets in
`.env.example`.

Each client has its own credential, so each can be rotated or revoked without
touching the others:

| Secret                          | Client        | Can write                                                                 |
| ------------------------------- | ------------- | ------------------------------------------------------------------------- |
| `NOTES_API_TOKEN`               | `plugin`      | Everything on this page.                                                  |
| `NOTES_AGENT_TOKEN_MEGUMIN`     | `megumin`     | `bots/megumin/`, `bots/megumin.md`; for now also `megumin/`, `megumin.md` |
| `NOTES_AGENT_TOKEN_APP_BUILDER` | `app-builder` | `bots/app-builder/`, `bots/app-builder.md`                                |
| `NOTES_AGENT_TOKEN_CMO`         | `cmo`         | `bots/cmo/`, `bots/cmo.md`                                                |
| `NOTES_AGENT_TOKEN`             | `megumin`     | Old name for Megumin's token.                                             |

Every token can read every note. See [Bot tokens](#bot-tokens).

## Set the token

Locally, put a long random value in `.env` (not the admin panel token):

```bash
openssl rand -hex 32
```

In production the value is a Cloudflare secret. From the repo root, after
`pnpm exec wrangler login`:

```bash
pnpm exec wrangler secret put NOTES_API_TOKEN
```

Wrangler prompts for the value so it does not land in the shell history.
Setting the secret redeploys the Worker. Do not commit the value, and do not
reuse `ADMIN_PANEL_TOKEN`. A leaked plugin token should not also open Studio.

Each bot token is set the same way, with its own value:

```bash
pnpm exec wrangler secret put NOTES_AGENT_TOKEN_MEGUMIN
pnpm exec wrangler secret put NOTES_AGENT_TOKEN_APP_BUILDER
pnpm exec wrangler secret put NOTES_AGENT_TOKEN_CMO
```

To revoke one, run `pnpm exec wrangler secret delete <NAME>`. The other clients
keep working. To revoke Megumin, delete both `NOTES_AGENT_TOKEN_MEGUMIN` and
`NOTES_AGENT_TOKEN`, or the old one starts working again.

Do not give two secrets the same value. The server checks the plugin token
first, so a bot value equal to it would have full access. A value shared by two
bots does not say which one is calling, so it is rejected with `401`.

The API also needs the usual note store (Redis) and `COMMUNITY_SIGNING_SECRET`.
Rate limiting signs the client IP with that secret, so a missing or
placeholder signing secret makes requests fail with `503` even when the
bearer token is right.

## Authentication

Send a token on every request:

```
Authorization: Bearer <your client's token>
```

There is no cookie and no same-origin check on these routes. Obsidian and a
phone do not share the site's origin, and they cannot hold the Studio
session cookie. Browsers still will not call this API from another website:
responses do not send `Access-Control-Allow-Origin`, so a page on a foreign
origin cannot read them. The admin API under `/api/admin` still requires the
session cookie and, for writes, the same origin. This token does not unlock
those routes.

A missing or wrong token is `401` with `{"code":"unauthorized"}`. The two
cases use the same body. The comparison hashes both strings and then compares
the digests in constant time, against every configured token, so neither the
secret's length nor which token a guess was checked against shows in how fast
the `401` comes back.

Requests are limited to 120 per minute per IP address. The limit is checked
before the token, so the plugin and the bots share it when they run on the
same machine. Over the limit the response is `429` with `Retry-After`.

Every write (`POST`, `PUT`, `DELETE`) logs one line to the Worker logs with
the client, method, path, and status, for example
`[notes-api] cmo PUT /api/notes/bots/cmo/hello.md 200`. Bodies and headers
are never logged. Read them with `pnpm exec wrangler tail` or in the
Cloudflare dashboard under the Worker's logs.

## Bot tokens

A bot token is for an AI assistant that writes on the owner's behalf. It uses
the same endpoints, bodies, and revision rules as the plugin. The difference is
where it may write:

- It may `GET` the list and any note, so it can read what it links to.
- It may create, update, delete, move, and restore only the notes in its own
  folder (`bots/<bot>/`, at any depth) and its folder page (`bots/<bot>.md`).
- It may `POST /api/notes/move` only when both `from` and `to` are among those
  paths. Otherwise it could move one of the owner's notes into the folder and
  then delete it, or put one of its own notes in another bot's folder.
- Its image uploads are limited the same way. `note`, when sent, must be one of
  those paths, and its file name must not be `uploads`, another bot's name, or
  the name of a note the bot cannot write, because the file name alone picks
  the image folder. Without `note` the image goes under `/images/notes/<bot>/`,
  not the shared `uploads/`.

Anything else is `403` with `code: "forbidden"`, and nothing is written. That
includes `bots.md`, which belongs to the owner.

The folder page follows the same rule as the notes beside it, so a bot can add a
link to its page after publishing. Deleting it is still refused while the folder
has notes (`409` `folder_not_empty`).

Updates use the same revisions as the plugin. When a bot edits a note, its
revision changes, so the plugin's next sync sees the new revision in
`GET /api/notes` and pulls the note. A plugin push that still carries the old
revision gets `409 revision_conflict` instead of overwriting the bot's edit.
The same holds the other way round. A bot should always send the `revision` it
last read on `PUT`, so it cannot overwrite an edit it has not seen.

### Megumin's transition to `bots/`

Megumin's notes started at `megumin/` with the folder page `megumin.md`, under
the secret `NOTES_AGENT_TOKEN`. Both still work, so publishing does not break
before the notes move.

- `NOTES_AGENT_TOKEN` is read only when `NOTES_AGENT_TOKEN_MEGUMIN` is not set.
  Setting the new name with a new value stops the old value at once, so update
  Megumin's client at the same time. The old secret can then be deleted.
- Megumin's token may write both `megumin` and `bots/megumin`, which makes the
  one-time move legal: `POST /api/notes/move` for each `megumin/<slug>.md` to
  `bots/megumin/<slug>.md`, and for `megumin.md` to `bots/megumin.md`. Each move
  records the public redirect.
- After the move, point Megumin's publishing routine at `bots/megumin/`.
  Updating `megumin.md` answers `409` `moved`, but a `POST` of a new name under
  `megumin/` would still create it there.
- Follow-up, once the notes have moved: remove `megumin` from Megumin's folders
  in `src/lib/server/content/notes-api-auth.ts`, and the `NOTES_AGENT_TOKEN`
  alias once nothing uses that secret.

## Notes are still the Redis notes

Writes go through the same content store as Studio. That means the mutation
lock, the content version, compare-and-set revisions, and the note frontmatter
schema all apply. This API does not talk to Redis on its own.

A note's identity is its path inside the garden, not a numeric id:

```
diary/hello.md          →  src/content/notes/diary/hello.md
```

You can send that path as `diary/hello`, `diary/hello.md`, or the full
`src/content/notes/diary/hello.md`. Segments are lowercase kebab-case
(`reading/atomic-habits`, `diary/06-10-2026`). `..`, spaces, uppercase, and
extensions other than `.md` are rejected.

File names are unique across the whole garden, not just inside one folder.
Studio looks a note up by its file name, so `diary/hello.md` and
`reading/hello.md` cannot both exist. The second create returns `409` with
`code: "slug_exists"`.

Frontmatter may only contain `title`, `icon`, `order`, `draft`, and `updated`. Other
keys (Obsidian tags, aliases, and so on) are dropped on save. The writing
itself lives in the Markdown body. The first heading becomes the title when
`title` is omitted. On every save the server sets `updated` to the current
time. On create, a missing `order` is filled in so the note sorts at the end
of its folder in Studio. On update, a missing `order` keeps the stored value
so a client that does not know about `order` does not reshuffle the folder.

## Drafts

`draft: true` in the frontmatter unlists a note. It stays in Studio and in this
API, but the public garden acts as if it does not exist: its page is `404`, and
it is absent from the tree, search, tags, the graph, backlinks, the sitemap, the
feed and social cards. Only the signed-in owner can open its page, as a preview.
A wikilink to a draft stays unlinked for everyone else.

- A note with no `draft` key is published. Notes made through this API are
  published unless you say otherwise: send `draft: true` on create to start one
  unlisted. Studio starts the notes it creates as drafts, because it autosaves
  to the live site while you write.
- On update, an omitted `draft` keeps the stored value, so a client that does
  not know about drafts cannot publish a draft by saving it. To publish, send
  `draft: false` (the key is then removed from the stored frontmatter); to
  unlist a published note, send `draft: true`.
- List and detail responses carry `"draft": true` on unlisted notes and omit
  the key on published ones.
- The Notes root (`index.md`) cannot be unlisted; the flag is ignored there.

New folders do not need to exist first. Saving `projects/idea.md` creates the
folder in the store. It does not create a folder page (`projects.md`). Add
that page yourself if the folder should have an intro note in the garden.

Renaming and deleting go through this API so a client can follow what happened
in the vault. Studio can still rename and hard-delete on its own; those Studio
actions do not record a public redirect or a trash entry.

`GET /api/notes/search` is the public search endpoint. It is not part of this
API and does not take the bearer token. A note file named `search.md` is
fetched at `/api/notes/search.md`. The same is true of `move.md`,
`restore.md`, and `media.md`: `POST /api/notes/move`,
`POST /api/notes/restore`, and `POST /api/notes/media` are actions, so those
notes are fetched at `/api/notes/move.md`, `/api/notes/restore.md`, and
`/api/notes/media.md`.

## Endpoints

All bodies are JSON except the image upload, which is multipart. The maximum
JSON body size is 1 MB. Responses are `Cache-Control: no-store`.

| Method   | Path                 | What it does                                                                |
| -------- | -------------------- | --------------------------------------------------------------------------- |
| `GET`    | `/api/notes`         | List live notes, plus trashed notes under `deleted`. No body text.          |
| `POST`   | `/api/notes`         | Create a note. `409` if the path or file name already exists.               |
| `GET`    | `/api/notes/<path>`  | Fetch one note, including its Markdown `content`.                           |
| `PUT`    | `/api/notes/<path>`  | Update that note. Does not create a missing note.                           |
| `DELETE` | `/api/notes/<path>`  | Soft-delete that note. The file leaves the garden and is kept in the trash. |
| `POST`   | `/api/notes/move`    | Rename a note. The old public URL redirects to the new one.                 |
| `POST`   | `/api/notes/restore` | Put a trashed note back at its path.                                        |
| `POST`   | `/api/notes/media`   | Upload an image. Returns the URL to use in a note's Markdown.               |

`revision` is the version. It changes on every successful write. Send it back
on update when you have it. If the stored revision is different, nothing is
written and the response is `409` with `code: "revision_conflict"` and the
current `note` (including the new `revision`). Fetch again, decide what to
keep, and retry.

Omit `revision` on `PUT` only when you mean "overwrite whatever is there".
That still compare-and-sets against the revision the server just read, under
the same lock Studio uses, so two writes cannot pass through each other. It
will replace a Studio edit you have not seen.

`POST` does not take a revision. Creating means the path must not exist. A
retry after a lost response gets `409` with `code: "path_exists"` and the
current note, which is how you tell the first request landed.

`DELETE` and `POST /api/notes/restore` take `revision` the same way `PUT` does.
Omit it only when you mean "act on whatever is there now". `POST /api/notes/move`
does too: the revision is the note you are moving, not the destination.

The list has two arrays. `notes` is the garden. `deleted` is the trash: the
same summary fields, plus `deletedAt`. A sync client that only reads `notes`
keeps working. Trashed notes are not in Studio, not in search, and not in the
public garden. They stay in Redis (the nightly restic snapshot of the store
includes them). `notes:export` does not write them into git; they are not part
of the note tree.

## Examples

List:

```bash
curl -s https://oddava.me/api/notes \
  -H "Authorization: Bearer $NOTES_API_TOKEN"
```

```json
{
  "notes": [
    {
      "path": "diary/hello.md",
      "title": "hello",
      "updated": "2026-10-29T18:00:00.000Z",
      "revision": "r6f1c0a"
    },
    {
      "path": "diary/half-written.md",
      "title": "half written",
      "updated": "2026-10-30T09:12:00.000Z",
      "revision": "r2b9d4e",
      "draft": true
    }
  ],
  "deleted": []
}
```

Create:

```bash
curl -s https://oddava.me/api/notes \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"diary/hello.md","content":"# hello\n\nstill learning."}'
```

`201` returns the saved note. `content` is the canonical Markdown, which may
differ from what you sent because `updated` and `order` were filled in. Store
that `revision` (and, if you mirror the file locally, that `content`).

Fetch:

```bash
curl -s https://oddava.me/api/notes/diary/hello.md \
  -H "Authorization: Bearer $NOTES_API_TOKEN"
```

Update:

```bash
curl -s -X PUT https://oddava.me/api/notes/diary/hello.md \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"# hello\n\nupdated from the phone.","revision":"r6f1c0a"}'
```

Move:

```bash
curl -s -X POST https://oddava.me/api/notes/move \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"from":"diary/hello.md","to":"reading/hello.md","revision":"r6f1c0a"}'
```

`200` returns the note at `to`, and `from` is the path that now redirects.
The public page `https://oddava.me/notes/diary/hello` answers `301` to
`/notes/reading/hello`. A second rename, `reading/hello` to `reading/goodbye`,
points both old URLs straight at `/notes/reading/goodbye`. The server follows
a chain that was stored as hops, too, and still answers with one redirect to
the note that exists now.

The destination must not already be a note, and its file name must not be used
anywhere else in the garden (`409` `path_exists` or `slug_exists`). It must
not be a trashed note either (`409` `deleted`): restore that note or pick
another path. Moving onto a path that only redirects replaces that redirect,
because the path is a note again. Creating does not do that. `POST /api/notes`
at a path that redirects returns `409` `moved`, so a retry cannot accidentally
erase the redirect.

`GET` or `PUT` of a path that only redirects returns `409` `moved` with
`location` set to the note's current path. It does not return `404`. A `404`
is how a client learns that it should create the note, and creating it would
publish a second copy at the old URL.

The Notes root (`index.md`) cannot be moved. A folder page (`reading.md` next
to notes inside `reading/`) can: only that one file moves. The notes inside
the folder stay where they are.

Delete:

```bash
curl -s -X DELETE https://oddava.me/api/notes/reading/hello.md \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"revision":"r6f1c0a"}'
```

`200` returns the trashed summary (`path`, `title`, `updated`, `revision`,
`deletedAt`). The body is not in that response. `GET` of the same path returns
`410` with `code: "gone"` and the Markdown in `note.content`, so you can read
the trash without restoring it. The public page at the old URL is also `410`,
with a short "this note was removed" page rather than the site's generic 404.
A `404` would look like a typo. `410` says the link was real and the note was
taken down. `Cache-Control: no-store` is set on that page and on the `301`, so
a restore or a later rename is not stuck behind a cached redirect.

An old path that redirects to a note you then delete is `410` as well. Restore
puts the note back, and those old paths redirect to it again.

Deleting the Notes root is `400` `root_entry`. Deleting a folder page while
the folder still has notes is `409` `folder_not_empty`: move those notes out
first, the same rule Studio uses. An empty body is allowed on `DELETE`. That
means "delete whatever revision is current".

Restore:

```bash
curl -s -X POST https://oddava.me/api/notes/restore \
  -H "Authorization: Bearer $NOTES_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"reading/hello.md","revision":"r7ab91e"}'
```

`200` returns the live note. The revision in the trash (`deleted[].revision`,
or the `revision` from the delete response) is the one to send. If that file
name was taken by another note while this one was in the trash, restore
returns `409` `slug_exists` and the trash entry stays.

Upload an image:

```bash
curl -s https://oddava.me/api/notes/media \
  -H "Authorization: Bearer $NOTES_AGENT_TOKEN_MEGUMIN" \
  -F "file=@night-sky.png" \
  --form-string "note=bots/megumin/night-sky.md"
```

```json
{
  "media": {
    "url": "/images/notes/night-sky/night-sky-6b1f2c3e-0d4a-4f7b-9a51-2c8e7d1f0a93.png",
    "type": "image/png",
    "bytes": 48213,
    "markdown": "![](/images/notes/night-sky/night-sky-6b1f2c3e-0d4a-4f7b-9a51-2c8e7d1f0a93.png)"
  }
}
```

- `file` (required) is the image. Its type comes from its first bytes, not
  its name or `Content-Type`: PNG, JPEG, WebP, and GIF are accepted. SVG is
  refused, because an SVG can carry script. Images are limited to 5 MB.
- `note` (optional) is the path of the note the image is for. Only its file
  name is used, as the image's folder, the same way Studio files uploads
  (`/images/notes/<note-file-name>/...`). The note does not have to exist yet.
  Without it the image goes under `/images/notes/uploads/`, or under
  `/images/notes/<bot>/` for a [bot token](#bot-tokens), which also limits what
  `note` may be.
- The stored name is the upload's name, lowercased and kebab-cased, plus a
  random UUID. A URL never changes what it points at, so it is cached for a
  year.

`201` returns the URL. Put it in the note as ordinary Markdown,
`![a short description](/images/notes/...)`, and save the note. The upload is
not attached to the note in any other way, and deleting the note does not
delete the image. The URL is root-relative and works on both `oddava.me` and
`notes.oddava.me`.

A sync pass that will not clobber Studio:

1. `GET /api/notes` and compare each `revision` with the one you stored last time. `deleted` is the trash, separate from `notes`.
2. `GET` any note whose revision changed, and merge it locally.
3. `PUT` local edits with the revision you last fetched.
4. On `409` `revision_conflict`, fetch again and merge. Do not retry the same revision in a loop.
5. `POST` notes that do not exist on the server yet. On `409` `path_exists`, the server already has that path; fetch it instead of creating it again.
6. A rename is `POST /api/notes/move`, not a create at the new path. Remember the new revision and the new path. `409` `moved` means follow `location`.
7. A delete is `DELETE`, not something the next pull should recreate. `410` `gone` and `409` `deleted` both mean the note is in the trash. `POST /api/notes/restore` brings it back.

## What Markdown renders

Notes are rendered by `src/lib/garden/render.ts` (marked, GitHub-flavored,
single newlines kept as line breaks). For images and diagrams:

- `![alt](/images/notes/...)` is the way to show an image. Upload it first.
- `![alt](https://...)` renders, loaded from the other site by each reader's
  browser. It breaks if that site moves the file. Prefer uploading.
- `![alt](data:image/png;base64,...)` renders, but the bytes live inside the
  note, count toward the 1 MB body limit, and are sent on every page view.
  Prefer uploading.
- `![[file.png]]` (an Obsidian embed) is not supported. It renders as a `!`
  followed by a broken wiki link. Upload the file and use `![]()` instead.
- A ` ```mermaid ` block renders as a plain code block showing its source.
  There is no diagram renderer. For a diagram, render it to PNG and upload it.
- Raw HTML in the Markdown is passed through. The page's CSP blocks inline
  scripts, inline event handlers, and inline styles, so stick to Markdown.

## Errors

| Status | `code`                      | When                                                                            |
| ------ | --------------------------- | ------------------------------------------------------------------------------- |
| `400`  | `invalid_path`              | Path is missing or not a kebab-case `.md` note.                                 |
| `400`  | `invalid_content`           | `content` is missing or not a string.                                           |
| `400`  | `invalid_revision`          | `revision` is present and not a string.                                         |
| `400`  | `invalid_request`           | The body is not a JSON object, or a move's destination is the source path.      |
| `400`  | `root_entry`                | Move, delete, or restore of the Notes root (`index.md`).                        |
| `400`  | `validation_failed`         | Frontmatter does not match the note schema. `issues` lists the fields.          |
| `400`  | `missing_file`              | Image upload without a `file` field.                                            |
| `400`  | `invalid_media`             | The upload is not a PNG, JPEG, WebP, or GIF (judged by its bytes).              |
| `401`  | `unauthorized`              | Missing or wrong bearer token.                                                  |
| `403`  | `forbidden`                 | A bot token writing outside its own folder.                                     |
| `404`  | `not_found`                 | No live note, no redirect, and nothing in the trash at that path.               |
| `405`  | `method_not_allowed`        | A method this URL does not implement. `Allow` lists the ones it does.           |
| `409`  | `path_exists`               | Create, move, or restore, but that path is already a live note.                 |
| `409`  | `slug_exists`               | That file name is used at another path.                                         |
| `409`  | `revision_conflict`         | `revision` does not match. `note.revision` is the current one.                  |
| `409`  | `moved`                     | That path redirects to `location`. Do not create a new note there.              |
| `409`  | `deleted`                   | A trashed note still holds that path. Restore it, or choose another path.       |
| `409`  | `folder_not_empty`          | That folder page still has notes inside the folder.                             |
| `410`  | `gone`                      | The note is in the trash. `note` includes `deletedAt` and, on `GET`, `content`. |
| `413`  | `payload_too_large`         | Body is over 1 MB, or an image is over 5 MB.                                    |
| `429`  | `rate_limited`              | More than 120 requests in a minute.                                             |
| `503`  | `notes_api_disabled`        | No notes API token is set.                                                      |
| `503`  | `content_store_unavailable` | Redis is not configured or could not be reached.                                |
| `503`  | `content_busy`              | Another save holds the content lock. `Retry-After: 1`.                          |
| `503`  | `rate_limit_unavailable`    | Rate limiting could not run (usually the signing secret or Redis).              |
