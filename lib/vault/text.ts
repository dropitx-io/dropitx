/**
 * Note text decoding and front matter block splitting.
 * Spec: docs/vault-item-format.md sections 4 ("Encoding", "Reading the block
 * safely", "Size") and 8 (a block with no end).
 */

const UTF8_BOM = "\uFEFF";
const OPEN_LINE = "---";

/** The front matter block is at most 65,536 bytes (section 4, "Size"). */
export const FRONT_MATTER_LIMIT_BYTES = 65536;

export type DecodeResult =
  | { ok: true; text: string }
  | { ok: false; code: "utf8" };

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** Decode note bytes as UTF-8 with errors on; strip one leading BOM; turn CRLF and a lone CR into LF. */
export function decodeNoteText(bytes: Uint8Array): DecodeResult {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { ok: false, code: "utf8" };
  }
  if (text.startsWith(UTF8_BOM)) text = text.slice(UTF8_BOM.length);
  text = text.replace(/\r\n?/g, "\n");
  return { ok: true, text };
}

/**
 * The note text split into its front matter block and its body.
 * `problem` is "fm-no-end" when the text starts with a `---` line whose end
 * line is not inside the first 65,536 bytes; then the whole text is the body.
 */
export interface NoteTextSplit {
  /** YAML source between the two `---` lines, or null when there is no block inside the window. */
  block: string | null;
  /** The text after the block, or the whole text when there is no block. */
  body: string;
  problem: "fm-no-end" | null;
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function splitNoteText(text: string): NoteTextSplit {
  const firstNewline = text.indexOf("\n");
  const firstLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  if (firstLine !== OPEN_LINE) {
    return { block: null, body: text, problem: null };
  }
  if (firstNewline === -1) {
    return { block: null, body: text, problem: "fm-no-end" };
  }

  // Walk lines, counting bytes, until the end line or the 65,536-byte window is used up.
  let position = firstNewline + 1;
  let bytesBefore = firstNewline + 1; // the opening line including its newline
  while (bytesBefore <= FRONT_MATTER_LIMIT_BYTES) {
    const newline = text.indexOf("\n", position);
    const line = newline === -1 ? text.slice(position) : text.slice(position, newline);
    const lineBytes = byteLength(line) + (newline === -1 ? 0 : 1);
    if (line === OPEN_LINE) {
      const endByte = bytesBefore + lineBytes;
      if (endByte > FRONT_MATTER_LIMIT_BYTES) break;
      const block = text.slice(firstNewline + 1, position - 1);
      const body = newline === -1 ? "" : text.slice(newline + 1);
      return { block, body, problem: null };
    }
    bytesBefore += lineBytes;
    if (newline === -1) break;
    position = newline + 1;
  }
  return { block: null, body: text, problem: "fm-no-end" };
}
