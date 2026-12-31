/**
 * The guard in front of the Markdown renderer. The parser is slow on some
 * shapes (tables of `|---|`, runs of `*`, `]`, `_` and `~`, `[[ ]]`, list
 * markers nested on one line, and `> ` quotes throw out of the parse at
 * 64 KiB), and the page cannot react, not even to a lock, while it parses.
 * So a body renders only while it is small, holds few of the trigger
 * characters and nests no line deeply. Past the guard the note is shown as
 * plain text in a wrapping `pre`.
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
