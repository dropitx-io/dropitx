// The zip writer on its own terms: the bytes are a real zip that an
// independent reader (lib/vault/testing/read-zip.mjs, zlib's crc32) reads
// back. Spec: docs/vault-item-format.md section 10 — stored entries, UTF-8
// names, no folder entries, no wrapper folder.
import "../../test-support/component-harness.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
import { ZipWriter, ZipWriterError } from "./zip-writer.ts";
import { readZip } from "../testing/read-zip.mjs";

const build = (entries) => {
  const writer = new ZipWriter();
  for (const [name, data] of entries) writer.add(name, data);
  return concat(writer.finish());
};

function concat(parts) {
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

test("the archive lists exactly the files added: stored, UTF-8, no folder entries, no wrapper", () => {
  const entries = [
    ["plan.md", new TextEncoder().encode("# Plan\n")],
    ["projects/alpha/risks.md", new TextEncoder().encode("Risks.\n")],
    ["проект/план.md", new TextEncoder().encode("План.\n")],
    ["empty.md", new Uint8Array(0)],
    ["Unsorted/3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e.md", new TextEncoder().encode("body\n")],
  ];
  const zip = readZip(build(entries));
  assert.equal(zip.entries, 5);
  assert.deepEqual(
    zip.list.map((one) => one.name),
    entries.map(([name]) => name),
  );
  for (const one of zip.list) {
    assert.equal(one.method, 0, `${one.name}: not stored`);
    assert.equal(one.localMethod, 0, `${one.name}: local header not stored`);
    assert.equal((one.flags & 0x0800) === 0x0800, true, `${one.name}: the UTF-8 flag is off`);
    assert.equal((one.localFlags & 0x0800) === 0x0800, true, `${one.name}: the local header's UTF-8 flag is off`);
    assert.equal(one.name.endsWith("/"), false, `${one.name}: a folder entry`);
  }
  assert.ok(zip.list.some((one) => !one.name.includes("/")), "no entry at the root: the zip has a wrapper folder");
});

test("the entry bytes come back exactly, and zlib's crc matches both headers", () => {
  const inputs = entriesForBytes();
  const zip = readZip(build(inputs));
  for (const [index, [name, data]] of inputs.entries()) {
    const one = zip.list[index];
    assert.equal(one.name, name);
    assert.deepEqual(Buffer.from(one.data).toString("latin1"), Buffer.from(data).toString("latin1"), `${name}: the bytes differ`);
    assert.deepEqual([...one.data], [...data], `${name}: the bytes differ`);
    assert.equal(one.crc, zlibCrc32(data), `${name}: the central crc is not zlib's`);
    assert.equal(one.size, data.byteLength, `${name}: the size differs`);
  }
});

function entriesForBytes() {
  const text = (value) => new TextEncoder().encode(value);
  return [
    ["plan.md", text("---\npath: plan.md\ndx-save-count: 1\n---\n# Hello\n\nLine with ünïcode and a tab\t.\n")],
    ["a/b/c.md", text("nested\n")],
    ["empty.md", new Uint8Array(0)],
    ["binary.md", Uint8Array.from([0, 1, 254, 255, 13, 10, 0])],
  ];
}

test("the same input gives the same bytes", () => {
  const inputs = entriesForBytes();
  assert.deepEqual([...build(inputs)], [...build(inputs)]);
});

const VIETNAMESE_NAMES = ["Ghi chú/Kế hoạch tháng Một.md", "Dự án/Đường phố.md", "plan.md", "projects/alpha/risks.md"];

const buildVietnamese = () =>
  build(VIETNAMESE_NAMES.map((name) => [name, new TextEncoder().encode("---\npath: x\ndx-save-count: 1\n---\nBody.\n")]));

let hasUnzip = true;
try {
  execFileSync("which", ["unzip"], { stdio: "ignore" });
} catch {
  hasUnzip = false;
}

test("the central record names a Unix host with file rights, and keeps the Vietnamese names", () => {
  const zip = readZip(buildVietnamese());
  assert.deepEqual(zip.list.map((one) => one.name).sort(), [...VIETNAMESE_NAMES].sort());
  for (const one of zip.list) {
    assert.equal(one.madeBy & 0xff, 20, "the spec version moved");
    assert.equal((one.madeBy >> 8) & 0xff, 3, "the central record does not name a Unix host");
    const mode = one.externalAttrs >>> 16;
    assert.equal(mode & 0o777, 0o644, "the central record has no rw-r--r-- rights");
  }
});

function relativeFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...relativeFiles(join(dir, entry.name), path));
    else out.push(path);
  }
  return out;
}

test("the system unzip writes the Vietnamese names", { skip: hasUnzip ? false : "no unzip on this machine" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nex75-unzip-"));
  try {
    const zipPath = join(dir, "vault.zip");
    writeFileSync(zipPath, buildVietnamese());
    execFileSync("unzip", ["-q", zipPath, "-d", join(dir, "out")]);
    const written = relativeFiles(join(dir, "out"))
      .map((name) => name.normalize("NFC"))
      .sort();
    assert.deepEqual(written, [...VIETNAMESE_NAMES].sort());
    assert.equal(statSync(join(dir, "out", "plan.md")).mode & 0o777, 0o644, "the rights are not rw-r--r--");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the writer refuses entry 65,535", () => {
  const writer = new ZipWriter();
  const one = new TextEncoder().encode("x");
  for (let n = 0; n < 65_534; n += 1) writer.add(`folder-${Math.floor(n / 1000)}/note-${n}.md`, one);
  assert.throws(() => writer.add("one-too-many.md", one), (error) => error instanceof ZipWriterError && error.code === "too-many-entries");
});
