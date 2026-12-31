/**
 * A cheap look at a note body before it is parsed. Bodies past these limits
 * are known to be slow or to throw, so they are shown as plain text at once.
 * This is not what keeps the page able to react: the parse runs in a worker
 * with a time limit and a size limit (note-tree.ts, note-prepare.ts).
 */

export const MARKDOWN_MAX_BYTES = 65536;
export const MARKDOWN_MAX_TRIGGERS = 6000;
export const MARKDOWN_MAX_NESTING = 100;

const TRIGGERS = new Set(["|", "*", ">", "[", "]", "_", "~"]);
/** The next marker at the start of a line: a quote (group 1), a bullet or a list number. */
const MARKER = /[ \t]*(?:(>)|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))/y;

const encoder = new TextEncoder();

/** True when a line opens more than 100 lists inside one another. */
function nestsTooDeep(body: string): boolean {
  for (const line of body.split(/\r\n?|\n/)) {
    MARKER.lastIndex = 0;
    let depth = 0;
    for (let marker = MARKER.exec(line); marker !== null; marker = MARKER.exec(line)) {
      if (marker[1] === undefined && ++depth > MARKDOWN_MAX_NESTING) return true;
    }
  }
  return false;
}

/**
 * True when the UTF-8 length of `body` is at most 64 KiB, it holds at most
 * 6,000 of `|`, `*`, `>`, `[`, `]`, `_` and `~`, and no line starts more than
 * 100 nested lists.
 */
export function canRenderMarkdown(body: string): boolean {
  if (encoder.encode(body).byteLength > MARKDOWN_MAX_BYTES) return false;
  let triggers = 0;
  for (const character of body) {
    if (TRIGGERS.has(character)) {
      triggers += 1;
      if (triggers > MARKDOWN_MAX_TRIGGERS) return false;
    }
  }
  return !nestsTooDeep(body);
}
