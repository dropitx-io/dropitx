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
    assert.equal(pathMeetsRule7(vector.path, vector.livePaths), vector.expect, vector.name);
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
    const tags = bodyTags(vector.body);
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
    const links = findLinks(vector.body);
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
  for (const vector of groups.V13) {
    const started = performance.now();
    let links = 0;
    let tags = 0;
    let unreadable = false;
    if (vector.kind === "links") {
      links = findLinks(vector.body).length;
    } else if (vector.kind === "body-tags") {
      tags = bodyTags(vector.body).length;
    } else {
      const split = splitNoteText(vector.note);
      const read = split.block === null ? { ok: false } : readFrontMatter(split.block);
      unreadable = !read.ok || split.problem === "fm-no-end";
    }
    const elapsedMs = performance.now() - started;
    timings.push(`${vector.name}: ${elapsedMs.toFixed(0)} ms`);
    if (vector.linksCount !== undefined) {
      assert.equal(links, vector.linksCount, vector.name);
    }
    if (vector.maxLinks !== undefined) {
      assert.ok(links <= vector.maxLinks, `${vector.name}: ${links} links`);
    }
    if (vector.maxTags !== undefined) {
      assert.ok(tags <= vector.maxTags, `${vector.name}: ${tags} tags`);
    }
    if (vector.kind === "note-unreadable") {
      assert.ok(unreadable, vector.name);
    }
    if (vector.maxMs !== undefined) {
      assert.ok(elapsedMs < vector.maxMs, `${vector.name}: ${elapsedMs.toFixed(0)} ms, bound ${vector.maxMs} ms`);
    }
  }
  console.log("V13 timings —", timings.join("; "));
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
