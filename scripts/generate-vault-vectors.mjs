// Generates lib/vault/vectors.json — the golden vectors for the vault item
// format, version 1 (docs/vault-item-format.md), shared with the CLI repo.
// Byte-exact cases (the 65,536-byte block edges, the 1 MiB body) are built
// here and asserted by byteLength below, never by hand.
// Run from the repo root: node scripts/generate-vault-vectors.mjs

import { readFileSync, writeFileSync } from "node:fs";

const bytes = (text) => Buffer.byteLength(text, "utf8");
const hexOf = (text) => Buffer.from(text, "utf8").toString("hex");
const enc = new TextEncoder();
const assertBytes = (text, want, label) => {
  const got = enc.encode(text).byteLength;
  if (got !== want) throw new Error(`${label}: ${got} bytes, want ${want}`);
};

const groups = {};

// V1 — decode: good UTF-8, a BOM, bad bytes, CRLF, a lone CR.
groups.V1 = [
  { name: "good utf-8", bytes: hexOf("héllo — UTF-8"), expect: { ok: true, text: "héllo — UTF-8" } },
  { name: "one BOM at the start", bytes: hexOf("\uFEFFhi"), expect: { ok: true, text: "hi" } },
  { name: "bad byte", bytes: "68" + "ff" + "69", expect: { ok: false, code: "utf8" } },
  { name: "CRLF and a lone CR", bytes: hexOf("a\r\nb\rc\n"), expect: { ok: true, text: "a\nb\nc\n" } },
  { name: "lone CR only", bytes: hexOf("a\rb"), expect: { ok: true, text: "a\nb" } },
];

// V2 — split: the block edges.
const pad = (n, ch = "x") => ch.repeat(n);
const endInsideText = `---\n${pad(65528)}\n---`;
assertBytes(`---\n${pad(65528)}`, 65532, "content before end line");
// end line "---" with no trailing newline: block bytes = 65532 + 4 = 65536 exactly.

const oneOver = `---\n${pad(65529)}\n---`;
assertBytes(`---\n${pad(65529)}`, 65533, "content before end line, one over");
// end line would start at 65533, block would end at 65537 — one byte over.

groups.V2 = [
  { name: "a good block", text: "---\npath: a.md\n---\nbody\n", expect: { block: "path: a.md", body: "body\n", problem: null } },
  { name: "no block", text: "just text\n", expect: { block: null, body: "just text\n", problem: null } },
  { name: "a block with no end", text: "---\npath: a.md\n", expect: { block: null, body: "---\npath: a.md\n", problem: "fm-no-end" } },
  {
    name: "end exactly inside 65,536 bytes (no trailing newline)",
    text: endInsideText,
    expect: { block: pad(65528), body: "", problem: null },
  },
  {
    name: "end one byte over 65,536",
    text: oneOver,
    expect: { block: null, body: oneOver, problem: "fm-no-end" },
  },
  { name: "--- then nothing", text: "---\n", expect: { block: null, body: "---\n", problem: "fm-no-end" } },
  { name: "--- alone", text: "---", expect: { block: null, body: "---", problem: "fm-no-end" } },
  { name: "closing line with a trailing space", text: "---\na: 1\n--- \nbody\n", expect: { block: null, body: "---\na: 1\n--- \nbody\n", problem: "fm-no-end" } },
  { name: "block ends at EOF", text: "---\na: 1\n---", expect: { block: "a: 1", body: "", problem: null } },
  { name: "opening line with a trailing space is no block", text: "--- \nbody\n", expect: { block: null, body: "--- \nbody\n", problem: null } },
];

// V3 — front matter read.
const fmExample = "path: projects/alpha/plan.md\ntitle: Alpha plan\ntags: [work, project/alpha]\ndx-save-count: 4\nowner: Dana\nestimate-days: 3\n";
groups.V3 = [
  {
    name: "the example of section 4",
    block: fmExample,
    expect: {
      ok: true,
      entries: [
        { key: "path", value: { kind: "string", value: "projects/alpha/plan.md" } },
        { key: "title", value: { kind: "string", value: "Alpha plan" } },
        { key: "tags", value: { kind: "list", items: [{ kind: "string", value: "work" }, { kind: "string", value: "project/alpha" }] } },
        { key: "dx-save-count", value: { kind: "number", value: 4 } },
        { key: "owner", value: { kind: "string", value: "Dana" } },
        { key: "estimate-days", value: { kind: "number", value: 3 } },
      ],
    },
  },
  { name: "an anchor", block: "a: &x 1\n", expect: { ok: false, code: "anchor" } },
  { name: "an alias", block: "a: *x\n", expect: { ok: false, code: "alias" } },
  { name: "a key twice", block: "a: 1\na: 2\n", expect: { ok: false, code: "duplicate-key" } },
  { name: "32 levels is good", block: `a: ${"[".repeat(31)}x${"]".repeat(31)}\n`, expect: { ok: true } },
  { name: "33 levels is bad", block: `a: ${"[".repeat(32)}x${"]".repeat(32)}\n`, expect: { ok: false, code: "depth" } },
  { name: "a tag outside the core schema", block: "a: !foo x\n", expect: { ok: false, code: "tag" } },
  { name: "a tag inside the core schema", block: "a: !!str 3\n", expect: { ok: true, entries: [{ key: "a", value: { kind: "string", value: "3" } }] } },
  { name: "a sequence instead of a mapping", block: "- 1\n- 2\n", expect: { ok: false, code: "not-mapping" } },
  { name: "a %YAML 1.1 directive", block: "%YAML 1.1\n---\na: 1\n", expect: { ok: false, code: "directive" } },
  { name: "a %YAML 1.2 directive", block: "%YAML 1.2\n---\na: 1\n", expect: { ok: false, code: "directive" } },
  { name: "a %TAG directive", block: "%TAG !x! tag:example.com,2000:\n---\na: 1\n", expect: { ok: false, code: "directive" } },
  { name: "a directive after a comment", block: "# note\n\n%YAML 1.1\n---\na: 1\n", expect: { ok: false, code: "directive" } },
  { name: "a percent inside a value is no directive", block: "a: 50%\n", expect: { ok: true, entries: [{ key: "a", value: { kind: "string", value: "50%" } }] } },
  { name: "a parser error", block: "a: [unclosed\n", expect: { ok: false, code: "parser" } },
  { name: "an empty block", block: "", expect: { ok: false, code: "not-mapping" } },
  {
    name: "nested values are kept as data",
    block: "meta:\n  x: 1\n  y: [true, null]\n",
    expect: {
      ok: true,
      entries: [
        { key: "meta", value: { kind: "map", entries: [
          { key: "x", value: { kind: "number", value: 1 } },
          { key: "y", value: { kind: "list", items: [{ kind: "boolean", value: true }, { kind: "null" }] } },
        ] } },
      ],
    },
  },
  { name: "canonical order over file order", block: "zprop: 1\ntitle: T\npath: a.md\ndx-extra: 2\ntags: t\n", expect: {
    ok: true,
    entries: [
      { key: "path", value: { kind: "string", value: "a.md" } },
      { key: "title", value: { kind: "string", value: "T" } },
      { key: "tags", value: { kind: "string", value: "t" } },
      { key: "dx-extra", value: { kind: "number", value: 2 } },
      { key: "zprop", value: { kind: "number", value: 1 } },
    ],
  } },
];

// V4 — front matter write.
groups.V4 = [
  {
    name: "the order of section 4",
    model: { entries: [
      { key: "path", value: { kind: "string", value: "projects/alpha/plan.md" } },
      { key: "title", value: { kind: "string", value: "Alpha plan" } },
      { key: "tags", value: { kind: "list", items: [{ kind: "string", value: "work" }, { kind: "string", value: "project/alpha" }] } },
      { key: "dx-save-count", value: { kind: "number", value: 4 } },
      { key: "owner", value: { kind: "string", value: "Dana" } },
    ] },
    expect: "---\npath: projects/alpha/plan.md\ntitle: Alpha plan\ntags: [work, project/alpha]\ndx-save-count: 4\nowner: Dana\n---\n",
  },
  {
    name: "strings YAML would read as another type are quoted",
    model: { entries: [
      { key: "k1", value: { kind: "string", value: "3" } },
      { key: "k2", value: { kind: "string", value: "true" } },
      { key: "k3", value: { kind: "string", value: "2026-12-17" } },
      { key: "k4", value: { kind: "string", value: "null" } },
      { key: "k5", value: { kind: "string", value: "#x" } },
      { key: "k6", value: { kind: "string", value: "a: b" } },
      { key: "k7", value: { kind: "string", value: "" } },
      { key: "k8", value: { kind: "string", value: " x" } },
    ] },
    expect: '---\nk1: "3"\nk2: "true"\nk3: "2026-12-17"\nk4: "null"\nk5: "#x"\nk6: "a: b"\nk7: ""\nk8: " x"\n---\n',
  },
  {
    name: "plain strings stay plain",
    model: { entries: [
      { key: "path", value: { kind: "string", value: "a.md" } },
      { key: "dx-save-count", value: { kind: "number", value: 1 } },
    ] },
    expect: "---\npath: a.md\ndx-save-count: 1\n---\n",
  },
  {
    name: "strings YAML 1.1 would read as another type are quoted",
    model: { entries: [
      { key: "k1", value: { kind: "string", value: "yes" } },
      { key: "k2", value: { kind: "string", value: "no" } },
      { key: "k3", value: { kind: "string", value: "on" } },
      { key: "k4", value: { kind: "string", value: "off" } },
      { key: "k5", value: { kind: "string", value: "true" } },
      { key: "k6", value: { kind: "string", value: "false" } },
      { key: "k7", value: { kind: "string", value: "null" } },
      { key: "k8", value: { kind: "string", value: "~" } },
      { key: "k9", value: { kind: "string", value: "2026-12-17" } },
      { key: "k10", value: { kind: "string", value: "12:30" } },
      { key: "k11", value: { kind: "string", value: "0x10" } },
      { key: "k12", value: { kind: "string", value: "0o17" } },
      { key: "k13", value: { kind: "string", value: "007" } },
      { key: "k14", value: { kind: "string", value: "1_000" } },
      { key: "k15", value: { kind: "string", value: ".inf" } },
      { key: "k16", value: { kind: "string", value: ".nan" } },
      { key: "k17", value: { kind: "string", value: "1:30" } },
    ] },
    expect: '---\nk1: "yes"\nk2: "no"\nk3: "on"\nk4: "off"\nk5: "true"\nk6: "false"\nk7: "null"\nk8: "~"\nk9: "2026-12-17"\nk10: "12:30"\nk11: "0x10"\nk12: "0o17"\nk13: "007"\nk14: "1_000"\nk15: ".inf"\nk16: ".nan"\nk17: "1:30"\n---\n',
  },
  {
    name: "an out-of-order model is written in the canonical order",
    model: { entries: [
      { key: "zprop", value: { kind: "number", value: 9 } },
      { key: "tags", value: { kind: "list", items: [{ kind: "string", value: "work" }] } },
      { key: "dx-extra", value: { kind: "number", value: 2 } },
      { key: "title", value: { kind: "string", value: "T" } },
      { key: "owner", value: { kind: "string", value: "Dana" } },
      { key: "path", value: { kind: "string", value: "a.md" } },
    ] },
    expect: "---\npath: a.md\ntitle: T\ntags: [work]\ndx-extra: 2\nzprop: 9\nowner: Dana\n---\n",
  },
];

// V4 round trips — read → write → read gives the same model.
groups.V4R = [
  { name: "the section 4 example", note: `---\n${fmExample}---\n# Alpha plan\n\nSee [[projects/alpha/risks|the risks]].\n` },
  { name: "a new note", note: "---\npath: inbox/note.md\ndx-save-count: 1\n---\nhello\n" },
  { name: "a single-string tags", note: "---\npath: a.md\ntags: work\n---\n" },
  { name: "nested data", note: "---\npath: b.md\nmeta:\n  x: 1\n  y: [true, null]\n---\nbody\n" },
  { name: "every scalar type", note: '---\npath: c.md\ns: str\nn: -12.5\nb: false\nz: null\nl: [a, 2, true, null]\nempty: ""\n---\n' },
];

// V5 — paths.
const seg255 = pad(252) + ".md";
assertBytes(seg255, 255, "seg255");
const seg256 = pad(253) + ".md";
assertBytes(seg256, 256, "seg256");
const path1024 = [pad(255), pad(255), pad(255), pad(251), "a.md"].join("/");
assertBytes(path1024, 1024, "path1024");
const path1025 = [pad(255), pad(255), pad(255), pad(252), "a.md"].join("/");
assertBytes(path1025, 1025, "path1025");

groups.V5 = [
  { name: "a note at the root", path: "plan.md", expect: { valid: true } },
  { name: "two folders", path: "projects/alpha/plan.md", expect: { valid: true } },
  { name: "spaces and a capital", path: "projects alpha/Plan 2.md", expect: { valid: true } },
  { name: "a slash at the start", path: "/plan.md", expect: { valid: false, rule: 1, code: "leading-slash" } },
  { name: "an empty segment", path: "projects//plan.md", expect: { valid: false, rule: 1, code: "empty-segment" } },
  { name: "a segment that starts with a dot", path: "projects/../plan.md", expect: { valid: false, rule: 2, code: "dot-start" } },
  { name: "a question mark", path: "ideas/what?.md", expect: { valid: false, rule: 4, code: "windows-char" } },
  { name: "brackets", path: "ideas/[draft].md", expect: { valid: false, rule: 4, code: "windows-char" } },
  { name: "not .md", path: "notes/plan.markdown", expect: { valid: false, rule: 5, code: "extension" } },
  { name: "aux.md", path: "aux.md", expect: { valid: false, rule: 5, code: "device-name" } },
  { name: "nul.x.md", path: "nul.x.md", expect: { valid: false, rule: 5, code: "device-name" } },
  { name: "com superscript", path: "com\u00b9.md", expect: { valid: false, rule: 5, code: "device-name" } },
  { name: "device in upper case", path: "AUX.md", expect: { valid: false, rule: 5, code: "device-name" } },
  { name: "a stem that is not a device", path: "myaux.x.md", expect: { valid: true } },
  { name: "empty", path: "", expect: { valid: false, rule: 1, code: "empty" } },
  { name: "a slash at the end", path: "notes/", expect: { valid: false, rule: 1, code: "trailing-slash" } },
  { name: "a dotfile", path: ".hidden.md", expect: { valid: false, rule: 2, code: "dot-start" } },
  { name: "edge whitespace", path: "notes /plan.md", expect: { valid: false, rule: 2, code: "edge-whitespace" } },
  { name: "not in NFC", path: "caf\u00e9s.md", expect: { valid: true } },
  { name: "NFD form", path: "cafe\u0301s.md", expect: { valid: false, rule: 2, code: "not-nfc" } },
  { name: "upper-case .MD", path: "plan.MD", expect: { valid: false, rule: 5, code: "extension" } },
  { name: "a segment of 255 bytes", path: seg255, expect: { valid: true } },
  { name: "a segment of 256 bytes", path: seg256, expect: { valid: false, rule: 2, code: "segment-bytes" } },
  { name: "a path of 1,024 code points", path: path1024, expect: { valid: true } },
  { name: "a path of 1,025 code points", path: path1025, expect: { valid: false, rule: 6, code: "too-many-code-points" } },
];

// Every character of rule 3.
const rule3Chars = [
  ["control NUL", "\u0000"],
  ["format zero width space", "\u200b"],
  ["lone surrogate", "\ud800"],
  ["line separator", "\u2028"],
  ["paragraph separator", "\u2029"],
  ["noncharacter U+FDD0", "\ufdd0"],
  ["plane-1 noncharacter U+1FFFE", "\u{1FFFE}"],
  ["variation selector U+FE0F", "\ufe0f"],
  ["variation selector U+E0100", "\u{e0100}"],
  ["combining grapheme joiner U+034F", "\u034f"],
  ["Mongolian variation U+180B", "\u180b"],
  ["Hangul filler U+115F", "\u115f"],
  ["Hangul filler U+1160", "\u1160"],
  ["Hangul filler U+3164", "\u3164"],
  ["Hangul filler U+FFA0", "\uffa0"],
];
groups.V5C = rule3Chars.map(([name, ch]) => ({
  name: `rule 3: ${name}`,
  path: `a${ch}b.md`,
  expect: { valid: false, rule: 3, code: "forbidden-char" },
}));

// The rule 7 vectors of round 4 (r5: no folder of the path is a live note,
// no live note is in a folder of the path) and the readNote rows.
// kind "rule7": pathMeetsRule7(P, live) must equal expect.
// kind "live":  isLivePath(P, live) must equal expect.
// kind "notes": every path is a note read against the prepared object of all
//               the given paths; expect is the problems each read reports.
groups.V5R7 = [
  { name: "a folder of the path is a live note", kind: "rule7", path: "a.md/b.md", livePaths: ["a.md"], expect: false },
  { name: "the path is a folder of a live note", kind: "rule7", path: "a.md", livePaths: ["a.md/b.md"], expect: false },
  { name: "a folder two deep is a live note", kind: "rule7", path: "x/a.md/b.md", livePaths: ["x/a.md"], expect: false },
  { name: "a folder that folds is a live note", kind: "rule7", path: "A.MD/b.md", livePaths: ["a.md"], expect: false },
  { name: "a file name that is another note is free", kind: "rule7", path: "a.md/b.md", livePaths: ["b.md"], expect: true },
  { name: "a file name that is a root note is free", kind: "rule7", path: "notes/plan.md", livePaths: ["plan.md"], expect: true },
  { name: "a folder of a folder is free", kind: "rule7", path: "x/y/z.md", livePaths: ["x/a.md"], expect: true },
  { name: "rule 7 folds: the same-path case belongs to isLivePath", kind: "rule7", path: "Projects/plan.md", livePaths: ["projects/plan.md"], expect: true },
  { name: "a free path and isLivePath false", kind: "rule7", path: "d.md", livePaths: ["z.md"], expect: true, live: false },
  {
    name: "an ordinary vault flags nothing",
    kind: "notes",
    livePaths: ["a.md", "b/c.md", "b/d.md"],
    expect: { "a.md": [], "b/c.md": [], "b/d.md": [] },
  },
  {
    name: "a note and its folder clash",
    kind: "notes",
    livePaths: ["a.md", "a.md/b.md"],
    expect: { "a.md": ["path-rule7"], "a.md/b.md": ["path-rule7"] },
  },
  {
    name: "one path in two foldings is a duplicate",
    kind: "notes",
    livePaths: ["plan.md", "PLAN.md"],
    expect: { "plan.md": ["duplicate-path"], "PLAN.md": ["duplicate-path"] },
  },
];

// V6 — fold.
groups.V6 = [
  { name: "straße and strasse", a: "stra\u00dfe.md", b: "strasse.md", same: true },
  { name: "fi and the ligature", a: "fi.md", b: "\ufb01.md", same: true },
  { name: "ffl and the ligature", a: "ffl.md", b: "\ufb04.md", same: true },
  { name: "final sigma and sigma", a: "\u03c2.md", b: "\u03c3.md", same: true },
  { name: "Plan and plan", a: "Plan.md", b: "plan.md", same: true },
  { name: "capital sharp s and ss", a: "\u1e9e.md", b: "ss.md", same: true },
  { name: "different folders stay different", a: "projects/alpha/Plan.md", b: "projects/beta/plan.md", same: false },
  { name: "unrelated names stay different", a: "stra\u00dfe.md", b: "strase.md", same: false },
];

// V7 — tags.
groups.V7 = [
  { name: "valid tags", tags: ["work", "project/alpha", "\u00e9cole", "\u65e5\u672c\u8a9e", "a-b_c/d", pad(99) + "x"], expectValid: true },
  { name: "empty", tags: [""], expectValid: false, code: "empty" },
  { name: "all digits", tags: ["2026"], expectValid: false, code: "all-digits" },
  { name: "101 code points", tags: [pad(100) + "x"], expectValid: false, code: "too-long" },
  { name: "a space", tags: ["a b"], expectValid: false, code: "charset" },
  { name: "double slash", tags: ["a//b"], expectValid: false, code: "slash" },
  { name: "slash at the start", tags: ["/a"], expectValid: false, code: "slash" },
  { name: "slash at the end", tags: ["a/"], expectValid: false, code: "slash" },
  { name: "not in NFC", tags: ["e\u0301cole"], expectValid: false, code: "not-nfc" },
  { name: "a stray character", tags: ["a$b"], expectValid: false, code: "charset" },
];
groups.V7B = [
  { name: "the body line of section 6", body: "Status: #project/alpha #wip. Not tags: #2026, a#b, \\#x.\n", expect: ["project/alpha", "wip"] },
  { name: "a tag in a code fence", body: "```\n#fenced\n```\n\n#real\n", expect: ["real"] },
  { name: "a tag in inline code", body: "a `#code` b #real\n", expect: ["real"] },
  { name: "line start and after whitespace", body: "#first line\nsecond #second\nthird#not\n", expect: ["first", "second"] },
  { name: "escaped with one backslash", body: "\\#no\n", expect: [] },
  { name: "two backslashes leave the tag on", body: "\\\\#yes\n", expect: ["yes"] },
  { name: "cap of 1,000", body: Array.from({ length: 1001 }, (_, i) => `#t${i} `).join("") + "#notcounted", expectCount: 1000 },
];
groups.V7F = [
  { name: "a list", value: { kind: "list", items: [{ kind: "string", value: "work" }, { kind: "string", value: "project/alpha" }] }, expect: ["work", "project/alpha"] },
  { name: "one string as a list of one", value: { kind: "string", value: "work" }, expect: ["work"] },
  { name: "duplicates removed keeping the first", value: { kind: "list", items: [{ kind: "string", value: "Work" }, { kind: "string", value: "WORK" }, { kind: "string", value: "work" }] }, expect: ["Work"] },
  { name: "invalid tags left out", value: { kind: "list", items: [{ kind: "string", value: "good" }, { kind: "string", value: "2026" }, { kind: "number", value: 3 }] }, expect: ["good"] },
  { name: "cap of 100", value: { kind: "list", items: Array.from({ length: 101 }, (_, i) => ({ kind: "string", value: `t${i}` })) }, expectCount: 100 },
];

// V8 — links.
groups.V8 = [
  { name: "a link by name", body: "see [[plan]] here", expect: [{ target: "plan", label: null, part: null, embed: false }] },
  { name: "a link by full path", body: "[[projects/alpha/plan]]", expect: [{ target: "projects/alpha/plan", label: null, part: null, embed: false }] },
  { name: "the optional .md", body: "[[projects/alpha/plan.md]]", expect: [{ target: "projects/alpha/plan", label: null, part: null, embed: false }] },
  { name: "a label", body: "[[plan|the plan]]", expect: [{ target: "plan", label: "the plan", part: null, embed: false }] },
  { name: "a heading part", body: "[[plan#Monday]]", expect: [{ target: "plan", label: null, part: "Monday", embed: false }] },
  { name: "a block part", body: "[[plan#^abc123]]", expect: [{ target: "plan", label: null, part: "^abc123", embed: false }] },
  { name: "all parts together", body: "[[projects/alpha/plan#Monday|the plan]]", expect: [{ target: "projects/alpha/plan", label: "the plan", part: "Monday", embed: false }] },
  { name: "an embed", body: "![[plan]]", expect: [{ target: "plan", label: null, part: null, embed: true }] },
  { name: "one backslash turns the link off", body: "\\[[plan]]", expect: [] },
  { name: "two backslashes leave it on", body: "\\\\[[plan]]", expect: [{ target: "plan", label: null, part: null, embed: false }] },
  { name: "no closing is text", body: "[[plan", expect: [] },
  { name: "a target of 1,024 code points", body: `[[${pad(1024)}]]`, expect: [{ target: pad(1024), label: null, part: null, embed: false }] },
  { name: "a target of 1,025 code points", body: `[[${pad(1025)}]]`, expect: [] },
  { name: "the link ends at the first ]]", body: "[[a]]]]", expect: [{ target: "a", label: null, part: null, embed: false }] },
  { name: "none in a code fence", body: "```\n[[plan]]\n```\n", expect: [] },
  { name: "none in inline code", body: "`[[plan]]`", expect: [] },
  { name: "cap of 1,000", body: Array.from({ length: 1001 }, () => "[[a]] ").join(""), expectCount: 1000 },
];

// V9 — resolution against the live notes of the brief.
const live9 = ["projects/alpha/plan.md", "notes/plan.md", "Standup.md"];
groups.V9 = [
  { name: "a name two notes hold", target: "plan", livePaths: live9, expect: { ok: false, reason: "ambiguous" } },
  { name: "full path without .md", target: "projects/alpha/plan", livePaths: live9, expect: { ok: true, path: "projects/alpha/plan.md" } },
  { name: "full path with .md", target: "projects/alpha/plan.md", livePaths: live9, expect: { ok: true, path: "projects/alpha/plan.md" } },
  { name: "full path folded", target: "Projects/Alpha/Plan", livePaths: live9, expect: { ok: true, path: "projects/alpha/plan.md" } },
  { name: "a name one note holds, exact", target: "Standup", livePaths: live9, expect: { ok: true, path: "Standup.md" } },
  { name: "a name one note holds, folded", target: "standup", livePaths: live9, expect: { ok: true, path: "Standup.md" } },
  { name: "a path fragment", target: "alpha/plan", livePaths: live9, expect: { ok: false, reason: "missing" } },
  { name: "no such note", target: "nope", livePaths: live9, expect: { ok: false, reason: "missing" } },
  { name: "a target with spaces and .md takes the exact stem step", target: " plan.md ", livePaths: ["plan.md", "PLAN.md"], expect: { ok: true, path: "plan.md" } },
];

// V10 — the save count.
groups.V10 = [
  { name: "1", raw: "1", expect: { ok: true, value: 1 } },
  { name: "4", raw: "4", expect: { ok: true, value: 4 } },
  { name: "the maximum", raw: "9007199254740991", expect: { ok: true, value: 9007199254740991 } },
  { name: "zero", raw: "0", expect: { ok: false, code: "form" } },
  { name: "a leading zero", raw: "01", expect: { ok: false, code: "form" } },
  { name: "an octal-looking form", raw: "017", expect: { ok: false, code: "form" } },
  { name: "a plus sign", raw: "+1", expect: { ok: false, code: "form" } },
  { name: "a minus sign", raw: "-1", expect: { ok: false, code: "form" } },
  { name: "an underscore", raw: "1_000", expect: { ok: false, code: "form" } },
  { name: "a point", raw: "1.0", expect: { ok: false, code: "form" } },
  { name: "an exponent", raw: "1e3", expect: { ok: false, code: "form" } },
  { name: "hex", raw: "0x10", expect: { ok: false, code: "form" } },
  { name: "one over the maximum", raw: "9007199254740992", expect: { ok: false, code: "too-large" } },
  { name: "far over the maximum", raw: "99999999999999999999", expect: { ok: false, code: "too-large" } },
  { name: "a word", raw: "yes", expect: { ok: false, code: "form" } },
  { name: "the empty string", raw: "", expect: { ok: false, code: "form" } },
];

// V11 — container size. The meta of section 3 with path plan.md.
const meta = '{"v":1,"name":"plan.md","mime":"text/markdown","kind":"text"}';
const metaLen = bytes(meta);
// plain_len is 4 + metaLen + textLen; the container is 16 + plain_len + 32 × ceil(plain_len / 1048576).
let plainMax = 0;
while (16 + (plainMax + 1) + 32 * Math.ceil((plainMax + 1) / 1048576) <= 10 * 1048576) plainMax += 1;
const textMax = plainMax - 4 - metaLen;
assertBytes(meta, 61, "meta length");
if (16 + plainMax + 32 * Math.ceil(plainMax / 1048576) !== 10 * 1048576) throw new Error("boundary math wrong");
groups.V11 = [
  { name: "an empty plaintext", plainLength: 0, expect: 16 },
  { name: "one full chunk", plainLength: 1048576, expect: 16 + 1048576 + 32 },
  { name: "one byte into the second chunk", plainLength: 1048577, expect: 16 + 1048577 + 64 },
  { name: "a text that fills the container to exactly 10 MiB", metaBytes: metaLen, textLength: textMax, expectFits: true },
  { name: "one byte more", metaBytes: metaLen, textLength: textMax + 1, expectFits: false },
];

// V12 — names.
groups.V12 = [
  {
    name: "the conflict copy path of section 9",
    path: "projects/alpha/plan.md",
    dateMs: Date.UTC(2026, 11, 17, 14, 30, 5),
    expect: "projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md",
  },
  {
    name: "its taken form",
    path: "projects/alpha/plan.md",
    dateMs: Date.UTC(2026, 11, 17, 14, 30, 5),
    taken: ["projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md"],
    expectFree: "projects/alpha/plan (conflict copy 2026-12-17 143005 UTC 2).md",
  },
  {
    name: "nextFreePath up to 4",
    path: "plan.md",
    taken: ["plan.md", "plan 2.md", "PLAN 3.md"],
    expectFree: "plan 4.md",
  },
  { name: "unsortedPath", id: "3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e", expect: "Unsorted/3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e.md" },
];

// V13 — hostile input.
const aliasLines = [];
aliasLines.push("a0: &a0 [x, y]\n");
for (let i = 1; i <= 8; i += 1) {
  aliasLines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}, *a${i - 1}, *a${i - 1}]\n`);
}
const aliasBody = aliasLines.join("");
const commentPad = 340 - bytes(aliasBody) - 3; // "# " + pad + "\n" is pad + 3 bytes
if (commentPad < 0) throw new Error("alias block already over 340 bytes");
const aliasBlock = "# " + "x".repeat(commentPad) + "\n" + aliasBody;
const aliasNote = `---\n${aliasBlock}---\nbody\n`;
assertBytes(aliasBlock, 340, "alias block");

const deepContent = "# pad\n" + "a: " + "[".repeat(39) + "]".repeat(39) + "\n";
const deepPadding = 65528 - bytes(deepContent);
if (deepPadding < 0) throw new Error("deep block content already over the limit");
const deepLines = [];
let remaining = deepPadding;
while (remaining > 0) {
  if (remaining >= 4) {
    const take = Math.min(remaining, 120);
    deepLines.push("# " + "x".repeat(take - 3) + "\n");
    remaining -= take;
  } else {
    deepLines.push("#\n");
    remaining -= 2;
  }
}
const deepBlock = deepLines.join("") + deepContent;
assertBytes(deepBlock, 65528, "deep block content");
const deepNote = `---\n${deepBlock}---\nbody\n`;

const links64k = "[[".repeat(32768);
assertBytes(links64k, 65536, "64 KiB of [[");
const longTarget = "[[" + "a".repeat(1048576) + "]]";

// R1 round 2: the linear pass, proven with a time bound on 1 MiB inputs.
const MIB = 1048576;
const bracketsNoClose = "[[ ]".repeat(MIB / 4);
assertBytes(bracketsNoClose, MIB, "1 MiB of [[ ]");
const bracketX = "[[x]".repeat(MIB / 4);
assertBytes(bracketX, MIB, "1 MiB of [[x]");
const links1mib = "[[a]]".repeat(MIB / 5) + "[[a";
assertBytes(links1mib, 209715 * 5 + 3, "1 MiB of [[a]]");
const openBracketOnly = "[".repeat(MIB);
assertBytes(openBracketOnly, MIB, "1 MiB of [");
const backslashOnly = "\\".repeat(MIB);
assertBytes(backslashOnly, MIB, "1 MiB of backslashes");
const escapedTags = "\\#a ".repeat(MIB / 4);
assertBytes(escapedTags, MIB, "1 MiB of \\#a ");
const hashesOnly = "#".repeat(MIB);
assertBytes(hashesOnly, MIB, "1 MiB of #");

groups.V13 = [
  { name: "64 KiB of [[ gives at most 1,000 links", body: links64k, kind: "links", maxLinks: 1000, maxMs: 500 },
  { name: "a 9-level alias block is unreadable", note: aliasNote, kind: "note-unreadable", maxMs: 100 },
  { name: "a 65,536-byte flow block 40 levels deep is unreadable", note: deepNote, kind: "note-unreadable" },
  { name: "[[ plus 1 MiB and ]] is text", body: longTarget, kind: "links", maxLinks: 0, maxMs: 500 },
  { name: "1 MiB of [[ ] with a ] every four characters and no ]] is text", body: bracketsNoClose, kind: "links", maxLinks: 0, maxMs: 500 },
  { name: "1 MiB of [[x] with no ]] is text", body: bracketX, kind: "links", maxLinks: 0, maxMs: 500 },
  { name: "1 MiB of [[a]] gives 1,000 links and nothing more", body: links1mib, kind: "links", linksCount: 1000, maxMs: 500 },
  { name: "1 MiB of [ alone is text", body: openBracketOnly, kind: "links", maxLinks: 0, maxMs: 500 },
  { name: "1 MiB of backslashes alone is text", body: backslashOnly, kind: "links", maxLinks: 0, maxMs: 500 },
  { name: "1 MiB of \\#a escaped tags are no tags", body: escapedTags, kind: "body-tags", maxTags: 0, maxMs: 500 },
  { name: "1 MiB of # alone is no tag", body: hashesOnly, kind: "body-tags", maxTags: 0, maxMs: 500 },
];

// V14 — one note per row of section 8.
const ID = "3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e";
groups.V14 = [
  {
    name: "row 1: no front matter at byte 0",
    id: ID, note: "# Just text\n\nbody\n",
    expect: { shownPath: `Unsorted/${ID}.md`, problems: ["no-front-matter"], marked: true, body: "# Just text\n\nbody\n" },
  },
  {
    name: "row 2: the front matter cannot be read",
    id: ID, note: "---\na: *x\n---\nbody\n",
    expect: { shownPath: `Unsorted/${ID}.md`, problems: ["front-matter-unreadable"], marked: true, body: "body\n" },
  },
  {
    name: "row 3: the path breaks a rule",
    id: ID, note: "---\npath: /abs.md\ndx-save-count: 1\nowner: Dana\n---\nbody\n",
    expect: { shownPath: `Unsorted/${ID}.md`, problems: ["path-invalid"], marked: true, title: ID },
  },
  {
    name: "row 4: two live notes break rule 7",
    id: ID, note: "---\npath: a.md/b.md\ndx-save-count: 1\n---\nbody\n", livePaths: ["a.md"],
    expect: { shownPath: "a.md/b.md", problems: ["path-rule7"], marked: true },
  },
  {
    name: "row 5: the save count has another form",
    id: ID, note: "---\npath: a.md\ndx-save-count: 017\n---\nbody\n",
    expect: { shownPath: "a.md", problems: ["save-count-invalid"], marked: true, saveCountOk: false },
  },
  {
    name: "row 6: the meta name differs",
    id: ID, note: "---\npath: a.md\ndx-save-count: 1\n---\nbody\n", metaName: "b.md",
    expect: { shownPath: "a.md", problems: ["meta-path-mismatch"], marked: true },
  },
  {
    name: "row 7: two live items have the same path",
    id: ID, note: "---\npath: dup.md\ndx-save-count: 1\n---\nbody\n", livePaths: ["dup.md", "DUP.md"],
    expect: { shownPath: "dup.md", problems: ["duplicate-path"], marked: true },
  },
  {
    name: "row 8: the title is not valid",
    id: ID, note: '---\npath: notes/plan.md\ntitle: " x "\ndx-save-count: 1\n---\nbody\n',
    expect: { shownPath: "notes/plan.md", problems: ["title-invalid"], marked: false, title: "plan" },
  },
  {
    name: "row 9: a tag is not valid",
    id: ID, note: "---\npath: a.md\ntags: [ok, 2026]\ndx-save-count: 1\n---\nbody\n",
    expect: { shownPath: "a.md", problems: ["tag-invalid"], marked: false, tags: ["ok"] },
  },
];

// CORPUS — the 16 hand-derived notes of round 2 (lib/vault/corpus-links-expected.json):
// the exact links and body tags the scan must give, offsets included.
groups.CORPUS = JSON.parse(
  readFileSync(new URL("../lib/vault/corpus-links-expected.json", import.meta.url), "utf8"),
);

// V14b — the R2 timing shapes: both readers stay under 500 ms on 1 MiB of each.
const over = (text, label) => {
  if (Buffer.byteLength(text, "utf8") < 1048576) throw new Error(`${label}: under 1 MiB`);
  return text;
};
const anchorOpen = "<a href=".repeat(MIB / 8 + 1);
over(anchorOpen, "anchorOpen");
const anchorAttr = '<a href="x'.repeat(Math.ceil(MIB / 10));
over(anchorAttr, "anchorAttr");
const tickX = "`x".repeat(MIB / 2);
over(tickX, "tickX");
const tickPair = "``x`".repeat(MIB / 4);
over(tickPair, "tickPair");
const tildes = "~~~".repeat(Math.ceil(MIB / 3));
over(tildes, "tildes");
const openFence = "```\n" + "some [[a]] line of the never closing fence\n".repeat(Math.ceil((MIB - 4) / 42));
over(openFence, "openFence");
const indentedLinks = "    [[a]]\n".repeat(Math.ceil(MIB / 10));
over(indentedLinks, "indentedLinks");
const tableRows = "|---|---|".repeat(Math.ceil(MIB / 9));
over(tableRows, "tableRows");
const quoteLines = "> ".repeat(MIB / 2);
over(quoteLines, "quoteLines");
const mixedShapes = (
  "<a href=" + "|---|---|" + "> " + "``x`" + "`x" + "~~~\n" + "```\n[[a]]\n" + "    [[a]]\n"
).repeat(Math.ceil(MIB / 48));
over(mixedShapes, "mixedShapes");

groups.V14T = [
  { name: "1 MiB of <a href= gives no link", body: anchorOpen, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: '1 MiB of <a href="x gives no link', body: anchorAttr, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of `x gives no link", body: tickX, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of ``x` gives no link", body: tickPair, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of ~~~ gives no link", body: tildes, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of an open fence with [[a]] lines gives no link", body: openFence, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of indented [[a]] lines gives no link", body: indentedLinks, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of |---|---| table rows gives no link", body: tableRows, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of > quote lines gives no link", body: quoteLines, kind: "both", maxLinks: 0, maxTags: 0, maxMs: 500 },
  { name: "1 MiB of every hostile shape mixed stays bounded", body: mixedShapes, kind: "both", maxLinks: 1000, maxTags: 1000, maxMs: 500 },
];

// V15 — the R3 backtick-run shapes: a never-closing run of k backticks, a
// k=100,000 run before a blank line, and runs of every length 1 to 1,448.
const backtick2000 = over("x " + "`".repeat(2000) + " " + "plain text line ".repeat(Math.ceil(MIB / 16)), "backtick2000");
const backtick100k = over("x " + "`".repeat(100000) + "\n\n" + "plain text line ".repeat(Math.ceil(MIB / 16)), "backtick100k");
let tickLengths = "";
for (let k = 1; k <= 1448; k += 1) tickLengths += "`".repeat(k) + "a";
over(tickLengths, "tickLengths");

groups.V14T.push(
  { name: "1 MiB of text after 2,000 backticks stays fast", body: backtick2000, kind: "both", maxLinks: 1000, maxTags: 1000, maxMs: 500 },
  { name: "1 MiB of text after a 100,000-backtick run and a blank line stays fast", body: backtick100k, kind: "both", maxLinks: 1000, maxTags: 1000, maxMs: 500 },
  { name: "1 MiB of backtick runs of every length 1 to 1448 stays fast", body: tickLengths, kind: "both", maxLinks: 1000, maxTags: 1000, maxMs: 500 },
);

// V15 — the prepared-index timing vectors (R6).
groups.V15 = [
  { name: "2,000 readNote calls against 2,000 live paths, prepared once", kind: "readnote", notes: 2000, live: 2000, maxMs: 500 },
  { name: "one nextFreePath call against 20,000 taken paths, prepared once", kind: "nextfree", taken: 20000, maxMs: 2 },
];

const vectors = { format: "vault-item-format-1", spec: "docs/vault-item-format.md", groups };
writeFileSync(new URL("../lib/vault/vectors.json", import.meta.url), JSON.stringify(vectors, null, 2) + "\n");
const count = Object.entries(groups).map(([g, list]) => `${g}:${list.length}`).join(" ");
console.log("wrote lib/vault/vectors.json —", count);
