# Vault item format, version 1

Status: fixed contract for Stage 2 (17 Dec 2026). Owner of changes: the dropitx maintainers. A rule here changes only as section 12 allows.

Two code bases write and read this format and must agree item for item: `dropitx-io/dropitx` (web, `lib/vault/`) and `dropitx-io/dropitx-cli` (CLI and MCP tools). The server never reads it. It stores what this format produces and nothing else.

Related documents: `docs/e2ee-dxe1.md` (the encrypted container every item uses) and `docs/API.md` in `dropitx-io/dropitx-api`, section "Encrypted vaults and sync" (main `39ffc39`).

## 1. What a vault item is

A vault is a list of items. One item is one note.

| Part | Who sets it | What it holds |
|---|---|---|
| `id` | the client, when the note is created | a random UUID (section 2) |
| `blob` | the client | one DXE1 container with the note text (section 3) |
| `dek_wrapped` | the client | the container's data key, wrapped for the owner's account key |
| `revision`, `seq`, `deleted`, `size_bytes`, `created_at`, `updated_at`, `enc_version` | the server | sync bookkeeping (API.md, "Item shape") |

Three rules follow from the table.

- **The blob is the only copy of the note.** A client never writes a server field into the blob, and never keeps a second copy of the text where the server can read it.
- **The server learns nothing about a note but its size and its times.** The path, title, tags, properties, links and text exist only inside the container. Ids, revisions and cursors are not secret: they are random or numbers.
- **Everything else is derived on the device.** The folder tree, the link index, backlinks, the tag list and the search index are built from decrypted notes, live in memory, and are never stored in an item or sent to the server.

## 2. The item id

- A client creates the id once, when it creates the note: UUID version 4 from a cryptographically secure random source (`crypto.getRandomValues`), written lowercase with hyphens, 36 characters: `3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e`.
- It is never derived from the path, the title or the content.
- It never changes. A rename or a move is a new version of the same item.
- It is unique in its vault. The server refuses to create an id that exists there (409 `revision_conflict`).
- It is never reused. A delete leaves a tombstone under the id. A new note gets a new id.
- The path is not the identity. Two items can claim one path for a while, when two devices created the same path offline (section 8).

## 3. The container

**A note.** One DXE1 container (`docs/e2ee-dxe1.md`, section 5). Every saved version is sealed with a new random data key, wrapped for the owner's account key (`wrapItemKey` with the context from `wrapContextItem`). The meta object inside the plaintext is exactly this:

```json
{"v":1,"name":"projects/alpha/plan.md","mime":"text/markdown","kind":"text"}
```

- `name` is the note's path. It equals the front matter `path` character for character, so a reader knows the path right after it decrypts, before it parses the note.
- `mime` is always `text/markdown` and `kind` is always `text`.
- The content after the meta is the note text: UTF-8 without a BOM, line ends LF (section 4).

**Size.** The API refuses a container over 10 MiB (413 `item_too_large`). A container is `16 + plain_len + 32 × count` bytes, with `count = plain_len / 1,048,576` rounded up, and `plain_len` is 4 + the byte length of the meta + the byte length of the text. A client computes this before it encrypts and refuses the save with a message, so a user never loses a long edit to a server error. A vault holds at most 50,000 item rows, tombstones included (403 `item_limit_reached`).

**The vault name.** The name of a vault is its own DXE1 container with its own data key, wrapped the same way. Its meta is exactly `{"v":1,"name":"vault","mime":"text/plain","kind":"text"}` and its content is the name as UTF-8: NFC, 1 to 100 code points, no line break, no control character and no bidirectional control character, and no whitespace at the ends. A client that has no name sends `name` and `name_dek_wrapped` as null. It never stores an empty container. The container is at most 4,096 bytes (413 `name_too_large`).

## 4. The note text

The text is Markdown with a YAML front matter block. The block starts at byte 0: a line `---`, a YAML mapping, a line `---`, then the body.

```markdown
---
path: projects/alpha/plan.md
title: Alpha plan
tags: [work, project/alpha]
dx-save-count: 4
owner: Dana
estimate-days: 3
---
# Alpha plan

First line of the body.

See [[projects/alpha/risks|the risks]] and [[Standup#Monday]].

Status: #project/alpha #wip
```

- **Encoding.** UTF-8 without a BOM, line ends LF. When a DropItX editor saves, it turns CRLF and a lone CR into LF. It changes nothing else in the text, and it never normalizes the Unicode form of the body.
- **YAML.** The front matter is YAML 1.2 with the core schema only. A client reads it with a YAML parser and never evaluates anything in it. A tag outside the core schema, a key that appears twice, or an anchor or alias (`&`, `*`) makes the front matter invalid (section 8). DropItX never writes an anchor: a small file with anchors can grow very large when it is read.
- **Size.** The front matter block is at most 65,536 bytes.
- **Reserved keys.** DropItX writes and reads three keys: `path`, `title` and `tags` (section 5 and section 6). Keys that start with `dx-` belong to this format. Version 1 keeps every `dx-` key it finds and writes two of them: `dx-save-count` and `dx-conflict-copy-of` (section 9). Other `dx-` keys are free for later versions.
- **User properties.** Every other key is a property the user set (section 6).
- **How a client writes the front matter.** A block mapping, one key per line, in this order: `path`, `title` when it is set, `tags` when it is set, then the `dx-` keys the note has, then the user properties in their stored order. `tags` is written in flow style, as above. A string is written plain only when YAML reads it back as that same string, and double-quoted otherwise.
- **A new note** is never an empty container. A DropItX editor creates it with its front matter: the path, and nothing more until the user writes.

## 5. Path

The path says where the note sits in the folder tree. It is a file path relative to the vault, and it always ends in `.md`.

A path is valid when all of these hold:

1. It is not empty. It has no `/` at the start or at the end, and no empty segment.
2. Each segment is in NFC, is 1 to 255 UTF-8 bytes long, has no whitespace at its ends, does not start with a dot, and is not `.` or `..`.
3. No segment has a control character (U+0000 to U+001F, U+007F), a bidirectional control character (U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069) or U+FEFF, and none has any of these: `\ / : * ? " < > | # [ ] ^`. (`/` separates segments. The others break a link, Markdown, or a file name on Windows. A bidirectional control can make a file name read as a different name on screen.)
4. The last segment ends in `.md` in lowercase and has a name before it. That name is not one of `con`, `prn`, `aux`, `nul`, `com1` to `com9`, `lpt1` to `lpt9`, in any mix of cases, because Windows cannot create such a file.
5. The whole path is at most 1,024 code points.

**Folders** exist only because notes are in them. Version 1 has no folder item. A folder with no note is not part of the vault and is not exported.

**Case and normalization.** Two paths are the same path when they are equal after NFC and after lower-casing. A client that knows a live note never creates another note with the same path. So a vault never holds `Plan.md` and `plan.md` at the same time, and an export is safe on macOS and Windows, which do not tell the two apart.

| Path | Valid | Why |
|---|---|---|
| `plan.md` | yes | a note at the root |
| `projects/alpha/plan.md` | yes | two folders |
| `projects alpha/Plan 2.md` | yes | spaces inside a segment and a capital letter are fine |
| `Projects/plan.md` in a vault that has `projects/plan.md` | no | the same path under the rule above |
| `/plan.md` | no | a slash at the start |
| `projects//plan.md` | no | an empty segment |
| `projects/../plan.md` | no | a segment that starts with a dot |
| `ideas/what?.md` | no | `?` |
| `ideas/[draft].md` | no | `[` and `]` |
| `notes/plan.markdown` | no | it does not end in `.md` |
| `aux.md` | no | a Windows device name |

## 6. Title, tags and properties

**Title.** `title` is optional: a string of at most 255 code points, on one line, with no control character and no whitespace at its ends. When it is missing, empty, not a string, or breaks one of these rules, the title is the last segment of the path without `.md`. A title does not have to be unique. A rename does not change it. Version 1 does not resolve links by it.

**Tags in the front matter.** `tags` is a list of strings. A single string is read as a list of one. A valid tag:

- is 1 to 100 code points, in NFC;
- uses only letters (any script), digit characters, combining marks, `_`, `-` and `/`;
- has at least one character that is not a digit, so `#2026` is not a tag;
- has no empty part: no `/` at the start or at the end, and no `//`.

A client keeps at most 100 tags in the list and removes duplicates. Two tags are the same tag when they are equal after NFC and after lower-casing. A tag with a `/` is nested: a search for `project` also matches `project/alpha`.

**Tags in the body.** A `#tag` in the body is a tag of the note too. The `#` must be at the start of a line or right after whitespace. The tag ends at the first character outside the set above. A `#` inside a code block, an inline code span or the front matter is not a tag, and `\#` is not a tag. A client reads body tags into its index and never copies them into the front matter: the text is the user's.

```markdown
Status: #project/alpha #wip. Not tags: #2026, a#b, \#x.
```

**Properties.** Every other key in the front matter is a user property. Version 1 reads these values: a string, a number, `true`, `false`, `null`, and a list of them. A value with a nested mapping or list is kept as it is when the note round-trips, and the properties panel shows it read-only. A key is at most 200 code points. A client does not understand what a property means. It shows the value and lets the user edit it.

## 7. Links and backlinks

A link is a wikilink. Version 1 reads these forms:

| Written | Meaning |
|---|---|
| `[[plan]]` | a link to the note `plan.md` |
| `[[projects/alpha/plan]]` | a link by full path, without `.md` |
| `[[projects/alpha/plan.md]]` | the same link. The `.md` is optional |
| `[[plan|the plan]]` | the link text shown is `the plan` |
| `[[plan#Monday]]` | to a heading in the note |
| `[[plan#^abc123]]` | to a block in the note |
| `[[projects/alpha/plan#Monday|the plan]]` | all parts together |
| `![[plan]]` | an embed. Version 1 counts it as a link and shows it as one |

**Resolution.** The target is the text between `[[` and the first `|` or `#`, with the whitespace at its ends removed. A client walks these steps and stops at the first one that matches:

1. A live note whose path without `.md` equals the target exactly.
2. A live note whose path without `.md` equals the target after NFC and lower-casing.
3. When the target has no `/`: a live note whose last segment without `.md` equals the target exactly.
4. When the target has no `/`: the same, after NFC and lower-casing.
5. Otherwise the link is unresolved.

A link is unresolved when no note matches (a missing note) or when two live notes match (an ambiguous link). An ambiguous link can happen only when two items claim one path or one name (section 8). Version 1 never guesses. It shows the link as unresolved and keeps the text as the user wrote it. The heading and the block part are not checked in version 1. A link label is text to show and nothing else.

**Where links count.** `[[` inside a code block or an inline code span is not a link. A `\` right before `[[` turns the link off. A Markdown link such as `[text](plan.md)` stays text in version 1.

**Backlinks** are the reverse of the link index, built on the device. No item stores a backlink.

**Rename and move.** When a user renames or moves a note, the client updates the links in the other live notes that resolved to it. A link written by full path gets the new full path. A link written by name gets the new name when that name is unique in the vault, and the new full path otherwise. The optional `.md`, the `#part` and the `|label` stay. Every updated note is saved as a new version and syncs like any edit.

## 8. Reading a note that breaks a rule

A note with bad metadata is still the user's text. A DropItX client opens it, shows what is wrong, and changes nothing until the user saves.

| What is wrong | What a client does |
|---|---|
| No front matter at byte 0 | Opens the note as body text under the path `Unsorted/<id>.md` and marks it. The first save through a DropItX editor writes the front matter with that path. |
| The front matter is not a YAML mapping, or is over 65,536 bytes | Opens the body only, ignores the properties, and marks the note. |
| `path` is missing, is not a string, or is not valid | The same as "No front matter". |
| Two live items have the same path | Opens both and marks both. Links to that path are ambiguous. An export writes the item with the lower `seq` at the path and the other one with ` 2` before `.md` (section 10). |
| `title` is missing or is not valid | The title is the last segment without `.md`. |
| `dx-save-count` is missing or is not a whole number of 1 or more | The note opens. The next save through a DropItX editor writes the count again: the highest count the client has seen for the id, plus one, or 1 when it has seen none (section 9). |
| A tag is not valid | That tag is left out of the index. The text is not changed. |

## 9. Versions, deletes and conflict copies

**Versions.** Every save is a new version: a new data key, a new container, and one push with `expected_revision` set to the revision the save started from (API.md). The server answers with the new revision, or with 409 `revision_conflict` and the item as it is now.

**The save count.** `dx-save-count` is a whole number in the front matter. The first save of a new note writes 1, and every later save adds one. So the count never goes down for one item, and a client can tell an old version from a new one without trusting the server. A client remembers, for each id, the highest count among the versions it has synced: the ones it pulled from the server and the ones it pushed and the server accepted. An incoming version with a lower count is refused. The client keeps what it has and marks the note. In a merge, the merged text gets the higher of the two counts, plus one.

**Deletes.** A delete is a tombstone (API `DELETE` with `expected_revision`). Once the tombstone syncs, the text is gone on every device.

**Conflicts.** Two devices can change one item from the same revision while at least one of them is offline. The device that finds the conflict (a 409 on a push, or a pulled change to an item it has edited itself) tries to merge the two texts line by line against the version both started from.

- When they changed different lines, the merged text is one note, and the device pushes it.
- When they changed the same line differently, or there is no base version to merge with, nothing is thrown away. **The version already on the server keeps the item: its id and its path.** **The version that was only local becomes a conflict copy**: a new item with a new id, the text of the local version, the same tags and properties, and `dx-conflict-copy-of` set to the id of the item it was split from. Its save count starts at 1.

So every device ends with the same two notes, whichever device made the copy.

A create that gets a 409 means the id already exists on the server. Random ids do not collide, so this means the same local state was restored twice. The client keeps its text as a conflict copy with a new id.

A delete that meets a changed version does not delete. The changed version stays, and the device that deleted sees the note again.

**Name of a conflict copy.** Insert ` (conflict copy <date> <time> UTC)` before `.md`. `<date>` is `YYYY-MM-DD` and `<time>` is `HHMMSS`, read from the clock of the device that makes the copy at the moment it makes it:

`projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md`

When that path is taken (section 5), add ` 2`, ` 3` and so on after `UTC`. When the note had a title, the copy's title gets ` (conflict copy)` at its end.

## 10. Folder form: export and import

An export is a zip of Markdown files. It opens into the folder tree of the vault.

**Export.**

- One `.md` file for each live note, at its path. Folders are made as needed. The zip has no wrapper folder.
- A file is the note text exactly as stored, front matter included: UTF-8 without a BOM, line ends LF.
- Tombstones are not exported. A conflict copy is a file like any other note.
- Nothing in an export is encrypted, and no note is left out because it breaks a rule in section 8. Such a note is exported as it is.

**Import.** An import takes one zip.

- Before it opens any entry, a client reads the zip's directory and refuses the import when it lists more than 10,000 entries or more than 1 GiB in all, uncompressed.
- An entry is a note when its path is valid by section 5 after two steps: each segment is put in NFC, and a name that ends in `.md` or `.markdown`, in any mix of cases, ends in `.md`. Every other entry is skipped and listed in the result of the import: images, names that start with a dot, and so on.
- The entry's path is the note's path. A `path` in the file's front matter that differs is replaced. A file without front matter gets front matter with its `path` before its first line. Line ends become LF.
- **An import never replaces a note.** When a live note already has that path and the same text, the file is skipped and listed as already there. When a live note has that path with a different text, the imported note gets the next free path: ` 2`, ` 3` and so on before `.md`.
- A client decompresses each entry with a hard stop at the size limit of section 3, even when the zip says the entry is smaller. A file over that limit, or whose text is not valid UTF-8, is skipped and listed.
- An imported note gets a new id, its `dx-save-count` becomes 1, and `dx-conflict-copy-of` is removed. Ids do not travel with an export.

**Round trip.** An export that is imported into an empty vault gives the same paths, the same bodies and the same user properties. Only the two `dx-` keys start again, and a note without front matter comes back with its `path` added before its first line.

## 11. Rules for every client

A DropItX client must:

1. Create the id as section 2 says and keep it for the life of the item.
2. Seal every saved version with a new data key and the meta of section 3.
3. Raise `dx-save-count` by one on every save, and refuse an incoming version whose count is lower than one it has synced for that id (section 9).
4. Compute the container size before it encrypts.
5. Follow the path rules, and never create a path that equals the path of a live note after NFC and lower-casing.
6. Open a note that breaks a rule and show what is wrong (section 8).
7. Turn a conflict it cannot merge into a conflict copy (section 9).
8. Resolve links as section 7 says, and keep an unresolved link as it is written.
9. Show a conflict copy as one: by its name and by `dx-conflict-copy-of`.
10. On import, apply the limits before it decompresses anything, decompress with a hard stop, and never replace a note.

A DropItX client must never:

11. Send to the server anything but a container, a wrapped key, an id, a revision or a cursor. Never a path, a title, a tag, a property, a link, a search term, an index or a preview.
12. Store plaintext at rest. A device keeps ciphertext in its cache. Decrypted notes and everything built from them live in memory, and only while the vault is unlocked.
13. Execute, render as HTML, or fetch anything because a note says so. The front matter, a path, a title, a tag and a link label are text. A `[[link]]` never loads a resource from the network.
14. Write a path, a title, a tag, a property or note text to a log. A log line may hold ids, revisions, sizes, counts and error codes. Text that a command prints because the user asked for that note is output, not a log.

## 12. Changes to this document

Version 1, 17 Dec 2026: the first version.

A new optional key with the `dx-` prefix, a new client limit, or a clearer wording can be added in place, with a line here and its date. Any other change is version 2. A reader written for version 1 must still read every note written before the change.

## 13. Not in version 1

- Attachments: images and files inside a note. An import skips them and says so.
- Sharing a vault or a note with another user (Stage 3).
- A note id inside an exported file. Ids do not travel with an export (section 10).
- Markdown links as links, aliases, daily notes and the graph view.
- A check of the block id in `#^blockid`.
