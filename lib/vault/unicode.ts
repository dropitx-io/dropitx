/**
 * Character classes shared by path, title and tag checks.
 * Spec: docs/vault-item-format.md sections 5 (rule 3), 6 and 9.
 */

/** Unicode White_Space, the separators "whitespace" refers to in the contract. */
const WHITESPACE = new Set([
  "\t", "\n", "\v", "\f", "\r", " ", "\u0085", "\u00a0", "\u1680",
  "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006",
  "\u2007", "\u2008", "\u2009", "\u200a", "\u2028", "\u2029", "\u202f",
  "\u205f", "\u3000",
]);

export function isWhitespaceChar(ch: string): boolean {
  return WHITESPACE.has(ch);
}

export function hasWhitespaceEnds(text: string): boolean {
  return text.length > 0 && (isWhitespaceChar(text[0]) || isWhitespaceChar(text[text.length - 1]));
}

export function trimWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWhitespaceChar(text[start])) start += 1;
  while (end > start && isWhitespaceChar(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/**
 * Rule 3 of section 5: the categories Cc, Cf, Cs, Zl, Zp; noncharacters
 * (U+FDD0..U+FDEF and U+FFFE/U+FFFF of every plane); variation selectors
 * (U+FE00..U+FE0F, U+E0100..U+E01EF); U+034F; U+180B..U+180F; the Hangul
 * fillers U+115F, U+1160, U+3164, U+FFA0; U+17B4 and U+17B5; U+2800; and
 * everything in U+FFF0..U+FFFB.
 */
const CC_CF_CS_ZL_ZP = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function isForbiddenPathChar(ch: string): boolean {
  const cp = ch.codePointAt(0) as number;
  if (CC_CF_CS_ZL_ZP.test(ch)) return true;
  if (cp >= 0xfdd0 && cp <= 0xfdef) return true; // noncharacters
  if ((cp & 0xffff) >= 0xfffe) return true; // U+FFFE/U+FFFF of every plane
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true; // variation selectors
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true; // variation selectors supplement
  if (cp === 0x34f) return true; // combining grapheme joiner
  if (cp >= 0x180b && cp <= 0x180f) return true; // Mongolian free variation selectors, FVS1 to FVS4
  if (cp === 0x115f || cp === 0x1160 || cp === 0x3164 || cp === 0xffa0) return true; // Hangul fillers
  if (cp === 0x17b4 || cp === 0x17b5) return true; // Khmer vowel inherent AQ and AA
  if (cp === 0x2800) return true; // braille pattern blank
  if (cp >= 0xfff0 && cp <= 0xfffb) return true; // unassigned and interlinear annotation
  return false;
}

export function hasForbiddenPathChar(text: string): boolean {
  for (const ch of text) if (isForbiddenPathChar(ch)) return true;
  return false;
}

/** Rule 4 of section 5: characters no segment may hold (`/` separates segments). */
const WINDOWS_CHARS = new Set("\\/:*?\"<>|#[]^".split(""));

export function isWindowsReservedChar(ch: string): boolean {
  return WINDOWS_CHARS.has(ch);
}

/** A tag character: letters (any script), digits, combining marks, `_`, `-`, `/` (section 6). */
const TAG_CHAR = /^[\p{L}\p{Nd}\p{M}_\-/]$/u;

export function isTagChar(ch: string): boolean {
  return TAG_CHAR.test(ch);
}

/** True when every code point of the text is in NFC (section 5, rule 2). */
export function isNfc(text: string): boolean {
  return text.normalize("NFC") === text;
}
