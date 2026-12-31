/**
 * The guard in front of the Markdown renderer. The parser is slow on some
 * shapes (tables of `|---|`, runs of `*`, `[[ ]]`, and `> ` quotes throw out
 * of the parse at 64 KiB), so a body renders only while it is small and
 * holds few of the trigger characters. Past the guard the note is shown as
 * plain text in a wrapping `pre`.
 */

export const MARKDOWN_MAX_BYTES = 65536;
export const MARKDOWN_MAX_TRIGGERS = 6000;

const encoder = new TextEncoder();

/** True when the UTF-8 length of `body` is at most 64 KiB and it holds at most 6,000 of `|`, `*`, `>` and `[`. */
export function canRenderMarkdown(body: string): boolean {
  if (encoder.encode(body).byteLength > MARKDOWN_MAX_BYTES) return false;
  let triggers = 0;
  for (const character of body) {
    if (character === "|" || character === "*" || character === ">" || character === "[") {
      triggers += 1;
      if (triggers > MARKDOWN_MAX_TRIGGERS) return false;
    }
  }
  return true;
}
