/**
 * The vault export (docs/vault-item-format.md, section 10): the notes this
 * device holds, decrypted, as one zip of Markdown files. One file per live
 * note at its shown path — `Unsorted/<id>.md` when the path is not usable.
 * The pending version exports its latest local text (a draft that was never
 * saved is not in the store, so it is not in the zip); tombstones and the
 * trash never appear (the reads do not list them); a conflict copy is a
 * file like any other. A note whose container does not open is left out and
 * counted: it has no readable text. Two live notes on one path export by
 * the lowest `seq`, the next with ` 2` before `.md` (section 8); the inner
 * note of a rule-7 pair exports under the outer name with ` 2`
 * (`a.md 2/b.md`). The zip is built in memory while the vault is unlocked;
 * nothing is sent to the server.
 */
import { utf8Encode } from "../../crypto/bytes.ts";
import { foldCase } from "../fold.ts";
import type { VaultClient } from "../client.ts";
import type { NoteView } from "../read.ts";
import { ZipWriter, ZipWriterError } from "./zip-writer.ts";

export type ExportStop =
  | "locked"
  | "account-changed" // a read stopped: nothing was built
  | "cancelled" // the caller superseded this run: nothing is kept
  | "empty" // the vault has no readable live note
  | "too-many-notes" // past the classic zip's entry field
  | "too-large" // past the classic zip's 32-bit fields
  | "failed"; // anything else: nothing was built

export type ExportResult =
  | { ok: true; blob: Blob; fileName: string; written: number; unreadable: number; missing: number }
  | { ok: false; code: ExportStop };

export interface ExportProgress {
  done: number;
  total: number;
}

/** The classic zip's entry field is 16 bits; the vault holds at most 50,000 rows (section 3). */
const MAX_ENTRIES = 65_534;

/** Inserts ` n` before the final `.md`. Every exported path ends in `.md`. */
function withSuffix(path: string, n: number): string {
  return `${path.slice(0, path.length - 3)} ${n}.md`;
}

/**
 * The names the zip carries: the shown paths, with the two rename rules of
 * section 8 applied. The rule-7 pairing compares the folder prefixes
 * folded (section 5: two paths are the same path when NFC and full case
 * folding agree), so a pair that differs only by case still renames the
 * inner note; the walk strips one folder at a time, so the work grows with
 * the notes, not with their pairs. The same-path order is the lowest
 * `seq`, a never-pushed note last in its group, then by id. A rename that
 * still collides gets the next number.
 */
function assignNames(views: NoteView[]): Map<string, string> {
  const paths = views.map((view) => view.path as string);
  const foldedPaths = new Set(paths.map((path) => foldCase(path.normalize("NFC"))));
  const names = new Map<string, string>();
  for (const [index, view] of views.entries()) {
    const path = paths[index];
    const parts = path.split("/");
    let renamed = path;
    for (let k = 1; k < parts.length; k += 1) {
      const prefix = parts.slice(0, parts.length - k).join("/");
      if (foldedPaths.has(foldCase(prefix.normalize("NFC")))) {
        renamed = `${prefix} 2/${parts.slice(parts.length - k).join("/")}`;
        break; // the first hit strips the fewest folders: the longest outer
      }
    }
    names.set(view.id, renamed);
  }
  const groups = new Map<string, NoteView[]>();
  for (const view of views) {
    const name = names.get(view.id) as string;
    const key = foldCase(name.normalize("NFC"));
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [view]);
    else group.push(view);
  }
  const seqOf = (view: NoteView): number => (view.seq === undefined ? Number.MAX_SAFE_INTEGER : view.seq);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => seqOf(a) - seqOf(b) || (a.id < b.id ? -1 : 1));
    for (let n = 1; n < group.length; n += 1) names.set(group[n].id, withSuffix(names.get(group[n].id) as string, n + 1));
  }
  const taken = new Set<string>();
  for (const view of views) {
    let name = names.get(view.id) as string;
    let n = 2;
    while (taken.has(foldCase(name.normalize("NFC")))) name = withSuffix(name, n++);
    taken.add(foldCase(name.normalize("NFC")));
    names.set(view.id, name);
  }
  return names;
}

/** The download file name: the vault's name, or "vault", never a path. */
function fileNameOf(vaultName: string | null): string {
  const name = (vaultName ?? "").replace(/[\\/\u0000-\u001f\u007f]/g, "").trim();
  return `${name.length > 0 ? name : "vault"}.zip`;
}

export async function buildVaultZip(
  client: VaultClient,
  vaultId: string,
  vaultName: string | null,
  onProgress?: (progress: ExportProgress) => void,
  isCancelled?: () => boolean,
): Promise<ExportResult> {
  try {
    const listed = await client.notes(vaultId);
    if (!listed.ok) return { ok: false, code: listed.code };
    const views = listed.value;
    if (views.length > MAX_ENTRIES) return { ok: false, code: "too-many-notes" };
    const live = views.filter((view) => !view.unreadable);
    if (live.length === 0) return { ok: false, code: "empty" };
    const names = assignNames(live);
    const writer = new ZipWriter();
    let written = 0;
    let missing = 0;
    let unreadableCount = views.length - live.length;
    for (const view of live) {
      if (isCancelled?.()) return { ok: false, code: "cancelled" };
      const read = await client.noteText(vaultId, view.id);
      if (!read.ok) return { ok: false, code: read.code };
      const textView = read.value;
      // A note deleted between the list and its read: its tombstone came in
      // meanwhile, or the record is gone. Tombstones are not exported.
      if ("code" in textView || textView.pendingDelete) {
        missing += 1;
        continue;
      }
      // The list read opened the container, the text read did not: trust
      // the text read. An unreadable view has no text, never a 0-byte file.
      if (textView.unreadable) {
        unreadableCount += 1;
        continue;
      }
      writer.add(names.get(view.id) as string, utf8Encode(textView.text));
      written += 1;
      onProgress?.({ done: written, total: live.length });
    }
    const blob = new Blob(writer.finish() as unknown as BlobPart[], { type: "application/zip" });
    return { ok: true, blob, fileName: fileNameOf(vaultName), written, unreadable: unreadableCount, missing };
  } catch (error) {
    if (error instanceof ZipWriterError) {
      return { ok: false, code: error.code === "too-many-entries" ? "too-many-notes" : "too-large" };
    }
    return { ok: false, code: "failed" };
  }
}
