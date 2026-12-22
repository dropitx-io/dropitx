// Golden vectors for the vault item format, version 1 (docs/vault-item-format.md).
// Every group of lib/vault/vectors.json is asserted here, with the hostile
// inputs of V13 under their time bounds.
// Run from the repo root: node --test lib/vault/vectors.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  decodeNoteText,
  splitNoteText,
  readFrontMatter,
  writeFrontMatter,
  isValidPath,
  pathMeetsRule7,
  samePath,
  nextFreePath,
  conflictCopyPath,
  prepareLivePaths,
  prepareTakenPaths,
  unsortedPath,
  isValidTag,
  frontMatterTags,
  bodyTags,
  findLinks,
  resolveLink,
  parseSaveCount,
  containerBytes,
  textFitsContainer,
  readNote,
  modelValue,
  isLivePath,
} from "./index.ts";

const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL("./vectors.json", import.meta.url)), "utf8"),
);
const groups = vectors.groups;

const hexToBytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));

test("V1: decode", () => {
  for (const vector of groups.V1) {
    const result = decodeNoteText(hexToBytes(vector.bytes));
    assert.deepEqual(result, vector.expect, vector.name);
  }
});

test("V2: split the block from the body", () => {
  for (const vector of groups.V2) {
    const result = splitNoteText(vector.text);
    assert.deepEqual(
      { block: result.block, body: result.body, problem: result.problem },
      vector.expect,
      vector.name,
    );
  }
});

test("V3: read the front matter", () => {
  for (const vector of groups.V3) {
    const result = readFrontMatter(vector.block);
    if (vector.expect.ok) {
      assert.equal(result.ok, true, vector.name);
      if (vector.expect.entries) assert.deepEqual(result.model.entries, vector.expect.entries, vector.name);
    } else {
      assert.equal(result.ok, false, vector.name);
      assert.equal(result.code, vector.expect.code, vector.name);
    }
  }
});

test("V4: write the front matter", () => {
  for (const vector of groups.V4) {
    assert.equal(writeFrontMatter(vector.model), vector.expect, vector.name);
  }
});

test("V4R: writing what was read and reading it again gives the same model", () => {
  for (const vector of groups.V4R) {
    const first = readFrontMatter(splitNoteText(vector.note).block ?? "");
    assert.equal(first.ok, true, vector.name);
    const written = writeFrontMatter(first.model);
    const second = readFrontMatter(splitNoteText(written).block ?? "");
    assert.equal(second.ok, true, vector.name);
    assert.deepEqual(second.model.entries, first.model.entries, vector.name);
  }
});

test("V5: paths of the section 5 table and the size edges", () => {
  for (const vector of [...groups.V5]) {
    assert.deepEqual(isValidPath(vector.path), vector.expect, vector.name);
  }
});

test("V5C: every character of rule 3", () => {
  for (const vector of groups.V5C) {
    assert.deepEqual(isValidPath(vector.path), vector.expect, vector.name);
  }
});

test("V5R7: rule 7 against the live notes", () => {
  for (const vector of groups.V5R7) {
    if (vector.kind === "rule7" || vector.kind === "live") {
      assert.equal(pathMeetsRule7(vector.path, vector.livePaths), vector.expect, vector.name);
      if (vector.live !== undefined) {
        assert.equal(isLivePath(vector.path, vector.livePaths), vector.live, `${vector.name}: isLivePath`);
      }
      continue;
    }
    const prepared = prepareLivePaths(vector.livePaths);
    for (const [path, expected] of Object.entries(vector.expect)) {
      const note = `---\npath: ${path}\ndx-save-count: 1\n---\nbody\n`;
      const read = readNote(Uint8Array.from(Buffer.from(note, "utf8")), `id-${path}`, { livePaths: prepared });
      assert.equal(read.ok, true, vector.name);
      assert.deepEqual(read.problems, expected, `${vector.name}: ${path}`);
    }
  }
});

test("V6: the same path after NFC and full case folding", () => {
  for (const vector of groups.V6) {
    assert.equal(samePath(vector.a, vector.b), vector.same, vector.name);
  }
});

test("V7: the valid and the invalid tags", () => {
  for (const vector of groups.V7) {
    for (const tag of vector.tags) {
      const result = isValidTag(tag);
      assert.equal(result.valid, vector.expectValid, `${vector.name} (${JSON.stringify(tag)})`);
      if (!vector.expectValid) assert.equal(result.code, vector.code, `${vector.name} (${JSON.stringify(tag)})`);
    }
  }
});

test("V7B: body tags", () => {
  for (const vector of groups.V7B) {
    const result = bodyTags(vector.body);
    assert.equal(result.code, null, vector.name);
    const tags = result.tags;
    if (vector.expect) assert.deepEqual(tags, vector.expect, vector.name);
    if (vector.expectCount !== undefined) {
      assert.equal(tags.length, vector.expectCount, vector.name);
      assert.ok(tags.every((tag) => isValidTag(tag).valid), vector.name);
    }
  }
});

test("V7F: front matter tags", () => {
  for (const vector of groups.V7F) {
    const tags = frontMatterTags(vector.value);
    if (vector.expect) assert.deepEqual(tags, vector.expect, vector.name);
    if (vector.expectCount !== undefined) assert.equal(tags.length, vector.expectCount, vector.name);
  }
});

test("V8: links", () => {
  for (const vector of groups.V8) {
    const result = findLinks(vector.body);
    assert.equal(result.code, null, vector.name);
    const links = result.links;
    if (vector.expect) {
      assert.equal(links.length, vector.expect.length, vector.name);
      for (let i = 0; i < vector.expect.length; i += 1) {
        const link = links[i];
        const want = vector.expect[i];
        assert.deepEqual(
          { target: link.target, label: link.label, part: link.part, embed: link.embed },
          want,
          `${vector.name} [${i}]`,
        );
      }
    }
    if (vector.expectCount !== undefined) assert.equal(links.length, vector.expectCount, vector.name);
  }
});

test("CORPUS: the 16 hand-derived notes give exactly the expected links and tags", () => {
  for (const note of groups.CORPUS) {
    const links = findLinks(note.body);
    assert.equal(links.code, null, note.id);
    assert.deepEqual(links.links, note.links, `${note.id} links`);
    const tags = bodyTags(note.body);
    assert.equal(tags.code, null, note.id);
    assert.deepEqual(tags.tags, note.tags, `${note.id} tags`);
  }
});

test("V9: resolve links in five steps", () => {
  for (const vector of groups.V9) {
    assert.deepEqual(resolveLink(vector.target, vector.livePaths), vector.expect, vector.name);
  }
});

test("V10: the save count form", () => {
  for (const vector of groups.V10) {
    assert.deepEqual(parseSaveCount(vector.raw), vector.expect, vector.name);
  }
});

test("V11: container size", () => {
  for (const vector of groups.V11) {
    if (vector.plainLength !== undefined) {
      assert.equal(containerBytes(vector.plainLength), vector.expect, vector.name);
    } else {
      assert.equal(textFitsContainer(vector.metaBytes, vector.textLength), vector.expectFits, vector.name);
    }
  }
});

test("V12: names", () => {
  for (const vector of groups.V12) {
    if (vector.dateMs !== undefined) {
      const copy = conflictCopyPath(vector.path, new Date(vector.dateMs), vector.taken ?? []);
      if (vector.expect) assert.equal(copy, vector.expect, vector.name);
      if (vector.expectFree) assert.equal(copy, vector.expectFree, vector.name);
    } else if (vector.taken) {
      assert.equal(nextFreePath(vector.path, vector.taken), vector.expectFree, vector.name);
    } else {
      assert.equal(unsortedPath(vector.id), vector.expect, vector.name);
    }
  }
});

test("V13: hostile input stays fast and bounded", () => {
  const timings = [];
  const runTiming = (vector, action) => {
    const started = performance.now();
    const counts = action();
    const elapsedMs = performance.now() - started;
    timings.push(`${vector.name}: ${elapsedMs.toFixed(0)} ms`);
    if (vector.linksCount !== undefined) {
      assert.equal(counts.links, vector.linksCount, vector.name);
    }
    if (vector.maxLinks !== undefined) {
      assert.ok(counts.links <= vector.maxLinks, `${vector.name}: ${counts.links} links`);
    }
    if (vector.maxTags !== undefined) {
      assert.ok(counts.tags <= vector.maxTags, `${vector.name}: ${counts.tags} tags`);
    }
    if (vector.maxMs !== undefined) {
      assert.ok(elapsedMs < vector.maxMs, `${vector.name}: ${elapsedMs.toFixed(0)} ms, bound ${vector.maxMs} ms`);
    }
  };
  for (const vector of groups.V13) {
    runTiming(vector, () => {
      if (vector.kind === "links") {
        const result = findLinks(vector.body);
        assert.equal(result.code, null, vector.name);
        return { links: result.links.length, tags: 0 };
      }
      if (vector.kind === "body-tags") {
        const result = bodyTags(vector.body);
        assert.equal(result.code, null, vector.name);
        return { links: 0, tags: result.tags.length };
      }
      const split = splitNoteText(vector.note);
      const read = split.block === null ? { ok: false } : readFrontMatter(split.block);
      const unreadable = !read.ok || split.problem === "fm-no-end";
      assert.ok(unreadable, vector.name);
      return { links: 0, tags: 0 };
    });
  }
  console.log("V13 timings —", timings.join("; "));
});

test("V14T: the round 2 hostile shapes stay fast for both readers", () => {
  const timings = [];
  for (const vector of groups.V14T) {
    const started = performance.now();
    const links = findLinks(vector.body);
    const tags = bodyTags(vector.body);
    const elapsedMs = performance.now() - started;
    timings.push(`${vector.name}: ${elapsedMs.toFixed(0)} ms`);
    assert.equal(links.code, null, vector.name);
    assert.equal(tags.code, null, vector.name);
    assert.ok(links.links.length <= vector.maxLinks, `${vector.name}: ${links.links.length} links`);
    assert.ok(tags.tags.length <= vector.maxTags, `${vector.name}: ${tags.tags.length} tags`);
    assert.ok(elapsedMs < vector.maxMs, `${vector.name}: ${elapsedMs.toFixed(0)} ms, bound ${vector.maxMs} ms`);
  }
  console.log("V14T timings —", timings.join("; "));
});

test("V15: the prepared indexes meet the time bounds", () => {
  const readVector = groups.V15.find((vector) => vector.kind === "readnote");
  const livePaths = Array.from({ length: readVector.live }, (_, i) => `folder/note-${i}.md`);
  const prepared = prepareLivePaths(livePaths);
  const encoder = new TextEncoder();
  const readStarted = performance.now();
  for (let i = 0; i < readVector.notes; i += 1) {
    const note = `---\npath: folder/note-${i}.md\ntitle: Note ${i}\ntags: [t]\ndx-save-count: 1\n---\nbody [[l]] #tag\n`;
    const read = readNote(Uint8Array.from(encoder.encode(note)), `id-${i}`, { livePaths: prepared });
    assert.equal(read.ok, true, readVector.name);
  }
  const readMs = performance.now() - readStarted;
  assert.ok(readMs < readVector.maxMs, `${readVector.name}: ${readMs.toFixed(0)} ms, bound ${readVector.maxMs} ms`);

  const freeVector = groups.V15.find((vector) => vector.kind === "nextfree");
  const taken = prepareTakenPaths(Array.from({ length: freeVector.taken }, (_, i) => `p/f${i % 100}/name-${i}.md`));
  const freeStarted = performance.now();
  const free = nextFreePath("p/f0/name-5000.md", taken);
  const copy = conflictCopyPath("p/f0/name-5000.md", new Date("2026-12-17T14:30:05Z"), taken);
  const freeMs = performance.now() - freeStarted;
  assert.equal(free, "p/f0/name-5000 2.md", freeVector.name);
  assert.ok(copy.startsWith("p/f0/name-5000 (conflict copy 2026-12-17 143005 UTC)"), freeVector.name);
  assert.ok(freeMs < freeVector.maxMs, `${freeVector.name}: ${freeMs.toFixed(2)} ms, bound ${freeVector.maxMs} ms`);
  console.log(`V15 timings — ${readVector.name}: ${readMs.toFixed(0)} ms; ${freeVector.name}: ${freeMs.toFixed(2)} ms`);
});

test("V14: a note that breaks a rule, one per row of section 8", () => {
  for (const vector of groups.V14) {
    const result = readNote(Uint8Array.from(Buffer.from(vector.note, "utf8")), vector.id, {
      livePaths: vector.livePaths,
      metaName: vector.metaName,
    });
    assert.equal(result.ok, true, vector.name);
    const expect = vector.expect;
    if (expect.shownPath !== undefined) assert.equal(result.shownPath, expect.shownPath, vector.name);
    if (expect.problems) assert.deepEqual(result.problems, expect.problems, vector.name);
    if (expect.marked !== undefined) assert.equal(result.marked, expect.marked, vector.name);
    if (expect.body !== undefined) assert.equal(result.body, expect.body, vector.name);
    if (expect.title !== undefined) assert.equal(result.title, expect.title, vector.name);
    if (expect.saveCountOk !== undefined) assert.equal(result.saveCount.ok, expect.saveCountOk, vector.name);
    if (expect.tags) {
      assert.deepEqual(frontMatterTags(modelValue(result.frontMatter, "tags")), expect.tags, vector.name);
    }
  }
});
