// The folder tree (brief section 7). Notes are plain NoteView objects: only
// id and path matter to buildFolderTree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFolderTree, countNotes } from "./tree.ts";

function view(id, path) {
  return {
    id,
    path,
    title: "",
    tags: [],
    marks: [],
    pending: false,
    pendingDelete: false,
    updatedAt: 0,
    unreadable: path === null,
    problems: [],
  };
}

function namesOf(node) {
  return {
    folders: node.folders.map((folder) => folder.name),
    notes: node.notes.map((note) => note.id),
  };
}

test("T1: three levels of folders", () => {
  const tree = buildFolderTree([view("a", "one/two/three/note.md")]);
  assert.equal(tree.name, "");
  assert.equal(tree.path, "");
  assert.deepEqual(namesOf(tree).notes, []);
  const one = tree.folders[0];
  assert.deepEqual([one.name, one.path], ["one", "one"]);
  const two = one.folders[0];
  assert.deepEqual([two.name, two.path], ["two", "one/two"]);
  const three = two.folders[0];
  assert.deepEqual([three.name, three.path], ["three", "one/two/three"]);
  assert.deepEqual(namesOf(three).notes, ["a"]);
  assert.equal(one.notes.length, 0);
  assert.equal(two.notes.length, 0);
});

test("T2: notes at the root sit in the root's notes", () => {
  const tree = buildFolderTree([view("root-note", "top.md"), view("deep", "a/b.md")]);
  assert.deepEqual(namesOf(tree).folders, ["a"]);
  assert.deepEqual(namesOf(tree).notes, ["root-note"]);
  const a = tree.folders[0];
  assert.deepEqual(namesOf(a).notes, ["deep"]);
});

test("T3: the sort of folders and of notes is fold first, then raw", () => {
  const tree = buildFolderTree([
    view("1", "Zeta/late.md"),
    view("2", "alpha/early.md"),
    view("3", "Beta.md"),
    view("4", "beta.md"),
    view("5", "AB.md"),
    view("6", "Ab.md"),
  ]);
  assert.deepEqual(namesOf(tree).folders, ["alpha", "Zeta"]);
  assert.deepEqual(namesOf(tree).notes, ["5", "6", "3", "4"], "AB, Ab fold together (raw tie), then Beta, beta");
  const zeta = tree.folders.find((folder) => folder.name === "Zeta");
  const alpha = tree.folders.find((folder) => folder.name === "alpha");
  assert.deepEqual(zeta.notes.map((note) => note.id), ["1"]);
  assert.deepEqual(alpha.notes.map((note) => note.id), ["2"]);
});

test("T4: a note without a path is left out", () => {
  const tree = buildFolderTree([view("lost", null), view("kept", "a.md")]);
  assert.deepEqual(namesOf(tree).notes, ["kept"]);
  assert.equal(tree.folders.length, 0);
});

test("T5: two notes in one folder, two notes with one path", () => {
  const tree = buildFolderTree([
    view("x", "Projects/plan.md"),
    view("y", "Projects/plan (conflict copy).md"),
    view("z", "Projects/other.md"),
    view("w", "Projects/plan.md"),
  ]);
  const projects = tree.folders[0];
  assert.equal(projects.name, "Projects");
  // Both same-path notes are there, in the order they came; sort is stable.
  // Stems fold to: other, plan, plan, plan (conflict copy).
  assert.deepEqual(projects.notes.map((note) => note.id), ["z", "x", "w", "y"]);
});

test("T6: a path with 10 parts", () => {
  const parts = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
  const path = [...parts, "note.md"].join("/");
  const tree = buildFolderTree([view("deep", path)]);
  let node = tree;
  for (const part of parts) {
    assert.equal(node.folders.length, 1);
    node = node.folders[0];
    assert.equal(node.name, part);
  }
  assert.deepEqual(namesOf(node).notes, ["deep"]);
});

test("T7: an empty input gives a root with two empty lists", () => {
  const tree = buildFolderTree([]);
  assert.equal(tree.name, "");
  assert.equal(tree.path, "");
  assert.deepEqual(namesOf(tree), { folders: [], notes: [] });
});

test("T8: the input is not changed", () => {
  const notes = [view("b", "A/B.md"), view("a", "b.md"), view("c", null)];
  const snapshot = JSON.parse(JSON.stringify(notes));
  const before = notes.map((note) => note.id);
  buildFolderTree(notes);
  assert.deepEqual(JSON.parse(JSON.stringify(notes)), snapshot);
  assert.deepEqual(notes.map((note) => note.id), before, "the array keeps its order");
});

test("T9: countNotes sums a folder's notes and every folder inside it", () => {
  const tree = buildFolderTree([
    view("1", "top.md"),
    view("2", "Roles/a.md"),
    view("3", "Roles/b.md"),
    view("4", "Roles/Deep/c.md"),
    view("5", "Ideas/d.md"),
    view("6", "Unsorted/e.md"),
  ]);
  assert.equal(countNotes(tree), 6, "the root counts everything");
  const roles = tree.folders.find((folder) => folder.name === "Roles");
  assert.equal(countNotes(roles), 3, "a folder counts its own notes and its subfolders'");
  assert.equal(countNotes(roles.folders[0]), 1, "the inner folder counts only its own notes");
  const ideas = tree.folders.find((folder) => folder.name === "Ideas");
  assert.equal(countNotes(ideas), 1);
  assert.equal(countNotes(buildFolderTree([])), 0, "an empty tree is 0");
  const emptyFolder = buildFolderTree([view("1", "One/only.md")]).folders[0];
  assert.deepEqual(emptyFolder.folders, [], "a folder with no note inside is not built");
});
