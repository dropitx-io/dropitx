// S53: the random test, ported from Oyakata's fuzz-honest.mjs and
// fuzz-faulty.mjs. Deterministic (seeded choices and ids), three clients, one
// fake server. The honest run: seeds 1 to 12, 200 steps. The faulty run:
// seeds 1 to 6, 200 steps. Both must stay under 10 seconds together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
import { createVaultTransport } from "./transport-http.ts";
import { createSyncEngine } from "./sync.ts";
import { createMemoryVaultStore } from "./memory-store.ts";
import { encryptItem, decryptItem } from "../crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../crypto/bytes.ts";

const dec = new TextDecoder();
const MARK = /^m\d+-\d+-\d$/;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidGen(r) {
  return () => {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) b[i] = Math.floor(r() * 256);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
}

function makeClient(server, clock, user, randomUuid, onCode, faulty) {
  const store = createMemoryVaultStore();
  const st = { offline: false, opens: 0 };
  const crypto = {
    async seal(plaintext, meta) {
      const { container, dataKey } = await encryptItem(plaintext, meta);
      return { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) };
    },
    async open(blob, dekWrapped) {
      st.opens += 1;
      return decryptItem(blob, b64urlDecode(dekWrapped).slice(0, 32));
    },
  };
  const session = { capture() { return user; }, assert() {}, isUnlocked() { return true; } };
  const fetchFn = async (path, init) => {
    if (st.offline) throw new Error("offline");
    return server.fetch(path, init);
  };
  const engine = createSyncEngine({ store, transport: createVaultTransport({ fetchFn, timeoutMs: 5000 }), crypto, session, now: () => clock.value, randomUuid });
  const plain = ["network", "not-found", "path-taken", "path-rule7", ...(faulty ? ["server-error", "rate-limited"] : [])];
  const wrap = {};
  for (const name of Object.keys(engine)) {
    wrap[name] = async (...args) => {
      const answer = await engine[name](...args);
      if (!answer.ok && !plain.includes(answer.code)) onCode(answer.code, name);
      return answer;
    };
  }
  return { store, engine: wrap, st, crypto, user };
}

const noteText = (path, lines) => ["---", `path: ${path}`, "dx-save-count: 1", "---", ...lines].join("\n") + "\n";

/** The body of a note text: everything after the front matter's closing fence. */
const bodyOnly = (text) => {
  const lines = text.split("\n");
  const at = lines.indexOf("---", 1);
  return at === -1 ? text : lines.slice(at + 1).join("\n");
};

async function held(c, v) {
  const out = new Map();
  for (const item of await c.store.listItems(v)) {
    if (item.server?.deleted) continue;
    const current = item.pending ?? item.base;
    if (!current) continue;
    out.set(item.id, { rec: item, text: dec.decode((await c.crypto.open(current.blob, current.dekWrapped)).plaintext) });
  }
  return out;
}

async function liveTexts(c, v) {
  const out = new Map();
  for (const [id, h] of await held(c, v)) out.set(id, h.text);
  return out;
}

async function serverTexts(c, server, v) {
  const out = new Map();
  for (const [id, item] of server.state().get(v).items) {
    if (!item.deleted) out.set(id, dec.decode((await c.crypto.open(new Uint8Array(item.blob), item.dek_wrapped)).plaintext));
  }
  return out;
}

const diff = (a, b) => {
  const keys = new Set([...a.keys(), ...b.keys()]);
  let n = 0;
  for (const k of keys) if (a.get(k) !== b.get(k)) n += 1;
  return n;
};

/**
 * One seeded run. mode "honest" runs the plain step mix; mode "faulty" adds
 * the faulty-server steps (old containers handed back, meta-only conflicts,
 * lost answers, a 500, a 429). Returns the measured invariants of the run.
 */
async function runSeed(mode, seed, steps, nClients) {
  const r = rng(seed * 7919 + 17);
  const clock = { value: 1_700_000_000_000 + seed * 1000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const codes = [];
  const clients = [];
  for (let i = 0; i < nClients; i += 1) {
    clients.push(makeClient(server, clock, "client" + i, uuidGen(rng(seed * 104729 + 1 + i)), (code) => codes.push(code), mode === "faulty"));
  }
  const [A] = clients;
  const v = (await A.engine.createVault(null)).value.id;
  for (const c of clients) await c.engine.syncVaultList();
  await A.engine.createNote(v, noteText("n0.md", ["l1", "l2", "l3", "l4"]));
  await A.engine.syncVault(v);
  for (const c of clients) await c.engine.syncVault(v);
  const alive = new Map();
  const reached = new Set();
  let n = 0;
  let metaOnly = false;
  const gone = new Set();
  const prevWhere = new Map();
  const exitTomb = new Set();
  const exitOver = new Set();
  const exitReplay = new Set();
  const sameBytes = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);
  // The overlapping mode's fourth invariant: every marker a device saved is
  // still somewhere on that device after the calls end — in the note, a
  // pending, a conflict copy, a trash entry, or a merge that keeps the line.
  // A marker that a later save replaced on the note leaves every device's
  // expectations (the replacing version converges to all devices). Lines the
  // user deleted afterwards may be gone only when the contract dropped that
  // delete (it met a changed version: the note is not deleted, so it has no
  // trash copy), which shows as no waiting delete on the record at the end.
  const expected = clients.map(() => new Map());
  const deletedAfter = clients.map(() => new Set());
  const forget = (marker) => { for (const m of expected) m.delete(marker); };

  const scan = async () => {
    const now = await serverTexts(A, server, v);
    const where = new Map();
    for (const [id, t] of now) {
      for (const line of t.split("\n")) {
        if (MARK.test(line) && alive.has(line)) {
          reached.add(line);
          if (!where.has(line)) where.set(line, new Set());
          where.get(line).add(id);
        }
      }
    }
    const tombs = new Set([...server.state().get(v).items].filter(([, item]) => item.deleted).map(([id]) => id));
    for (const [marker, ids] of prevWhere) {
      if (where.has(marker) || gone.has(marker) || !alive.has(marker)) continue;
      if ([...ids].every((id) => tombs.has(id))) gone.add(marker);
    }
    prevWhere.clear();
    for (const [marker, ids] of where) prevWhere.set(marker, ids);
  };
  await scan();

  for (let step = 0; step < steps; step += 1) {
    clock.value += 1000 + Math.floor(r() * 4000);
    const c = clients[Math.floor(r() * clients.length)];
    const ci = clients.indexOf(c);
    const pick = r();
    // The overlapping mode: a sync of the same vault runs while the step's
    // local call is made; both are waited for at the end of the step.
    let overlap = null;
    if (mode === "overlap" && pick >= 0.2 && pick < 0.77) overlap = c.engine.syncVault(v);
    if (pick < 0.06) c.st.offline = r() < 0.7;
    else if (pick < 0.1) { const o = clients[Math.floor(r() * clients.length)]; o.st.offline = !o.st.offline; }
    else if (pick < 0.2) {
      n += 1;
      const marker = `m${seed}-${step}-${c.user.slice(-1)}`;
      const created = noteText(`n${seed}x${n}.md`, ["l1", marker]);
      const res = await c.engine.createNote(v, created);
      if (res.ok) {
        alive.set(marker, res.value.id);
        expected[ci].set(marker, res.value.id);
      }
    } else if (pick < 0.58) {
      const h = await held(c, v);
      const ids = [...h.keys()];
      if (ids.length > 0) {
        const id = ids[Math.floor(r() * ids.length)];
        const lines = h.get(id).text.split("\n");
        const body = lines.slice(4);
        if (body.length > 0 && body[body.length - 1] === "") body.pop();
        const marker = `m${seed}-${step}-${c.user.slice(-1)}`;
        if (r() < 0.4 || body.length < 5) body.push(marker);
        else {
          const k = Math.floor(r() * body.length);
          const old = body[k];
          if (MARK.test(old)) { alive.delete(old); forget(old); }
          body[k] = marker;
        }
        alive.set(marker, id);
        const saved = [...lines.slice(0, 4), ...body].join("\n") + "\n";
        const res = await c.engine.saveNote(v, id, saved);
        if (!res.ok) alive.delete(marker);
        else {
          expected[ci].set(marker, id);
          deletedAfter[ci].delete(id);
        }
        if (overlap !== null && res.ok) {
          // The save's text was read before the concurrent sync ran, and a save
          // replaces the note: any marker of the version the save lands on that
          // the save does not carry is replaced by this save.
          const row = server.state().get(v).items.get(id);
          if (row !== undefined && !row.deleted && row.blob !== null) {
            const landed = dec.decode((await A.crypto.open(new Uint8Array(row.blob), row.dek_wrapped)).plaintext);
            for (const line of landed.split("\n")) {
              if (MARK.test(line) && !saved.includes(line)) { alive.delete(line); forget(line); }
            }
          }
        }
      }
    } else if (pick < 0.68) {
      const h = await held(c, v);
      const ids = [...h.keys()].filter((id) => h.get(id).rec.pending === null);
      if (ids.length > 0) {
        const delId = ids[Math.floor(r() * ids.length)];
        const res = await c.engine.deleteNote(v, delId);
        if (res.ok) deletedAfter[ci].add(delId);
      }
    } else if (pick < (mode === "faulty" ? 0.72 : 0.72) && false) {
      // (the restore branch, shared below)
    } else if (pick < 0.72 || ((mode === "honest" || mode === "overlap") && pick < 0.77)) {
      const t = await c.store.listTrash(v);
      const ok = [];
      for (const e of t) {
        const rec = await c.store.getItem(v, e.itemId);
        if (rec === null || rec.pending === null) ok.push(e);
      }
      if (ok.length > 0) await c.engine.restoreFromTrash(v, ok[Math.floor(r() * ok.length)].entryId);
    } else if (mode === "faulty" && pick < 0.77) {
      const kind = r();
      const ids = [...server.state().get(v).items.keys()];
      const faults = server.state().get(v).cursor > 0 && metaOnly ? [{ kind: "meta-only-conflict" }] : [];
      if (kind < 0.4 && ids.length > 0) {
        const id = ids[Math.floor(r() * ids.length)];
        const hist = server.history(v, id);
        if (hist.length > 1) {
          const ver = hist[Math.floor(r() * (hist.length - 1))];
          if (ver.blob) faults.push({ kind: "server-write", itemId: id, blob: ver.blob, dekWrapped: ver.dek_wrapped });
        }
      } else if (kind < 0.55) {
        metaOnly = r() < 0.7;
        if (metaOnly) faults.push({ kind: "meta-only-conflict" });
      } else if (kind < 0.75 && ids.length > 0) {
        const id = ids[Math.floor(r() * ids.length)];
        faults.push({ kind: "lost-answer", method: "PUT", path: `/api/vaults/${v}/items/${id}` });
      } else if (kind < 0.85 && ids.length > 0) {
        const id = ids[Math.floor(r() * ids.length)];
        faults.push({ kind: "lost-answer", method: "DELETE", path: `/api/vaults/${v}/items/${id}?expected_revision=*` });
      } else if (kind < 0.93) {
        faults.push({ kind: "answer", method: "*", path: `/api/vaults/${v}/*`, status: 500, body: { detail: { code: "boom" } } });
      } else {
        faults.push({ kind: "answer", method: "GET", path: `/api/vaults/${v}/changes*`, status: 429, body: { detail: { code: "rate_limited" } } });
      }
      server.setFaults(faults);
    } else {
      await c.engine.syncVault(v);
    }
    if (overlap !== null) await overlap;
    await scan();
  }
  for (const c of clients) c.st.offline = false;
  server.setFaults([]);
  const fin = [];
  for (let i = 0; i < 8; i += 1) {
    const row = [];
    for (const c of clients) {
      const s = await c.engine.syncVault(v);
      row.push(s.ok ? "ok" : s.code);
    }
    fin.push(row.join("/"));
    if (row.every((x) => x === "ok") && i >= 3) break;
    if (row.some((x) => x === "rate-limited")) clock.value += 120_000;
  }
  await scan();

  // How each marker left each note that held it on the server: by a tombstone
  // (the user deleted the note), by a replay (the server handed an old
  // version back), or by an overwrite (a loss).
  for (const id of server.state().get(v).items.keys()) {
    const hist = server.history(v, id);
    const seenBlobs = [];
    let present = new Set();
    let prevCount = -1;
    for (const ver of hist) {
      const text = ver.deleted || ver.blob === null ? null : dec.decode((await A.crypto.open(new Uint8Array(ver.blob), ver.dek_wrapped)).plaintext);
      if (text === null) {
        for (const m of present) exitTomb.add(m);
        present = new Set();
        prevCount = -1;
        seenBlobs.length = 0;
        continue;
      }
      const count = Number((/dx-save-count: (\d+)/.exec(text) || [])[1]);
      const replay = seenBlobs.some((b) => sameBytes(b, ver.blob)) || (prevCount >= 0 && count < prevCount);
      seenBlobs.push(ver.blob);
      const nowM = new Set(text.split("\n").filter((l) => MARK.test(l)));
      for (const m of present) if (!nowM.has(m)) (replay ? exitReplay : exitOver).add(m);
      present = nowM;
      prevCount = count;
    }
  }

  const texts = [];
  for (const c of clients) texts.push(await liveTexts(c, v));
  const ts = await serverTexts(A, server, v);
  const allText = [...ts.values()].join("\n");
  const lost = [];
  for (const [marker, id] of alive) {
    if (allText.includes(marker)) continue;
    if (exitOver.has(marker)) {
      if (exitTomb.has(marker) || exitReplay.has(marker)) continue;
    } else if (exitTomb.has(marker) || exitReplay.has(marker)) continue;
    lost.push(`${marker}=${id.slice(0, 8)}/${exitOver.has(marker) ? "overwritten" : reached.has(marker) ? "seen" : "unseen"}`);
  }
  if (process.env.FUZZ_DEBUG && lost.length > 0) {
    const seenIds = new Set();
    for (const entry of lost) {
      const [marker, rest] = entry.split("=");
      const id = rest.split("/")[0].length === 8 ? [...alive.entries()].find(([, i]) => i.slice(0, 8) === rest.split("/")[0])?.[1] : null;
      const realId = [...alive.entries()].find(([m, i]) => m === marker)?.[1];
      if (realId === undefined || seenIds.has(realId)) continue;
      seenIds.add(realId);
      console.error("LOSTNOTE", marker, realId);
      for (const [ver, h] of (server.history(v, realId) || []).entries()) {
        const text = h.deleted || h.blob === null ? null : dec.decode((await A.crypto.open(new Uint8Array(h.blob), h.dek_wrapped)).plaintext);
        console.error("  v" + ver, h.deleted ? "TOMB" : text === null ? "noblob" : JSON.stringify({ count: (/dx-save-count: (\d+)/.exec(text) || [])[1], markers: text.split("\n").filter((l) => MARK.test(l)) }));
      }
    }
  }
  const pend = (await Promise.all(clients.map((c) => c.store.listItems(v))))
    .map((items) => items.filter((i) => i.pending !== null || i.pendingDelete !== null).length)
    .reduce((a, b) => a + b, 0);
  const dC = texts.reduce((acc, t) => acc + diff(t, ts), 0);
  const dS = texts.reduce((acc, t, i) => acc + (i ? diff(t, texts[0]) : 0), 0);
  // The fourth invariant of the overlapping mode: every line a device saved is
  // still somewhere on that device after the calls end — in the note, a
  // pending, a conflict copy, a trash entry, or a merge of it with another
  // device's lines (a merge keeps the device's lines). Lines the user deleted
  // afterwards may be gone only when the contract dropped that delete (it met
  // a changed version: the note is not deleted, so it has no trash copy),
  // which shows as no waiting delete on the record at the end.
  const savedMissing = [];
  for (let i = 0; i < clients.length; i += 1) {
    const c = clients[i];
    const bodies = new Set();
    for (const item of await c.store.listItems(v)) {
      const current = item.pending ?? item.base;
      if (!current) continue;
      bodies.add(bodyOnly(dec.decode((await c.crypto.open(current.blob, current.dekWrapped)).plaintext)));
    }
    for (const entry of await c.store.listTrash(v)) {
      bodies.add(bodyOnly(dec.decode((await c.crypto.open(entry.blob, entry.dekWrapped)).plaintext)));
    }
    const lineSets = [...bodies].map((body) => new Set(body.split("\n")));
    for (const [marker, id] of expected[i]) {
      if (lineSets.some((set) => set.has(marker))) continue;
      if (deletedAfter[i].has(id)) {
        const rec = await c.store.getItem(v, id);
        if (rec === null || rec.pendingDelete === null) continue;
      }
      savedMissing.push(`${c.user}:${marker}`);
      if (process.env.FUZZ_DEBUG) {
        const rec = await c.store.getItem(v, id);
        console.error("MISSING", c.user, marker, id, JSON.stringify([...lineSets].map((s) => [...s])));
        console.error("  rec", rec === null ? "null" : JSON.stringify({ pending: rec.pending === null ? null : rec.pending.count, base: rec.base !== null, pendingDelete: rec.pendingDelete, marks: rec.marks }));
        for (const item of await c.store.listItems(v)) {
          const cur = item.pending ?? item.base;
          if (!cur) continue;
          const t = dec.decode((await c.crypto.open(cur.blob, cur.dekWrapped)).plaintext);
          console.error("  item", item.id.slice(0, 8), item.id === id ? "note" : (item.pending?.copyOf === id ? "copy-of" : "other"), JSON.stringify(bodyOnly(t).split("\n")));
        }
        for (const entry of await c.store.listTrash(v)) {
          const t = dec.decode((await c.crypto.open(entry.blob, entry.dekWrapped)).plaintext);
          console.error("  trash", entry.entryId.slice(0, 8), "item", entry.itemId.slice(0, 8), "tomb", entry.tombstoneRevision, JSON.stringify(bodyOnly(t).split("\n")));
        }
      }
    }
  }
  // invalid-text is a plain answer of a save (the fuzz's rebuilt texts hit it
  // on conflict copies); the original scripts filter it the same way.
  return { codes: [...new Set(codes)].filter((code) => code !== "invalid-text"), fin, dC, dS, pend, lost, texts, ts, savedMissing };
}

test("S53a: the honest random run keeps every edit and converges", async () => {
  const started = performance.now();
  for (let seed = 1; seed <= 12; seed += 1) {
    const run = await runSeed("honest", seed, 200, 3);
    assert.deepEqual(run.codes, [], `seed ${seed}: unexpected codes ${run.codes.join(",")}`);
    assert.equal(run.lost.length, 0, `seed ${seed}: lost ${run.lost.join(",")}`);
    assert.equal(run.pend, 0, `seed ${seed}: ${run.pend} pendings left`);
    assert.equal(run.dC, 0, `seed ${seed}: ${run.dC} notes differ from the server`);
    assert.equal(run.dS, 0, `seed ${seed}: the devices differ by ${run.dS}`);
    for (const row of run.fin) assert.equal(row, "ok/ok/ok", `seed ${seed}: a final sync answered ${row}`);
  }
  assert.ok(performance.now() - started < 10_000, "the honest run took over 10 s");
});

test("S53b: the faulty random run loses nothing and recovers", async () => {
  const started = performance.now();
  let diverged = 0;
  for (let seed = 1; seed <= 6; seed += 1) {
    const run = await runSeed("faulty", seed, 200, 3);
    assert.deepEqual(run.codes, [], `seed ${seed}: unexpected codes ${run.codes.join(",")}`);
    assert.equal(run.lost.length, 0, `seed ${seed}: lost ${run.lost.join(",")}`);
    assert.equal(run.pend, 0, `seed ${seed}: ${run.pend} pendings left`);
    if (run.dC + run.dS > 0) diverged += 1;
    const tail = run.fin.slice(-2);
    for (const row of tail) assert.equal(row, "ok/ok/ok", `seed ${seed}: the spent faults left ${row}`);
  }
  assert.ok(diverged <= 2, `${diverged} seeds diverged`);
  assert.ok(performance.now() - started < 10_000, "the faulty run took over 10 s");
});

test("S53c: the overlapping random run keeps every saved text and converges", async () => {
  const started = performance.now();
  for (let seed = 1; seed <= 4; seed += 1) {
    const run = await runSeed("overlap", seed, 150, 3);
    assert.deepEqual(run.codes, [], `seed ${seed}: unexpected codes ${run.codes.join(",")}`);
    assert.equal(run.lost.length, 0, `seed ${seed}: lost ${run.lost.join(",")}`);
    assert.equal(run.pend, 0, `seed ${seed}: ${run.pend} pendings left`);
    assert.deepEqual(run.savedMissing, [], `seed ${seed}: saved texts missing ${run.savedMissing.join(",")}`);
    for (const row of run.fin) assert.equal(row, "ok/ok/ok", `seed ${seed}: a final sync answered ${row}`);
  }
  assert.ok(performance.now() - started < 20_000, "the overlapping run took over 20 s");
});
