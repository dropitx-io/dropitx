// The inventory of the client source's actions that wait: every function of a
// "use client" file under app/, components/ or lib/ that awaits and then toasts,
// shows error words or changes the page (a router, or window.location) is listed here, and the test fails while
// one of them is not held to the account its part of the page was shown for
// (a check at the click and again after each wait, from
// lib/use-still-this-account). The list is pinned: a function that joins it or
// leaves it fails the test until the expected lists below say so.
//
// What this scan does not see (a handler outside these rules stays outside the
// inventory):
// - a request or an ending inside a nested function that has an await of its
//   own: that function is scanned and listed on its own;
// - a `.then(` chain: only await is a wait here;
// - words set into local state (setError and the like are not endings: they
//   cannot pass the account fence, whose page parts are unmounted while it is
//   up, so the words never reach the screen under the wrong account);
// - a handler that only sets state and waits for nothing;
// - a page change made by assigning to `window.location.href` (only the three
//   calls above are read).
//
// Run from dropitx-fe/: node --test lib/account-action-inventory.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const ts = createRequire(import.meta.url)("typescript");

// The functions this round holds with the hook: the 21 handlers of the 16 files
// of the round's table, each listed and held.
const EXPECTED_HELD = [
  ["app/(public)/invite/[token]/invite-actions.tsx", "respond"],
  ["components/account-setup-state.tsx", "handleRetry"],
  ["components/api-key-manager.tsx", "handleRevoke"],
  ["components/comments-section.tsx", "handleReply"],
  ["components/comments-section.tsx", "handleSubmit"],
  ["components/create-team-form.tsx", "handleSubmit"],
  ["components/dashboard-share-list.tsx", "handleDelete"],
  ["components/invite-member-dialog.tsx", "handleSubmit"],
  ["components/invite-notification-bell.tsx", "handleAccept"],
  ["components/invite-notification-bell.tsx", "handleDecline"],
  ["components/profile-form.tsx", "saveProfile"],
  ["components/profile-form.tsx", "handleSave"],
  ["components/profile-form.tsx", "handleTogglePublic"],
  ["components/share-password-form.tsx", "submit"],
  ["components/team-member-row.tsx", "handleChangeRole"],
  ["components/team-member-row.tsx", "handleRemove"],
  ["components/team/create-key-dialog.tsx", "handleCreate"],
  ["components/team/invite-row.tsx", "act"],
  ["components/team/team-danger-zone.tsx", "handleDelete"],
  ["components/team/team-general-form.tsx", "handleSave"],
  ["components/version-history.tsx", "restoreVersion"],
];

// The twelve that stay as they are, each with a needle that stands in its source
// and the reason from the round's table. An entry that matches no listed
// function fails the test, and one whose function the hook holds now fails it
// too (then the entry is removed).
const EXPECTED_EXEMPT = [
  {
    file: "components/account-fence.tsx",
    needle: "retry",
    reason: "the fence's own flow, it has its own scans",
  },
  {
    // Listed once the scan saw a page change through window.location: it is
    // the sign-out of the fence's frame, the same case as handleSignOut below.
    file: "components/account-fence.tsx",
    needle: "signInAgain",
    reason: "the tab's own sign-out: the account is gone by design",
  },
  {
    file: "components/auth-provider.tsx",
    needle: "refreshProfile",
    reason: "the mechanism itself: it compares with the SDK in its own code",
  },
  {
    file: "components/auth-provider.tsx",
    needle: "followAccountChangedElsewhere",
    reason: "the mechanism itself: it compares with the SDK in its own code",
  },
  {
    file: "components/editor-publish-bar.tsx",
    needle: "inlineUploadedImages",
    reason:
      "on /editor the editor stays mounted by design: the publish flows already hold to the account key's guard",
  },
  {
    file: "components/editor-publish-bar.tsx",
    needle: "handlePublish",
    reason:
      "on /editor the editor stays mounted by design: the publish flows already hold to the account key's guard",
  },
  {
    file: "components/editor-publish-bar.tsx",
    needle: "handleUpdate",
    reason:
      "on /editor the editor stays mounted by design: the publish flows already hold to the account key's guard",
  },
  {
    file: "components/editor-publish-bar.tsx",
    needle: "copyEncryptedLink",
    reason:
      "on /editor the editor stays mounted by design: the publish flows already hold to the account key's guard",
  },
  {
    file: "components/editor-shell.tsx",
    needle: "handleImageFile",
    reason: "on /editor the editor stays mounted by design",
  },
  {
    file: "components/links/copy-link-button.tsx",
    needle: "copyShareLink",
    reason: "a module function, no request leaves, the toast has no account's words",
  },
  {
    file: "components/profile-form.tsx",
    needle: "handleSignOut",
    reason: "the tab's own sign-out: the account is gone by design",
  },
  {
    // Came with main (the billing pages) after this round's list was written.
    // It waits for its request and then changes the page through
    // window.location.assign. Billing code is not changed in this pull
    // request, so it is listed here for its owner and left as it is.
    file: "components/billing/upgrade-buttons.tsx",
    needle: "choose",
    reason: "billing code, not changed in this pull request: left to its owner",
  },
];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name === ".next" || name.startsWith(".")) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

// One file's scan: the listed functions of the client source, with their
// awaits, effects and checks, and whether each effect is held.
function scanFile(path) {
  const text = readFileSync(path, "utf8");
  if (!text.startsWith('"use client"')) return [];
  const sf = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const rel = relative(root, path).split("\\").join("/");

  // What the file's imports bind: the toast, the routers, the request calls,
  // and the names the hook's check is bound to.
  const toastNames = new Set();
  const useRouterNames = new Set();
  const requestNames = new Set(["fetch"]);
  const hookNames = new Set();
  const READERS = new Set(["apiErrorDetail", "apiDetailWords", "getApiUrl", "getAuthHeaders"]);
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const from = st.moduleSpecifier.text;
    const nb = st.importClause?.namedBindings;
    if (!nb || !ts.isNamedImports(nb)) continue;
    for (const e of nb.elements) {
      const name = (e.propertyName ?? e.name).text;
      const local = e.name.text;
      if (from === "sonner" && name === "toast") toastNames.add(local);
      if (from === "next/navigation" && name === "useRouter") useRouterNames.add(local);
      if (from === "@/lib/api-client" && !READERS.has(name)) requestNames.add(local);
      if (from === "@/lib/profile-api") requestNames.add(local);
      if (name === "useStillThisAccount") hookNames.add(local);
    }
  }
  const routerNames = new Set(useRouterNames);
  const scanRouter = (n) => {
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      ts.isIdentifier(n.initializer.expression) &&
      useRouterNames.has(n.initializer.expression.text) &&
      ts.isIdentifier(n.name)
    ) {
      routerNames.add(n.name.text);
    }
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      ts.isIdentifier(n.initializer.expression) &&
      hookNames.has(n.initializer.expression.text)
    ) {
      // The check the component binds from the hook, e.g.
      // const stillThisAccount = useStillThisAccount();
      if (ts.isIdentifier(n.name)) hookNames.add(n.name.text);
    }
    ts.forEachChild(n, scanRouter);
  };
  scanRouter(sf);

  const isCheckCall = (n) =>
    ts.isCallExpression(n) &&
    ts.isIdentifier(n.expression) &&
    (hookNames.has(n.expression.text) || n.expression.text === "stillSameAccount");
  const kindOf = (call) => {
    const e = call.expression;
    if (ts.isPropertyAccessExpression(e)) {
      if (ts.isIdentifier(e.expression) && toastNames.has(e.expression.text)) return "ending:toast";
      if (
        ts.isIdentifier(e.expression) &&
        routerNames.has(e.expression.text) &&
        ["push", "replace", "refresh"].includes(e.name.text)
      ) {
        return "ending:router." + e.name.text;
      }
      // A page change made without a router: `assign`, `replace` or `reload`
      // called on `window.location`, or on the bare `location`.
      if (
        ["assign", "replace", "reload"].includes(e.name.text) &&
        ((ts.isPropertyAccessExpression(e.expression) &&
          ts.isIdentifier(e.expression.expression) &&
          e.expression.expression.text === "window" &&
          e.expression.name.text === "location") ||
          (ts.isIdentifier(e.expression) && e.expression.text === "location"))
      ) {
        return "ending:location." + e.name.text;
      }
      if (e.name.text === "confirm") return "ending:confirm";
    } else if (ts.isIdentifier(e)) {
      if (toastNames.has(e.text)) return "ending:toast";
      if (e.text === "confirm") return "ending:confirm";
      if (requestNames.has(e.text)) return "request";
    }
    return null;
  };
  const isFn = (n) =>
    (ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n)) &&
    n.body;
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  // Every function of the file that has a body of its own.
  const fnNodes = [];
  const collect = (n) => {
    if (isFn(n)) fnNodes.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const records = new Map();
  const recordOf = (fnNode) => {
    if (records.has(fnNode)) return records.get(fnNode);
    const rec = { awaits: [], effects: [], checks: [], nested: [] };
    records.set(fnNode, rec);
    const inner = (n) => {
      if (n !== fnNode && isFn(n)) {
        rec.nested.push(n);
        return;
      }
      if (ts.isAwaitExpression(n)) rec.awaits.push({ start: n.getStart(sf), end: n.getEnd(), node: n });
      if (ts.isCallExpression(n)) {
        const k = kindOf(n);
        if (k) rec.effects.push({ kind: k, start: n.getStart(sf), node: n });
        if (isCheckCall(n)) rec.checks.push(n);
      }
      ts.forEachChild(n, inner);
    };
    inner(fnNode.body);
    return rec;
  };

  // A nested function that has no await of its own counts as part of the
  // function around it: its effects and checks merge in.
  const merged = new Map();
  const mergedOf = (fnNode) => {
    if (merged.has(fnNode)) return merged.get(fnNode);
    const direct = recordOf(fnNode);
    const rec = {
      awaits: [...direct.awaits],
      effects: [...direct.effects],
      checks: [...direct.checks],
      hasOwnAwait: direct.awaits.length > 0,
    };
    merged.set(fnNode, rec);
    for (const child of direct.nested) {
      const childRec = mergedOf(child);
      if (!childRec.hasOwnAwait) {
        rec.awaits.push(...childRec.awaits);
        rec.effects.push(...childRec.effects);
        rec.checks.push(...childRec.checks);
      }
    }
    return rec;
  };

  // A guard clause's check (`if (!stillThisAccount()) return;`) stands where the
  // if stands, not inside it: every statement after it at that level is reached
  // only through the check.
  const lift = (n) => {
    for (;;) {
      const p = n.parent;
      if (
        p &&
        ts.isIfStatement(p) &&
        !p.elseStatement &&
        p.thenStatement &&
        ts.isReturnStatement(p.thenStatement) &&
        n.getStart(sf) >= p.expression.getStart(sf) &&
        n.getEnd() <= p.expression.getEnd()
      ) {
        n = p;
        continue;
      }
      return n;
    }
  };

  // The branch blocks an effect or a check stands in: an if's then, an if's
  // else, a catch clause. A check guards an effect only when it stands on the
  // effect's own path: the check after a refused answer does not guard the
  // success words, and the try's checks do not stand in for the catch's own.
  const branchesOf = (n, body) => {
    const branches = new Set();
    let child = n;
    let cur = n.parent;
    while (cur && cur !== body) {
      if (ts.isIfStatement(cur)) {
        if (cur.thenStatement === child) branches.add(cur.thenStatement);
        else if (cur.elseStatement === child) branches.add(cur.elseStatement);
      } else if (ts.isTryStatement(cur) && cur.catchClause === child) {
        branches.add(cur.catchClause);
      }
      child = cur;
      cur = cur.parent;
    }
    return branches;
  };
  const catchOf = (n, body) => {
    let cur = n.parent;
    while (cur && cur !== body) {
      if (ts.isTryStatement(cur) && cur.catchClause && spanHas(cur.catchClause, n)) return cur.catchClause;
      cur = cur.parent;
    }
    return null;
  };
  const spanHas = (outer, inner) => outer.getStart(sf) <= inner.getStart(sf) && inner.getEnd() <= outer.getEnd();
  const shadowed = (xNode, eNode, body) => {
    const bx = branchesOf(xNode, body);
    const be = branchesOf(eNode, body);
    for (const b of bx) if (!be.has(b)) return true;
    const eCatch = catchOf(eNode, body);
    if (eCatch) return catchOf(xNode, body) !== eCatch;
    return false;
  };

  // Held: every effect has a check on its path that stands after the latest
  // await completed before it (or anywhere before it in the function when no
  // await stands before it). An effect inside a catch clause is held by a check
  // of that same catch clause.
  const unheldOf = (fnNode, rec, checks) => {
    const body = fnNode.body;
    const bodyStart = body.getStart(sf);
    const missing = [];
    for (const effect of rec.effects) {
      let lastAwait = null;
      if (!catchOf(effect.node, body)) {
        for (const a of rec.awaits) {
          if (a.end > effect.start) continue;
          if (shadowed(a.node, effect.node, body)) continue;
          if (!lastAwait || a.end > lastAwait.end) lastAwait = a;
        }
      }
      const floor = lastAwait ? lastAwait.end : bodyStart;
      const held = checks.some((c) => {
        const lifted = lift(c);
        const at = lifted.getStart(sf);
        return at > floor && at < effect.start && !shadowed(lifted, effect.node, body);
      });
      if (!held) missing.push(`${effect.kind}@L${line(effect.node)}`);
    }
    return missing;
  };
  const hookChecks = (rec) => rec.checks.filter((c) => {
    const name = c.expression.text;
    return hookNames.has(name) && name !== "useStillThisAccount";
  });
  const allChecks = (rec) => rec.checks;

  // A function's name: its own, or the variable it is bound to — directly, or
  // through a call that wraps it (a hook's callback, for example).
  const namedDeclarationOf = (fnNode) => {
    let cur = fnNode;
    let guard = 0;
    while (cur.parent && ts.isCallExpression(cur.parent) && guard++ < 5) cur = cur.parent;
    return ts.isVariableDeclaration(cur.parent) ? cur.parent : null;
  };
  const nameOf = (fnNode) =>
    fnNode.name?.getText?.(sf) ?? namedDeclarationOf(fnNode)?.name.getText(sf) ?? "<anon>";
  const sourceOf = (fnNode) => namedDeclarationOf(fnNode)?.getText(sf) ?? fnNode.getText(sf);

  const found = [];
  for (const fnNode of fnNodes) {
    const rec = mergedOf(fnNode);
    const hasEndingAfterAwait =
      rec.awaits.length > 0 &&
      rec.effects.some((e) => e.kind.startsWith("ending") && rec.awaits.some((a) => a.start < e.start));
    if (!hasEndingAfterAwait) continue;
    const missing = unheldOf(fnNode, rec, allChecks(rec));
    const missingByHook = unheldOf(fnNode, rec, hookChecks(rec));
    found.push({
      file: rel,
      name: nameOf(fnNode),
      line: line(fnNode),
      at: fnNode.getStart(sf),
      missing,
      missingByHook,
      source: sourceOf(fnNode),
    });
  }
  found.sort((a, b) => a.at - b.at);
  return found;
}

const listed = [];
for (const d of ["app", "components", "lib"]) {
  for (const path of walk(join(root, d), []).sort()) listed.push(...scanFile(path));
}
listed.sort((a, b) => (a.file + String(a.at).padStart(8)).localeCompare(b.file + String(b.at).padStart(8)));

function printList() {
  const exemptFor = (f) => EXPECTED_EXEMPT.find((x) => x.file === f.file && f.source.includes(x.needle));
  for (const f of listed) {
    if (exemptFor(f)) {
      console.log(`exempt ${f.file} :: ${f.name} (L${f.line}) — ${exemptFor(f).reason}`);
    } else {
      console.log(`${f.missing.length === 0 ? "held  " : "UNHELD"} ${f.file} :: ${f.name} (L${f.line})`);
    }
  }
  console.log(`\n${listed.length} functions listed: ${EXPECTED_HELD.length} held, ${EXPECTED_EXEMPT.length} exempt`);
}

test("the inventory prints its whole list", () => {
  printList();
  assert.equal(listed.length, 33, `the inventory lists 33 functions, found ${listed.length}`);
});

test("every handler of the round's table is listed and held", () => {
  for (const [file, name] of EXPECTED_HELD) {
    const f = listed.find((x) => x.file === file && x.name === name);
    assert.ok(f, `${file} :: ${name} is in the inventory`);
    assert.deepEqual(
      f.missing,
      [],
      `${file} :: ${name} is held, but these effects have no account check before them: ${f.missing.join(", ")}`,
    );
  }
});

test("each exempt entry matches a listed function, with its reason, and the hook does not hold it", () => {
  for (const entry of EXPECTED_EXEMPT) {
    const f = listed.find((x) => x.file === entry.file && x.source.includes(entry.needle));
    assert.ok(
      f,
      `the exempt entry ${entry.file} :: ${entry.needle} matches no listed function`,
    );
    assert.ok(
      f.missingByHook.length > 0,
      `${entry.file} :: ${entry.needle} is held by the hook now: remove its exempt entry`,
    );
  }
});

test("every listed function is held or exempt", () => {
  const unclaimed = listed.filter((f) => {
    const held = EXPECTED_HELD.some(([file, name]) => file === f.file && name === f.name);
    const exempt = EXPECTED_EXEMPT.some((x) => x.file === f.file && f.source.includes(x.needle));
    return !held && !exempt;
  });
  assert.deepEqual(
    unclaimed.map((f) => `${f.file} :: ${f.name} (L${f.line}) unheld: ${f.missing.join(", ")}`),
    [],
    "these functions wait and then show words or change the page, but are neither held nor exempt",
  );
});
