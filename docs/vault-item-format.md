# Vault item format, version 1

Status: fixed contract for Stage 2 (17 Dec 2026; seventeenth draft on 19 Dec 2026, after thirteen security reviews and three reviews by the QA of another team, and tests with two to four devices; clearer wording on 19 Dec 2026, after the fourth review by the QA of another team, section 12). Owner of changes: the dropitx maintainers. A rule here changes only as section 12 allows.

Two code bases write and read this format and must agree item for item: `dropitx-io/dropitx` (web, `lib/vault/`) and `dropitx-io/dropitx-cli` (CLI and MCP tools). The server never reads it. It stores what this format produces and nothing else.

Related documents: `docs/e2ee-dxe1.md` (the encrypted container every item uses) and `docs/API.md` in `dropitx-io/dropitx-api`, section "Encrypted vaults and sync" (main `39ffc39`). The two reference tables this document names, `lib/vault/fold-table.generated.ts` and `lib/vault/corpus-links-expected.json`, come with the first pull request of the web implementation.

## 1. What a vault item is

A vault is a list of items. One item is one note.

| Part | Who sets it | What it holds |
|---|------|---|
| `id` | the client, when the note is created | a random UUID (section 2) |
| `blob` | the client | one DXE1 container with the note text (section 3) |
| `dek_wrapped` | the client | the container's data key, wrapped for the owner's account key |
| `revision`, `seq`, `deleted`, `size_bytes`, `created_at`, `updated_at`, `enc_version` | the server | sync bookkeeping (API.md, "Item shape") |

Four rules follow from the table.

- **The blob is the only copy of the note.** A client never writes a server field into the blob, and never keeps a second copy of the text where the server can read it.
- **The server learns little about a note, and nothing more than this.** From an item the server learns its exact length, how many saves and deletes it had, and when. It learns nothing else from it: the path, title, tags, properties, links and text exist only inside the container. A rename or a move also shows the server how many notes link to the renamed one (section 7), because each of them is saved at that moment. Ids, revisions and cursors are not secret: they are random or numbers.
- **Everything else is derived on the device.** The folder tree, the link index, backlinks, the tag list and the search index are built from decrypted notes, live in memory, and are never stored in an item or sent to the server.
- **The server is not trusted.** It stores and forwards containers. It can lose one, repeat an old one, or invent a delete. So every check that needs no secret is made on the device (section 9).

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
{"v":1,"id":"3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e","name":"projects/alpha/plan.md","mime":"text/markdown","kind":"text"}
```

- `id` is the id of the item (section 2). A client writes it in every version it seals, and a conflict copy carries its own new id. A version whose meta has no `id`, or another `id`, is not a version of the item (section 9, "A container of another note").
- `name` is the note's path. It equals the front matter `path` character for character, so a reader knows the path right after it decrypts, before it parses the note.
- `mime` is always `text/markdown` and `kind` is always `text`.
- The content after the meta is the note text: UTF-8 without a BOM, line ends LF (section 4).

**Size.** The API refuses a container over 10 MiB (413 `item_too_large`). A container is `16 + plain_len + 32 × count` bytes, with `count = plain_len / 1,048,576` rounded up, and `plain_len` is 4 + the byte length of the meta + the byte length of the text. A client computes this before it encrypts and refuses the save with a message, so a user never loses a long edit to a server error. A vault holds at most 50,000 item rows, tombstones included (403 `item_limit_reached`).

**The vault name.** The name of a vault is its own DXE1 container with its own data key, wrapped the same way. Its meta is exactly `{"v":1,"name":"vault","mime":"text/plain","kind":"text"}` (it has no `id`: the server gives a vault its id after this container is sealed, so a name is not bound to its vault) and its content is the name as UTF-8: NFC, 1 to 100 code points, no line break, no control character and no format character, and no whitespace at the ends. A client that has no name sends `name` and `name_dek_wrapped` as null. It never stores an empty container. The container is at most 4,096 bytes (413 `name_too_large`).

## 4. The note text

The text is Markdown (CommonMark with GFM) with a YAML front matter block. The block starts at byte 0: a line `---`, a YAML mapping, a line `---`, then the body.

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

- **Encoding.** UTF-8 without a BOM, line ends LF. A client decodes a file as UTF-8 with errors turned on: it never puts a replacement character in place of a bad byte. A file that starts with U+FEFF has that mark removed before the block is looked for at byte 0. When a DropItX editor saves, it turns CRLF and a lone CR into LF. It changes nothing else in the text, and it never normalizes the Unicode form of the body.
- **YAML.** The front matter is YAML 1.2 with the core schema only. A client reads it with a YAML parser and never evaluates anything in it. A tag outside the core schema, a `%YAML` or `%TAG` directive, a key that appears twice or is not a string, or an anchor or an alias (`&`, `*`) makes the front matter invalid (section 8). DropItX never writes an anchor.
- **Reading the block safely.** A client finds the end of the block within its first 65,536 bytes before it calls a YAML parser, and hands the parser no more than that. It refuses an anchor or an alias when it meets the `&` or `*` token, before any value is built (the limit of a library counts only when it refuses every alias), and it refuses a value nested deeper than 32 levels. Any error a parser throws makes the block one that could not be read (section 8). One bad note never stops a pull or an import.
- **Size.** The front matter block is at most 65,536 bytes.
- **Reserved keys.** DropItX writes and reads three keys: `path`, `title` and `tags` (section 5 and section 6). Keys that start with `dx-` belong to this format. Version 1 keeps every `dx-` key it finds and writes two of them: `dx-save-count` and `dx-conflict-copy-of` (section 9). Other `dx-` keys are free for later versions. An import drops every `dx-` key it does not write itself (section 10).
- **User properties.** Every other key is a property the user set (section 6).
- **How a client writes the front matter.** A block mapping, one key per line, in this order: `path`, `title` when it is set, `tags` when it is set, then the `dx-` keys the note has, then the user properties in their stored order. `tags` is written in flow style, as above. A string is written plain only when YAML 1.2 and YAML 1.1 both read it back as that same string, and double-quoted otherwise. So `2026-12-17`, `yes` and `0x10` are written as strings in double quotes.
- **A new note** is never an empty container. A DropItX editor creates it with its front matter: the path and `dx-save-count: 1`, and nothing more until the user writes.
- **Invisible characters.** When a client shows a character of the Unicode category `Cc` or `Cf` inside a title, a property, a link label or the body, it shows it as a visible escape.

## 5. Path

The path says where the note sits in the folder tree. It is a file path relative to the vault, and it always ends in `.md`.

A path is valid when all of these hold:

1. It is not empty. It has no `/` at the start or at the end, and no empty segment.
2. Each segment is in NFC, is 1 to 255 UTF-8 bytes long, has no whitespace at its ends, does not start with a dot, and is not `.` or `..`.
3. No segment has a character of the Unicode categories `Cc`, `Cf`, `Cs`, `Zl` or `Zp`: control characters, format characters such as zero-width and bidirectional ones, a lone surrogate, a line or a paragraph separator. No segment has a noncharacter (U+FDD0 to U+FDEF, and U+FFFE or U+FFFF of any plane), a variation selector (U+FE00 to U+FE0F, U+E0100 to U+E01EF), U+034F, U+180B to U+180F, a Hangul filler (U+115F, U+1160, U+3164, U+FFA0), U+17B4 and U+17B5 (Khmer), U+2800 (a blank braille pattern), and nothing in U+FFF0 to U+FFFB.
4. No segment has any of these: `\ / : * ? " < > | # [ ] ^`. (`/` separates segments. The others break a link, Markdown, or a file name on Windows.)
5. The last segment ends in `.md` in lowercase and has a name before it. That name, and the part of it before the first dot, is not one of `con`, `prn`, `aux`, `nul`, `com1` to `com9`, `com¹`, `com²`, `com³`, `lpt1` to `lpt9`, `lpt¹`, `lpt²`, `lpt³`, in any mix of cases, because Windows cannot create such a file.
6. The whole path is at most 1,024 code points.
7. No folder of the path is a live note, and no live note is in a folder of the path. In other words: the path of no live note, followed by `/`, is the start of this path, and this path, followed by `/`, is not the start of a live note's path. A client never creates `a.md` and `a.md/b.md`, because `a.md` would be a file and a folder at once.

**Folders** exist only because notes are in them. Version 1 has no folder item. A folder with no note is not part of the vault and is not exported.

**Case and normalization.** Two paths are the same path when they are equal after NFC and after full case folding (Unicode `CaseFolding.txt`, statuses C and F). The table `lib/vault/fold-table.generated.ts` in the web repository, made from Unicode 16.0, is the reference for both code bases, and both read one revision of that file: the one the first pull request of the web implementation adds (SHA-256 `350903d90599eaf5f45ed2e9492868620d8b03d1a7d2f338f1a3a7509a50243d`). The table of version 1 is the one made from Unicode 16.0; a new table is version 2 of this format (section 12), never a change in place. A programming language's own case folding can be of an older Unicode (Python 3.12 folds by Unicode 15.0 and lacks 27 foldings of 16.0), so both code bases read the table. So `straße.md` and `strasse.md` are one path, and so are `fi.md` and `ﬁ.md`. A client that knows a live note never creates another note with the same path. Before an export writes a file, a client checks that two live notes do not fold to the same file name. When they do (a vault made before this rule, or by another client), the later one gets ` 2` (section 8). So an export is safe on macOS and on Windows, which do not tell such names apart.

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
| `aux.md`, `nul.x.md` | no | a Windows device name |
| `a.md/b.md` in a vault that has `a.md` | no | rule 7 |
| `a.md` in a vault that has `a.md/b.md` | no | rule 7 |
| `notes/plan.md` in a vault that has `plan.md` | yes | the same file name in another folder is another path |

## 6. Title, tags and properties

**Title.** `title` is optional: a string of at most 255 code points, on one line, with no whitespace at its ends, with no character that rule 3 of section 5 forbids in a path. When it is missing, empty, not a string, or breaks one of these rules, the title is the last segment of the path without `.md`. A title does not have to be unique. A rename does not change it. Version 1 does not resolve links by it.

**Tags in the front matter.** `tags` is a list of strings. A single string is read as a list of one. A valid tag:

- is 1 to 100 code points, in NFC;
- uses only letters (any script), digit characters, combining marks, `_`, `-` and `/`;
- has at least one character that is not a digit, so `#2026` is not a tag;
- has no empty part: no `/` at the start or at the end, and no `//`;
- has no character that rule 3 of section 5 forbids in a path, so no tag differs from another only by a mark a reader cannot see.

A client keeps at most 100 tags in the list and removes duplicates. Two tags are the same tag when they are equal after NFC and after full case folding (section 5). A tag with a `/` is nested: a search for `project` also matches `project/alpha`.

**Tags in the body.** A `#tag` in the body is a tag of the note too. The `#` must be at the start of a line or right after whitespace. The tag ends at the first character outside the set above. A `#` inside a code block, an inline code span or the front matter is not a tag, and `\#` is not a tag. A client reads body tags into its index and never copies them into the front matter: the text is the user's. It finds them by the pass of section 7, outside code, and it indexes at most 1,000 body tags of one note. The rest stay text.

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

**Where a link ends.** A link ends at the first `]]` before the next blank line. A `[[` with no such `]]` is text. A target is at most 1,024 code points. A longer one is text.

**Resolution.** The target is the text between `[[` and the first `|` or `#`, with the whitespace at its ends removed, and with one trailing `.md` removed. A client walks these steps and stops at the first one that matches:

1. A live note whose path without `.md` equals the target exactly.
2. A live note whose path without `.md` equals the target after NFC and full case folding.
3. When the target has no `/`: a live note whose last segment without `.md` equals the target exactly.
4. When the target has no `/`: the same, after NFC and full case folding.
5. Otherwise the link is unresolved.

A link is unresolved when no note matches (a missing note) or when two live notes match (an ambiguous link). An ambiguous link can happen only when two items claim one path or one name (section 8). Version 1 never guesses. It shows the link as unresolved and keeps the text as the user wrote it. The heading and the block part are not checked in version 1. A link label is text to show and nothing else.

**Where links count.** A client finds links and body tags with one pass of its own over the body, and the pass never calls a Markdown parser: a hostile body can make a parser slow, or make it throw. Its time grows in proportion to the length of the body. `[[` inside a code block or a code span is not a link. Everything else is text, raw HTML included: a link inside raw HTML is a link. An odd number of backslashes right before `[[` turns the link off, as in CommonMark. An even number leaves it on. A Markdown link such as `[text](plan.md)` stays text in version 1. A client indexes at most 1,000 links of one note. The rest stay text.

**How the pass reads a body.** The pass reads the body line by line. It follows CommonMark with GFM for code blocks and code spans:

1. **Columns.** Indent is counted in columns from the start of the line. A tab moves to the next multiple of four.
2. **Quote marks.** Before a line is read, its block quote marks are removed: at each level, up to three columns, one `>`, and one space when one follows. A blank line (a line with nothing but whitespace) ends every open quote, and a code block opened in one.
3. **List items.** A line starts a list item when it holds `-`, `*` or `+`, or one to nine digits and `.` or `)`, and then a space or the end of the line, with less than four columns of indent. The item's column is where its content starts: the end of the marker plus one to four spaces. With no space after the marker, or five or more, it is one space past the marker. Items nest. A line that would interrupt an open paragraph starts an item only when something follows the marker on the line, and, for digits, only when the number is 1; otherwise the line is text of the paragraph. An item with nothing on its marker line ends at the next blank line. Every item ends at the first non-blank line that starts left of its column and does not continue its paragraph (rule 6).
4. **Fenced code.** A line opens a fence when it starts with three or more backticks or tildes, less than four columns past its item's column, and a backtick fence has no backtick in the rest of the line. The fence ends at a line that holds a run of the same character, as long or longer, and nothing else; at the end of the item or quote it was opened in; or at the end of the body.
5. **Indented code.** A non-blank line that starts four or more columns past its item's column is code when no paragraph is open. A paragraph is open after a line of text. A blank line, a fence, a heading (a line that starts with one to six `#` and a space, or a line of only `=` or only `-` under an open paragraph), a line of three or more `*`, `-` or `_` with nothing else, and a line of indented code close it. The block runs through blank lines until a line that starts less than four columns past the item's column, or the item or quote ends.
6. **Continuation lines.** A non-blank line that starts left of an open item or quote continues the paragraph of that item or quote when a paragraph is open there and the line starts no fence, heading, thematic break, list item or quote. Such a line is text. In every other case the item or quote ends at that line, and so does a code block opened in it.
7. **Code spans.** In the text lines, a run of backticks that no backslash escapes (an odd number of backslashes right before it) opens a span, and the next run of the same length in the same paragraph closes it. The opening run and the closing run must be outside code blocks. After a span, the pass continues after its closing run. A run with no closing run is text.
8. **Links and tags** are then read in the text that is left, by the rules of this section and of section 6.

The pass does not read tables, HTML blocks or link reference definitions. Where one of those decides whether a line is code, the pass reads the line by the eight rules above.

**The corpus.** The notes in `lib/vault/corpus-links-expected.json` in the web repository, with their links and tags, are part of this format: a client finds exactly those links and tags for those notes. A new note is added there with a line in section 12.

**Backlinks** are the reverse of the link index, built on the device. No item stores a backlink.

**Rename and move.** When a user renames or moves a note, the client updates the links in the other live notes that resolved to it. A link written by full path gets the new full path. A link written by name gets the new name when that name is unique in the vault, and the new full path otherwise. The optional `.md`, the `#part` and the `|label` stay. Every updated note is saved as a new version and syncs like any edit.

## 8. Reading a note that breaks a rule

A note with bad metadata is still the user's text. A DropItX client opens it, shows what is wrong, and changes nothing until the user saves. One thing is different: a version that does not open, or whose `dx-save-count` is missing or has another form, is refused and is never shown as that note (section 9).

| What is wrong | What a client does |
|---|---|
| No front matter at byte 0 | Opens the text as the body, under the path `Unsorted/<id>.md`, and marks the note. The first save through a DropItX editor writes a block with that `path` before the body. The body is not changed. |
| The front matter cannot be read | Opens the body only, ignores the properties, and marks the note. The first save through a DropItX editor writes a new block with `path: Unsorted/<id>.md`, then a line that says the next lines were not read, then the block it could not read, unchanged, and then the body. |
| `path` is missing, is not a string, or breaks a rule of section 5 other than rule 7 | Opens the note under `Unsorted/<id>.md` and marks it. The other keys stay properties. The first save through a DropItX editor writes that `path` in place of the old one. |
| Two live notes break rule 7 of section 5 (`a.md` and `a.md/b.md`, made on two devices offline) | Opens both and marks both, and changes neither. An export writes the outer note at its path and the inner one under a folder named after the outer note with ` 2` before `.md` (`a.md 2/b.md`). |
| `dx-save-count` is missing or has another form | The version is refused (section 9). |
| The `name` in the meta and the front matter `path` differ | The front matter `path` wins when it is valid, and the `name` in the meta is ignored. The note is marked. |
| Two live items have the same path | Opens both and marks both. Links to that path are ambiguous. An export writes the item with the lowest `seq` at the path, the next one with ` 2` before `.md`, the third with ` 3`, and so on (section 10). |
| `title` is missing or is not valid | The title is the last segment without `.md`. |
| A tag is not valid | That tag is left out of the index. The text is not changed. |

"The front matter cannot be read" means: it is not a YAML mapping, the block is over 65,536 bytes or has no end, it has a tag outside the core schema, a directive, a key twice or not a string, an anchor or an alias, a value more than 32 levels deep, or the parser throws an error (section 4). When the block has no end, the whole text is the body.

An edit saves only what the editor shows the user. A first save after a row above changes only what that row says.

## 9. Versions, the save count, deletes and conflict copies

**How to read this section.** Every sentence of this section that says what becomes of a text is under the two rules under "Deletes" below: a rule that sends a container to the trash writes that trash copy first, and when the trash cannot take it, and no copy of it is in the trash, the rule is not carried out. When the words of such a sentence and those two rules differ, the two rules hold.

**Versions.** Every save is a new version: a new data key, a new container, a save count one higher, and one push with `expected_revision` set to the revision the save started from (API.md). The server answers with the new revision, or with 409 `revision_conflict` and the item as it is now.

**The version a save was written on.** A save is written on the version its author read. So a save carries the text of that version, and a client compares it with the version the device holds when the save comes in. Texts are compared line for line with the `dx-save-count` line left out (as under "Conflicts" below).

The bullets are read in this order, and the first one that holds is the rule.

- **The text of the save is the text the device holds.** There is nothing to save: the note stays as it is and no copy is made.
- **The device holds that text**, the text the save was written on. Nothing changed for the save. The save goes on as usual.
- **The device holds another text**, because it pulled or answered a version while the save was being written. The version the device holds keeps the note, and the text of the save becomes a conflict copy, as "Conflicts" below defines one: a new id, the name of a conflict copy, `dx-conflict-copy-of`, and save count 1. No container goes to the trash there, so the save does not wait for room in the trash. The save does not change the note.
- **The device holds no version of a note it held before**, because it was deleted on another device. The save is an edit made after the delete, and "Deletes" below holds.

A save that carries no text is a save written on the version the device holds. When the device holds no version, the fourth bullet holds.

**The save count.** `dx-save-count` is in the front matter of every version, the first one too. A DropItX editor creates a note with `path` and `dx-save-count: 1`, and every save adds one. The count is written in base 10 with no sign, no leading zero, no underscore, no point and no exponent, and it is at most 9,007,199,254,740,991. So the count never goes down for the versions one device has synced, with one exception: a version that brings a note back after a delete ("Versions that did not see each other" below). By the count alone a client tells an old version from a new one only among versions it has seen: see "Versions that did not see each other" below. Where this document says that a version is saved with a count one higher than any count the device has seen for the id, that count is one higher than the highest of these: any count it has seen for the id, the count of a version it holds and has not pushed, and, when the version from the server that made the save is a valid version, the count of that version. The count of a version that is not pushed is not a count the device has seen.

A client remembers, for each id, the highest count among the versions it has synced: the ones it pulled from the server and accepted, and the ones it pushed and the server accepted. For each id it keeps three things on disk: that highest count, the SHA-256 of the container that has it, and the container of the last version it synced, as ciphertext. None of the three is plaintext. An item handed back at a revision the client has already synced is not a change.

**A pull.** A client asks for the changes after a cursor and goes on with the cursor the server gives while there are more (API.md). An item shows once in a pull, at its latest revision, and a tombstone shows like any item. So a device that was away sees the last change of an item and not the ones between: a delete made and then undone on another device never reaches it. A change that the client does not carry out, because a trash copy cannot be added, is not passed: the client asks for that item again (under "Deletes" below).

A version is **refused** when any of these holds:

- it does not open: it does not decrypt, or the keys `v`, `mime` and `kind` of its meta are not those of section 3;
- its text cannot be read as a note (section 8), or its `dx-save-count` is missing or has another form than the one above.

A refused version is never shown as the note and is never merged, in a pull and in a 409 body alike. When the client has a version of its own for the id, it keeps that version and marks the note. It then saves that version once more, with a count one higher than any count it has seen for the id, and pushes it with the revision the server reports as `expected_revision`. That push, the push after a tombstone and a restore from the trash are replaces. A client sends one only when the revision the server reports is 1 or more; with 0 or no revision it sends nothing and marks the note. A client answers each refused container once: a container it has already answered is in the list under "A replay" below, and it gets nothing. The note stays marked. This rule never pushes for an id whose last synced state on this device is a tombstone: a refused version of it is ignored, the trash copy stays in the trash, and the note is marked. When the client has no version of its own for the id, it keeps the refused version aside under `Unsorted/<id>.md`, marked, and sends nothing. A client sends at most three requests to push one item, a version or a delete, in one sync run, whatever the server answers. A later 409 body for that item is left for the next run, and the note is marked.

**A replay.** A container that a device has already synced for an id (the one that has the highest count, or one it has answered) and that comes back at another revision is a replay. It gets nothing: it is never shown or merged, the note stays marked, and the device only remembers the revision the server reports, so that its own next push uses it. For this and for the refused versions, a client keeps for each id the SHA-256 of the last 128 containers it has answered, or that were its highest and it has left behind.

**A container of another note.** A version whose meta has no `id`, or an `id` that is not the id it came under (section 3), is not a version of the item. It gets nothing, as a replay: it is never shown, kept or answered, and nothing is sent for it. A note the device holds is marked.

**When a version from the server takes the note, nothing of the text the device had is dropped.** The text a device shows for an id is its edit, when it has one that it has not pushed, and otherwise the last version it synced. When a valid version from the server takes the note and its text is another text: an edit that is not pushed becomes a conflict copy ("Conflicts" below, the third rule); the container of the last version it synced goes to the trash, as ciphertext, for its 30 days; and the note is marked: an earlier text is in the trash. The trash copy is written first: the version takes the note, and the note gets that mark, only when the copy is on disk. The second rule under "Conflicts" below is not this case: there the version from the server does not take the note, the edit is pushed over it, and no copy is made. When the version from the server has the same text as the note had, line for line with the `dx-save-count` line left out, nothing is replaced: no trash copy and no mark. When the trash cannot take that container and no copy of it is in the trash, the version from the server does not take the note: the device keeps the text it has, and the note is marked: the trash is full (under "Deletes" below).

**Versions that did not see each other.** Each device counts what it has seen. A device that was offline while a note was changed and then deleted, restored or answered on another device has not seen those versions. So a version it writes afterwards (an edit made after the delete, a restore from the trash, an answer) has a count of its own, which can be lower than a count another device has seen, or equal to it in another container. Such a version is a concurrent edit, not a replay. So a valid version in a container this device has never synced for the id is never refused for its count, in a pull and in a 409 body alike. It is one of two things:

- **A newer version.** Its count is higher than any count this device has seen for the id. Seen has the meaning given under "**The save count.**" above: the versions this device synced. The count of an edit it holds and has not pushed is not seen. So when two devices edit one note from one version and at least one of them is offline, each edit has a count higher than any count the other device has seen, and each device reads the edit of the other as a newer version. The device holds no edit of the id: it takes the version as the note, as in any sync, and what it had until then is kept as the paragraph above says; the highest count it has seen for the id is then the count of that version. When the last synced state on this device was a tombstone, this is how the note comes back, the note is then marked: back after a delete, and no trash copy is made there: the device wrote the trash copy of that text at the delete, for its 30 days, or it never held that text. The device holds an edit it has not pushed: the three rules under "Conflicts" below decide, whatever the count. So in the case of two devices that edited offline, the third rule holds: the version from the server keeps the note, and the edit of this device becomes a conflict copy, unless the trash cannot take the container of the last version the device synced and no copy of it is in the trash: then the third rule is not carried out and the note is marked (the paragraph above and "Deletes" below). When the last synced state on this device was a tombstone, the trash copy of the delete is a copy of that container: while it is in the trash, the third rule does not wait for room in the trash there.
- **A concurrent edit.** Its count is lower than a count this device has seen for the id, or equal to it in another container. It never replaces a text this device holds.
  - **After a delete, the note can come back.** For an id whose last synced state on this device is a tombstone, the version brings the note back. The device takes that version as the note and counts on from its count. The container the device had before the delete is remembered as answered, so it is never taken back by itself. The trash copy stays in the trash for its 30 days. The note is marked: back after a delete. An edit this device made after the delete and has not pushed yet is treated by the first rule and the third rule under "Conflicts" below: the same text is one note again, and any other text becomes a conflict copy while the version from the server keeps the note. While the trash copy is in the trash, the third rule does not wait for room in the trash there, and it sends nothing to the trash: the container the device had before the delete is in the trash already. The second rule does not hold there: this device no longer holds the version its edit started from.
  - **On a note this device holds, its own text stays.** The version does not replace the text the device holds, whether that is an edit it has not pushed or the last version it synced. When the two have the same text, line for line with the `dx-save-count` line left out, the version is this device's own text: the device saves nothing, makes no copy and no new mark, keeps its note as it is, and only remembers the revision the server reports. When the device holds an edit and the version has the text that edit started from (the version the device synced last and still holds), the second rule under "Conflicts" below holds: nothing changed for the edit, the device saves its edit once more with the next count and pushes it, no copy is made, and it remembers that container as answered. Otherwise the device saves its text once more, with a count one higher than any count it has seen for the id, and pushes it with the revision the server reports. The device does so also when no copy can be made, except when the trash cannot take the one that makes room (below). When a copy is made, the other version's text becomes a conflict copy, the device remembers that container as answered, and the note is marked. A client makes at most one conflict copy of the other versions of one id in a sync run, and at most ten in all for one id. Beyond that, and when no copy can be named, no copy is made: the other version is kept aside under `Unsorted/<id>.md`, marked, and nothing is sent for it. A client keeps at most 100 versions aside in one vault, refused versions and these together, and one for one id at a time. No container over the size limit of section 3 is kept aside: when such a one would be kept, it is not kept, and the note is marked. A version kept aside is not dropped without a mark. When another version of the same id takes its place, or when the vault already keeps 100, the one that makes room, the oldest kept aside, goes to the trash, as ciphertext, for its 30 days, marked: kept aside before. One that is refused never goes to the trash, because the user could bring nothing back from it: it is not kept any more, and the note is marked: a version kept aside was refused and is gone. When the trash cannot take the one that makes room, the swap is not carried out at all: the one kept aside stays, the new version is not kept aside, the device does not save and push for it, and the other text stays on the server. The note is marked: the trash is full.

So, once every rule that waits for room in the trash is carried out, the note is the text that saw more. The other text is not dropped: it is a conflict copy, or it is kept aside on the device that found the conflict (above), or its container is in the trash of a device that held it (above). A text that a device already has is not kept twice. When a rule of the concurrent road sends a container to the trash and the trash cannot take it, the rule is not carried out (no copy and no push): the other text stays on the server, and the note is marked: the trash is full (under "Deletes" below).

What a bad server can still do with this: it can bring a deleted note back with another container of that note (not the one the device had before the delete, and none the device answered), and it can make a device keep an old container of a live note as a conflict copy. It can never make a device drop the text that device holds, and it can never replace it with an older version. When it brings a version with a higher count, a device that holds no edit takes it as the note, and the container of the text it had goes to the trash for its 30 days, marked (above). It cannot show the container of one note under the id of another, because the `id` is inside the container (section 3). A count above the version pushed over is not above every count another device has seen: on a device that saw more, the edit is a concurrent edit with another text, so the text that saw more keeps the note there and the edit becomes a conflict copy, or, beyond ten copies for the id, is kept aside (above). Nothing is lost. When the trash cannot take the container of the text the device had and no copy of it is in the trash, a device keeps its text and marks the note, instead of taking a version from the server.

**Deletes.** A delete is a tombstone (API `DELETE` with `expected_revision`). A tombstone carries no proof: it is a flag the server sets, with no blob and no save count. So a client does not erase on its word alone. A delete keeps the container of the last version the device synced for that item, as ciphertext, for 30 days in a trash. When the user deletes a note that has an edit not pushed at that time, the container of that edit goes to the trash in the same step, as a trash copy of its own. So every trash copy a delete needs is written when the user deletes, before anything is sent, and the delete is sent only when they are on disk. When the trash cannot take one of them, the delete is refused with a message until the trash can take it, and nothing changes. The trash also holds what the rest of section 9 sends there: the last version a device synced when a version from the server took the note with another text, and a version kept aside that made room for another. Every trash copy opens and has a save count in the form section 9 gives: a refused version never goes to the trash. Each trash copy stays 30 days from the day it came to the trash. A client keeps at most 1,000 trash copies and at most 1 GiB of trash in one vault. A rule that sends a container to the trash writes that trash copy first: the rest of the rule is carried out, and the mark of that rule is set, only when the copy is on disk. A rule sends nothing to the trash when a copy of that container is in the trash already. When a trash copy cannot be added, because the trash is full or because the write fails, nothing is dropped: a version from the server that needs that trash copy does not take the note, a rule of section 9 that sends a container to the trash is not carried out (no copy and no push), a tombstone included, and a delete is refused with a message until the trash can take it. The device keeps what it holds and marks the note: the trash is full. That is one mark for three causes: the trash is full, the write failed, or the container is over the size limit of section 3. A change from the server that is not carried out this way is not forgotten: the client does not count that revision as synced, and asks for that item again (API `GET` of the item) in every run until the change is carried out, for at most 100 items in one run, the one that has waited longest on this device first. A read that fails changes nothing: the item is asked for again in the next run. No container over the size limit of section 3 is kept in the trash: when such a one would go there, it is a trash copy that cannot be added. The user can remove trash copies for good. Before the delete reaches the server, the user can take it back: the note is then as it was before the delete, and an edit that was not pushed is back too. The trash copy of that edit is removed again then, and also when the delete is dropped because the item changed: the edit is a live text again. Every trash copy can be brought back, and bringing one back never replaces a live text. A trash copy that comes back stays in the trash for the rest of its 30 days. When the item is a tombstone on the server and this device holds no live note for its id, the trash copy comes back as the note: a new version with a count one higher than the higher of the count of the trash copy and any count the device has seen for the id, pushed with the tombstone's revision as `expected_revision` (the API restores the item). When another live note on this device has the path of the trash copy, the restored note gets the next free path (section 5). In every other case the item is live, on this device or on the server, and the trash copy does not replace the live text: it comes back as a conflict copy with a new id, as "Conflicts" below defines it, made from the text of the trash copy. When the live text of that id is the same text as the trash copy, line for line with the `dx-save-count` line left out, there is nothing to bring back: the live note stays and the trash copy stays in the trash for its 30 days. After 30 days a trash copy is gone.

A refused version and a replay are not a changed version: a delete this device made and has not pushed yet stays, and it is sent with the revision the server reports. That holds for a delete whose trash copies are on disk ("Deletes" below): a delete that could not make them was refused with a message, so no delete of that note is waiting to be sent. A delete that meets a changed version does not delete, whichever of the two kinds above the version is: a newer version, or a concurrent edit. The delete is dropped, the changed version stays, and the device that deleted sees the note again with the text of that version, marked: not deleted, because it changed on another device. Its own text is not lost: the trash copy of the delete is on disk, and it stays in the trash for its 30 days; a second copy of that container is not made. An edit that was not pushed at the time of the delete is a live text again: the trash copy made for it before the delete was sent is removed again. It is an edit the device holds while a version from the server brings the note back, so the three rules under "Conflicts" below hold for it. While the trash copy is in the trash, the third rule does not wait for room in the trash there and sends nothing to the trash: the container of the last version the device synced is in the trash as the trash copy of the delete. When the edit becomes a conflict copy, the note is marked: your edit is a conflict copy. This holds in both orders:

- The device learns of the tombstone from a pull or from a 409 body, for an item that has an edit it has not pushed yet. Either way it never drops the edit. The tombstone is a delete, so the container of the last version the device synced for that item goes to the trash first, as ciphertext, for its 30 days ("Deletes" below). When the trash cannot take that container and no copy of it is in the trash, this rule is not carried out: nothing is sent, the edit and that container stay on the device, and the note is marked: the trash is full. When that copy is on disk, or a copy of that container is in the trash already, it pushes its version again with the tombstone's revision as `expected_revision`, with a count one higher than any count it has seen for the id, and it marks the note: edited here after it was deleted on another device. When another live note on this device has its path, the pushed version gets the next free path.
- The device sends a delete and gets a 409, because the item changed. It drops the delete, takes the changed version, and marks the note: not deleted, because it changed on another device. The trash copy of the delete is not removed: it stays in the trash for its 30 days. An edit that is not pushed at the time of the delete is treated by the same three rules, as above: its own trash copy is removed again, and, while the trash copy is in the trash, the third rule does not wait for room in the trash there, because the container of the last version the device synced is in the trash as the trash copy of the delete.

**Conflicts.** Two devices can change one item from the same revision while at least one of them is offline. The device that finds the conflict (a 409 on a push, or a pulled change to an item it has edited itself) holds an edit it has not pushed, and the server holds a changed version of the same item. **Nothing is dropped silently.** A text that a device holds is never replaced by a version from the server without a trace. An edit that is only on the device is pushed, or it becomes a conflict copy; when the rule for it sends a container to the trash and the trash cannot take it, that rule is not carried out and the note is marked (under "Deletes" below). The last version it synced goes to the trash for its 30 days when a version from the server takes the note with another text, and the note is marked (above). The container a device had before a delete, or before a note came back, stays in the trash for its 30 days, also when the delete is dropped because the item changed. A version kept aside is not dropped without a mark. When another version takes its place, it goes to the trash for its 30 days, marked. When it is refused, it is not kept any more, and the note is marked. When the trash cannot take the one that makes room, the swap is not carried out: the new version is not kept aside and nothing is sent for it (above).

Version 1 merges nothing. A merge of two texts has to know which text was written after the other, and the save count cannot tell: an answer, and the push of a kept version (above), raise the count of a text that did not change. So a device compares texts, and it merges nothing. A conflict makes a conflict copy, except where section 9 says otherwise. On the concurrent road (above): a client makes at most ten conflict copies of the other versions of one id; beyond that limit, and when no copy can be named, the other version is kept aside on the device that found the conflict, and it is never dropped without a mark. And when the rule that would make the copy sends a container to the trash and the trash cannot take it, the rule is not carried out (under "When a version from the server takes the note" above). Two versions are the same text when they are equal line for line with the `dx-save-count` line left out.

- **The version from the server is the device's own text.** The push went through and the answer was lost, or another device made the same change. The device takes the version from the server as the note and keeps nothing else; the highest count it has seen for the id is then the count of that version.
- **The version from the server is the text the device's edit started from.** That is the version the device synced last, which it still holds. Only the save count differs: an answer, or a kept version, of a text the device already has. Nothing changed for the edit. The device keeps its edit, saves it once more with a count one higher than the highest of any count it has seen for the id, the count of the edit and the count of that version, and pushes it with the revision the server reports. No copy is made. The device remembers the container pushed over as answered, so it is a replay when it comes back ("A replay" above). When the device no longer holds the version its edit started from, it cannot tell, and the next rule holds.
- **Otherwise the two versions are different texts. The version already on the server keeps the item: its id and its path.** **The version that was only local becomes a conflict copy**: a new item with a new id, the text of the local version, the same tags and properties, `dx-conflict-copy-of` set to the id of the item it was split from, and save count 1. This holds whether the two versions changed the same line or different lines. The container of the last version the device synced goes to the trash for its 30 days, and the note is marked (above). When the trash cannot take that container and no copy of it is in the trash, this rule is not carried out (under "When a version from the server takes the note" above, and under "Deletes" below). When a copy of that container is in the trash already, this rule is carried out also when the trash is full, and it sends nothing to the trash.

So every device ends with the same two notes, whichever device made the copy, once every rule that waits for room in the trash is carried out. Beyond the limit of copies for one id on that road, the other version is on the device that found the conflict only: kept aside, or in its trash. While a rule is not carried out because the trash cannot take its container, the device keeps what it holds, sends nothing for it, and the note is marked (under "When a version from the server takes the note" above).

A later version of this format may add an optional `dx-` key with the hash of the text a save started from. With it, "written after ours" can be proven, and a line merge can be safe again. Until then a client of version 1 merges nothing.

**Name of a conflict copy.** Insert ` (conflict copy <date> <time> UTC)` before `.md`. `<date>` is `YYYY-MM-DD` and `<time>` is `HHMMSS`, read from the clock of the device that makes the copy at the moment it makes it:

`projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md`

When that path is taken (section 5), add ` 2`, ` 3` and so on after `UTC`. When the note had a title, the copy's title gets ` (conflict copy)` at its end.

**A create that gets a 409.** The id already exists on the server. When the item in the 409 body has the same text as the local one, the push went through and the answer was lost: the client adopts that item and keeps nothing else. Otherwise the same local state was restored twice, or another device holds that id: the client keeps its text as a conflict copy with a new id. A conflict copy is made once. When the create of the copy also gets a 409, the client stops, keeps the copy as a note that is not pushed, and marks it. When the server refuses a create because the vault is full (403 `item_limit_reached`), the copy or the note stays on the device as a note that is not pushed, marked, and the client makes no more creates in that run.

**Other answers to a write.** 429: every write counts against the limit of the API, 120 writes in a minute for one user; over it the server answers 429 with `Retry-After` and writes nothing. A client sends no write before the time `Retry-After` names, in that run and in every run after it until that time: the run ends there, nothing it holds is changed, the notes not pushed are marked: not pushed, the server asked to wait, and a later run sends the same again. A client never gives up a version or a delete for a 429. 413 `storage_limit`: the account's storage is full, and the server wrote nothing. The client keeps that version as a note that is not pushed, marks it, and makes no more pushes in that run (a delete counts as a push). A delete, and a push that does not grow the account, never get it. 413 `item_too_large`: the server wrote nothing. The client keeps that version as a note that is not pushed, marks it, and sends nothing more for it in that run. 404 `item_not_found`: a push with `expected_revision` of 1 or more gets it when the server holds no row for the id, or when the id is not a UUID. The client keeps what it holds and in the next run sends the version as a create; from there the rule for a create holds. A delete that gets it is through: the server holds no row, and the trash copy stays for its 30 days. A delete that answers 200 with no new change is through in the same way: the server holds the tombstone already.

**Other answers of the API (API.md).** 400: the server refused the request as malformed: on a push `bad_container`, `invalid_base64url`, `non_canonical_base64url`, `invalid_length` or `invalid_expected_revision`; on a delete `invalid_expected_revision`; on a pull `invalid_cursor` or `invalid_limit` (a number is ASCII digits only). On a write the client keeps what it holds as a note that is not pushed, marks it: not pushed, the server refused the request, and sends no more requests of that kind in that run. On a pull the run ends there and the cursor stays where it was. 401: the session or the key is missing or not valid. The run ends there, nothing it holds is changed, and the notes that are not pushed are marked: not pushed, sign in again. 403 `insufficient_scope` or `team_key_not_allowed`: the key cannot do what the request needs (`read` for a read, `write` for everything else; a team key never works on a vault). The client sends no more request that needs that right in that run, changes nothing it holds, and marks the notes that are not pushed: not pushed, the key is not allowed. 404 with the code `vault_not_found`: the vault id is not a UUID, or the server holds no vault with that id for this account. The client sends nothing more for that vault in that run, changes nothing it holds, keeps the vault on the device, and marks the notes that are not pushed: not pushed, the server does not hold this vault. Every 404 of the vault routes has a code, `vault_not_found` or `item_not_found`; a 404 with no code is not an answer of these routes, and there the client does the same. A request that gets no answer, or an answer of 500 or above: the run ends there, nothing it holds is changed, and a later run sends the same again. A client never gives up a version, a delete or a vault for any of these answers.

## 10. Folder form: export and import

An export is a zip of Markdown files. It opens into the folder tree of the vault.

This export is made on the device, from the notes it holds, after they are decrypted. It is not the export of the API (`GET /api/vaults/{vault_id}/export`), which the server makes from what it stores: encrypted containers and a manifest, with nothing decrypted. A client that offers both does not call them by one name. The import below does not read the export of the API: it skips its entries and lists them, so it creates nothing.

**Export.**

- One `.md` file for each live note, at its path. A note whose path is not valid is exported at `Unsorted/<id>.md`. Folders are made as needed. The zip has no wrapper folder, and it lists files only: it has no entries for folders.
- A file is the note text exactly as stored, front matter included: UTF-8 without a BOM, line ends LF.
- Tombstones are not exported, and nothing in the trash is. A conflict copy is a file like any other note.
- Nothing in an export is encrypted, and no note is left out because it breaks a rule in section 8. Such a note is exported as it is.

**Import.** An import takes one zip.

- Before it opens any entry, a client reads the zip's directory and refuses the import when it lists more than 50,000 entries, the most item rows a vault holds (section 3).
- A client reads the zip entry by entry and never decompresses the whole zip at once. It counts the bytes it really decompresses and stops the import when that real total passes 1 GiB, whatever the directory says. It decompresses each entry with a hard stop at the size limit of section 3. An entry whose real size differs from the size the directory gives is skipped and listed.
- An entry name is read as UTF-8 the way a file is (section 4). A name that is not valid UTF-8 is skipped. A name that starts with `./` has that part removed before it is checked.
- An entry is a note when its name is a valid path by section 5 after two steps: each segment is put in NFC, and a name that ends in `.md` or `.markdown`, in any mix of cases, ends in `.md`. Rule 7 is checked against the notes that exist and the notes this import has made so far. When it fails, the entry is skipped and listed. Every other entry is skipped and listed in the result of the import: images, names that start with a dot, and so on.
- The entry's path is the note's path. A `path` in the file's front matter that differs is replaced. A file without front matter gets a block with its `path` before its first line. A block without `path` gets one, with the entry's path as its first key. Line ends become LF.
- A file whose front matter cannot be read is imported as the second row of section 8 says a first save writes it, with `dx-save-count: 1` in the new block.
- **An import never replaces a note.** The test of the same text is made line for line with the `dx-save-count` line left out (section 9), between the live note and the file as this import would write it, with the `path` and `dx-save-count: 1` it adds. When a live note already has that path and the same text, the file is skipped and listed as already there; so a folder imported a second time copies nothing. When a live note has that path with a different text, the imported note gets the next free path: ` 2`, ` 3` and so on before `.md`.
- A file over the size limit, or whose text is not valid UTF-8, is skipped and listed.
- An import drops every `dx-` key that it does not write itself. An imported note gets a new id and `dx-save-count: 1`. Ids do not travel with an export.
- The result of an import lists each created note whose path equals the path of a live note once the characters of the category `Cf` and the characters that rule 3 of section 5 names are removed, as similar to that note.

**Round trip.** An export of a vault with at most 50,000 notes and at most 1 GiB of note text in all, imported into an empty vault, gives the same paths, the same bodies and the same user properties. Only the `dx-` keys start again, and a note without valid front matter comes back with its `path` set.

## 11. Rules for every client

A DropItX client must:

1. Create the id as section 2 says and keep it for the life of the item.
2. Seal every saved version with a new data key and the meta of section 3.
3. Give every version a save count in the form of section 9: the first version counts 1, and every save adds one.
4. Refuse a version that section 9 refuses, in a pull and in a 409 body alike, before it is shown or merged.
5. Compute the container size before it encrypts.
6. Follow the path rules, and never create a path that equals the path of a live note after NFC and full case folding.
7. Open a note that breaks a rule and show what is wrong (section 8), with the one exception of rule 4.
8. Turn a conflict into a conflict copy, and where section 9 sets its limit of copies, keep the other version aside or in the trash; when the rule sends a container to the trash and the trash cannot take it, carry out none of that rule and mark the note (section 9); merge nothing, and never drop a text (section 9).
9. Keep in the trash for 30 days the containers of a deleted item (the last version the device synced, and an edit not pushed at the time of the delete), the last version a device synced when a version from the server takes the note with another text, and a version kept aside that makes room for another (section 9). At most 1,000 trash copies and 1 GiB of trash in one vault: when a trash copy cannot be added, a rule that sends a container to the trash is not carried out: keep the note as it is, mark it, and, when the change came from the server, ask for the item again in every run until the rule is carried out (section 9).
10. Resolve links as section 7 says, and keep an unresolved link as it is written.
11. Show a conflict copy as one by `dx-conflict-copy-of`. A note without that key is never shown as a conflict copy, whatever its name.
12. Read the front matter as section 4 says: bounded before the parser, no anchor or alias, at most 32 levels deep, so that one bad note never stops a pull or an import.
13. Find links and body tags with a pass of its own that never waits for a Markdown parser (section 7).
14. On import, read entry by entry, count the bytes it really decompresses, decompress with a hard stop, and never replace a note (section 10).

A DropItX client must never:

15. Send to the server anything but a container, a wrapped key, an id, a revision or a cursor. Never a path, a title, a tag, a property, a link, a search term, an index or a preview.
16. Store plaintext at rest. A device keeps ciphertext in its cache. Decrypted notes and everything built from them live in memory, and only while the vault is unlocked. They also never go into the tab title, the URL, a worker's cache or storage, or an error reporter. A lock clears them from every page, dialog and worker.
17. Execute, render as HTML, or fetch anything because a note says so. The front matter, a path, a title, a tag and a link label are text. A `[[link]]` never loads a resource from the network. The body is Markdown rendered as text, and raw HTML is never rendered. An image in the body never causes a request: no remote image is fetched. A link in the body opens only on a click by the user on the rendered link, after a confirm, and only with the `http` and `https` schemes. Every other scheme stays text.
18. Write a path, a title, a tag, a property or note text to a log. A log line may hold ids, revisions, sizes, counts and error codes. An error message that quotes a note is not logged either: a client logs the code of an error and its line and column, never the message of the parser. Text that a command prints because the user asked for that note is output, not a log.
19. Send a fourth request to push one item, a version or a delete, in one sync run, whatever the server answers.

## 12. Changes to this document

This section is a history of the drafts. When the words of an entry and a rule of sections 1 to 11 differ, the rule holds.

Version 1, 17 Dec 2026: the first version, its second draft the same day after the first security review, and its third draft after the second review. The second draft closes what the first review found: the save count now refuses every replay, a delete keeps a trash copy, a zip is limited by what is really read, the front matter is bounded before the parser, and the body has its own rules. The third draft gives the refusal and the conflict copy an end (one answer per refused container, a replace only from revision 1, a copy only once, nothing pushed for a deleted note), says what a client keeps for each id, and closes nine small lines. The fourth draft (18 Dec 2026) follows a test with two, three and four devices that edit, delete and restore while offline: a valid version in a container a device never saw is a concurrent edit and not a replay, so it is never dropped (section 9); a note can come back after a delete; a trash copy never replaces a note that is back; and a restore, or an edit made after a delete, takes the next free path when another live note has its path.

The fifth draft (18 Dec 2026) follows two ways the CLI work found for a device to lose text under the fourth draft: a push-over raises the save count of a text that did not change, and a device can take a text for newer because its count is higher. A save count cannot tell which text is newer. So version 1 merges nothing: a device compares texts, a conflict makes a copy and never drops a text, a push-over is not a change for an edit, and nothing is dropped silently (section 9). A line merge can come back when an optional key holds the hash of the text a save started from.

The sixth draft (18 Dec 2026) follows a test of the web engine with a user's call made during a sync. A save written on a version the device no longer held could replace a newer version with no copy, and taking a delete back could drop an edit that was not pushed. Section 9 now says which version a save is written on, and what taking a delete back gives back.

The seventh draft (18 Dec 2026) follows the third security review. The item id is now inside the container, so a server cannot show one note's container under another note's id. Section 9 says which of two versions is newer and which is a concurrent edit, so two honest devices always agree; it bounds what a client sends and keeps for a bad server; and it fixes seven small lines (the order of the four cases of a save, the count after a note comes back, a restore of the same text, four characters that draw nothing, a tag with such a character, the same folder imported twice, and a block without a path).

The eighth draft (18 Dec 2026) follows the fourth security review. "Seen" keeps one meaning, the versions a device synced, so the web and the CLI read a save count the same way when two devices edit one note offline; a concurrent version with the same text as the note gets nothing (no save, no copy); after the first rule of Conflicts the highest count seen is the count of the version taken; after a delete only the first and the third rule of Conflicts hold for an edit made after the delete; and two small lines say where `path` is written in a block without one, and that both code bases read one revision of the fold table.

The ninth draft (18 Dec 2026) follows the fifth security review. After a push-over (the second rule of Conflicts) the edit is saved above the count of the version pushed over, and that container is remembered as answered; where this document says a count is one higher than any count seen, the count of the valid version from the server that made the save counts too; a concurrent version that has the text the edit started from makes no copy; and a new fold table is version 2, never a change in place.

The tenth draft (18 Dec 2026) follows the sixth security review, which found one Low line: the second rule of Conflicts now names its three numbers (the count of the edit too). The same draft makes seven notes of that review explicit: a container pushed over, or copied, on the concurrent road is remembered as answered; the ten copies are for one id, and the 100 versions kept aside cover refused versions too; a count above the version pushed over is not above every count another device has seen; the count of a return from the trash; a copy whose create the server refuses because the vault is full; the bound of three requests as rule 19; and the revision of the fold table by its SHA-256.

The eleventh draft (19 Dec 2026) follows the seventh security review, which passed, and the first review by the QA of another team, which failed the tenth draft: a device that held no edit lost its synced text when a version with a higher count took the note. Now the container of the last version a device synced goes to the trash for its 30 days, and the note is marked, when a version from the server takes the note with another text; a delete that is dropped because the item changed keeps its trash copy, and the note is marked; a version kept aside is never dropped and goes to the trash when it makes room for another; the word "always" is gone where the limit of ten copies for one id applies; the pull is described, because an item shows once, at its latest revision; 429, 413 `storage_limit` and 404 `item_not_found` have rules; the export of this document is told apart from the export of the API; an import takes up to 50,000 entries; and rules 8 and 9 say the same as section 9.

The twelfth draft (19 Dec 2026) follows the eighth security review, which found one Medium line: the trash had no bound. Now a client keeps at most 1,000 trash copies and 1 GiB of trash in one vault, and when a trash copy cannot be added, nothing is dropped: a version from the server does not take the note, a rule that sends a container to the trash is not carried out, a delete is refused with a message, and the note is marked: the trash is full. A version that does not open never goes to the trash. No container over the size limit of section 3 is kept aside or in the trash. The rule for 429 says that its time holds over runs and that the notes not pushed are marked. Rule 9 says the same as section 9.

The thirteenth draft (19 Dec 2026) follows the ninth security review, which found two Low lines in the words of the twelfth draft. Now a kept-aside swap that stops for a full trash is carried out in no part: the one kept aside stays, the new version is not kept aside, nothing is saved or pushed for it, and the other text stays on the server; the oldest kept aside is the one that makes room; and a change from the server that is not carried out, because a trash copy cannot be added, is asked for again (the read of one item) in every run until it is carried out, for at most 100 items in one run, the oldest first.

The fourteenth draft (19 Dec 2026) follows the tenth security review, which found one Low line in the words of the summaries: four sentences and rule 9 stopped a rule for a full trash, where the rules stop a rule only when the trash cannot take the container that rule sends there. Now those sentences and rule 9 say the condition of the rule, and the rule under "Deletes" names the version it stops: the one that needs that trash copy. So a full trash stops only a rule that needs a trash copy. A conflict copy whose rule needs no trash copy is still made; a version is still kept aside when that needs no trash copy; a version with the same text still changes nothing, and a new note still arrives.

The fifteenth draft (19 Dec 2026) follows the second review of the QA of another team, which found one major line and four minors, and the notes of the eleventh security review. Five summaries of a conflict copy (the first paragraph of "Conflicts", the paragraph on merging, the paragraph of the two notes, rule 8 and the entry above) now carry the stop of a rule that sends a container to the trash, and the mark "an earlier text is in the trash" is set only when its trash copy is on disk. The paragraph "When a version from the server takes the note" does not hold for a push-over: there no copy is made. An edit not pushed at the time of a delete that is dropped, because the item changed, is treated by the three rules of "Conflicts", and when it becomes a conflict copy the note says so; the edit goes to the trash only when the delete is carried out, as a trash copy of its own. Every trash copy can be brought back: as the note after a delete, and as a conflict copy while the item is live. A refused version never goes to the trash. The answers 400, 401, 403 of the key and 404 `vault_not_found` have rules, and so have 403 `item_limit_reached` on any create and a delete that answers 200 with no new change. A read that fails changes nothing, and rule 9 names the read.

The sixteenth draft (19 Dec 2026) follows the twelfth security review, which found one line of the class the QA of another team found: the last sentence of the paragraph "A newer version" stated the outcome of the third rule without the stop of a rule that sends a container to the trash. Now it carries the stop, and so does the third rule itself in its own words. Two cases say that no trash copy is made there, because the container the device had before the delete is in the trash already: a note that comes back after a delete with no edit, and an edit made after a delete that meets a version of another text.

The seventeenth draft (19 Dec 2026) follows the third review of the QA of another team, which found one major line and two minors, about a delete, its trash copy and the stop of a full trash. Section 9 now says at its start that every sentence that says what becomes of a text is under the two rules under "Deletes": the trash copy is written first, and a rule that needs a trash copy is not carried out when the trash cannot take it. An edit that meets a tombstone writes the trash copy of the delete before it is pushed over the tombstone, and nothing is sent when the trash cannot take it. The paragraph on a delete that meets a changed version holds for a delete whose trash copies are on disk. Every trash copy a delete needs is written when the user deletes, before anything is sent; the copy of an edit not pushed is removed again when that edit is live once more. A rule sends nothing to the trash, and does not wait, when a copy of that container is in the trash already: so it is for an edit made after a delete and for an edit at a delete that was dropped, and a version from the server takes the note then without waiting for room. A save that lands on another text no longer goes through the third rule. A trash copy that comes back stays in the trash for the rest of its 30 days. Rule 9 asks for the item again only for a change from the server. A request with no answer or an answer of 500 or above, and 413 `item_too_large`, have a rule.

Clearer wording (19 Dec 2026), after the fourth review by the QA of another team, which passed the seventeenth draft with one minor and notes. No rule changes. Two sentences under "Deletes" say that the third rule does not wait for room in the trash: the paragraph on a delete that meets a changed version, and its second case. Each says now that this holds while the trash copy of the delete is in the trash, as the third rule itself says. A path id that is not a UUID was said to answer 404 with no code. Every 404 of the vault routes has a code: a vault id that is not a UUID gets `vault_not_found`, and an item id that is not a UUID gets `item_not_found`.

A new optional key with the `dx-` prefix, a new client limit, or a clearer wording can be added in place, with a line here and its date. Any other change is version 2. A reader written for version 1 must still read every note written before the change.

## 13. Not in version 1

- Attachments: images and files inside a note. An import skips them and says so.
- Sharing a vault or a note with another user (Stage 3).
- A note id inside an exported file. Ids do not travel with an export (section 10).
- Markdown links as links, aliases, daily notes and the graph view.
- A check of the block id in `#^blockid`.
- A proof for a delete. A tombstone is a flag the server sets, and the trash (section 9) is what stands against a server that invents one.
