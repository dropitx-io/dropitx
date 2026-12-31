// The sync runner (brief 1.4): Y1 to Y10, with fake sync functions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSyncRunner } from "./sync-runner.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

const REPORT = { code: "ok", pausedUntil: null, pulled: 0, merged: 0, conflictCopies: 0, refused: 0, pushed: 0, skipped: 0 };
const okReport = () => ({ ok: true, value: { ...REPORT } });

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A recorder over fake sync functions; the ids the list names go into the ok value. */
function fakes({ listValue = [], vaultAnswer } = {}) {
  const calls = [];
  return {
    calls,
    syncVaultList: async () => {
      calls.push("list");
      return { ok: true, value: listValue };
    },
    syncVault: async (vaultId) => {
      calls.push(`vault:${vaultId}`);
      const answer = vaultAnswer ? await vaultAnswer(vaultId, calls.length) : null;
      return answer ?? okReport();
    },
  };
}

test("Y1: two requests before any run make one run; a null request never syncs a vault twice", async () => {
  const first = fakes({ listValue: ["v1", "v2"] });
  const runner = createSyncRunner(first);
  runner.request("v1");
  runner.request("v2");
  assert.equal(runner.state().kind, "syncing", "the run starts at once");
  await runner.flush();
  assert.deepEqual(first.calls, ["list", "vault:v1", "vault:v2"]);
  assert.equal(runner.state().kind, "synced");

  // request(null) then request(id): the list and that vault, never twice.
  const second = fakes({ listValue: ["v1"] });
  const other = createSyncRunner(second);
  other.request(null);
  other.request("v1");
  await other.flush();
  assert.deepEqual(second.calls, ["list", "vault:v1"]);

  // A null request over a list that names ids syncs every vault it names.
  const third = fakes({ listValue: ["a", "b"] });
  const one = createSyncRunner(third);
  one.request(null);
  await one.flush();
  assert.deepEqual(third.calls, ["list", "vault:a", "vault:b"]);
});

test("Y2: a request during a run is taken by a second run that starts by itself", async () => {
  const gate = deferred();
  const subject = fakes({
    vaultAnswer: (id) => (id === "v1" && !gate.settled ? gate.promise : null),
  });
  const runner = createSyncRunner(subject);
  runner.request("v1");
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"]);
  runner.request("v2");
  gate.resolve();
  gate.settled = true;
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "list", "vault:v2"], "the second run syncs the list first");
  assert.equal(runner.state().kind, "synced");
});

test("Y3: network gives offline; the refused vault is requeued last; nothing runs by itself; a new request runs", async () => {
  const subject = fakes({
    vaultAnswer: (id) => (id === "v1" ? { ok: false, code: "network" } : null),
  });
  const states = [];
  const runner = createSyncRunner({ ...subject, onState: (state) => states.push(state.kind) });
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "offline" });
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "the run ends at the failure");
  await tick();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "nothing runs by itself");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(
    subject.calls,
    ["list", "vault:v1", "list", "vault:v2", "vault:v1"],
    "the others sync before the refused vault is tried again",
  );
  assert.deepEqual(runner.state(), { kind: "offline" }, "still offline while v1 refuses");
  assert.deepEqual(states, ["syncing", "offline", "syncing", "offline"]);
});

test("Y4: rate-limited gives paused until the given time; syncNow syncs the others first; after the time the refused vault is retried", async () => {
  const clock = { value: 1_000 };
  let answer = (id) => (id === "v1" ? { ok: false, code: "rate-limited", pausedUntil: 5_000 } : null);
  const subject = fakes({ vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner({ ...subject, now: () => clock.value });
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "paused", until: 5_000 });
  assert.deepEqual(subject.calls, ["list", "vault:v1"]);
  // Before the time: a request remembers and does nothing.
  runner.request("v2");
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"]);
  // syncNow runs while paused: the other vault first, the refused one last.
  runner.syncNow();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "list", "vault:v2", "vault:v1"]);
  assert.deepEqual(runner.state(), { kind: "paused", until: 5_000 }, "still paused while v1 refuses");
  // After the time a request runs, and the queue holds only the refused vault.
  answer = () => null;
  clock.value = 6_000;
  runner.request("v1");
  await runner.flush();
  assert.deepEqual(runner.state().kind, "synced");
  assert.deepEqual(subject.calls.slice(-1), ["vault:v1"], "only the refused vault was left to sync");
});

test("Y5: locked gives stopped; request does nothing; resume runs what was remembered, refused vault last", async () => {
  let answer = (id) => (id === "v1" ? { ok: false, code: "locked" } : null);
  const subject = fakes({ vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner(subject);
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "stopped", code: "locked" });
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "the run ends at the lock");
  runner.request("v2");
  await tick();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "a stopped runner does nothing");
  runner.syncNow();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "syncNow does nothing while stopped");
  answer = () => null;
  runner.resume();
  await runner.flush();
  assert.deepEqual(
    subject.calls,
    ["list", "vault:v1", "list", "vault:v2", "vault:v1"],
    "resume runs what was remembered, the refused vault last",
  );
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y6: storage-limit, server-error and account-changed give their states; a storage-full vault is retried last", async () => {
  let storageAnswer = (id) => (id === "v1" ? { ok: false, code: "storage-limit" } : null);
  const storage = fakes({ vaultAnswer: (id) => storageAnswer(id) });
  const one = createSyncRunner(storage);
  one.request("v1");
  one.request("v2");
  await one.flush();
  assert.deepEqual(one.state(), { kind: "storage-full" });
  storageAnswer = () => null;
  storage.calls.length = 0;
  one.syncNow();
  await one.flush();
  assert.deepEqual(one.state().kind, "synced");
  assert.deepEqual(storage.calls, ["list", "vault:v2", "vault:v1"], "the refused vault is retried, last");

  const server = fakes({ vaultAnswer: () => ({ ok: false, code: "server-error" }) });
  const two = createSyncRunner(server);
  two.request("v1");
  await two.flush();
  assert.deepEqual(two.state(), { kind: "error", code: "server-error" });

  const refused = fakes({ vaultAnswer: () => ({ ok: false, code: "account-changed" }) });
  const three = createSyncRunner(refused);
  three.request("v1");
  await three.flush();
  assert.deepEqual(three.state(), { kind: "stopped", code: "account-changed" });
});

test("Y7: flush waits for a run in flight", async () => {
  const gate = deferred();
  const subject = fakes({ vaultAnswer: () => gate.promise });
  const runner = createSyncRunner(subject);
  runner.request("v1");
  await tick();
  let settled = false;
  const done = runner.flush().then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, "flush waits while the run is in flight");
  gate.resolve();
  await done;
  assert.equal(settled, true);
});

test("Y8: the vault list failing ends the run before any vault", async () => {
  const subject = {
    calls: [],
    syncVaultList: async () => ({ ok: false, code: "network" }),
    syncVault: async (vaultId) => {
      subject.calls.push(`vault:${vaultId}`);
      return okReport();
    },
  };
  const runner = createSyncRunner(subject);
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(subject.calls, [], "no vault was called");
  assert.deepEqual(runner.state(), { kind: "offline" });
});

test("Y9: onState is called with syncing and then the end state", async () => {
  const subject = fakes({});
  const states = [];
  const runner = createSyncRunner({ ...subject, onState: (state) => states.push(state) });
  runner.request("v1");
  await runner.flush();
  assert.deepEqual(states, [{ kind: "syncing" }, { kind: "synced", at: states[1].at }]);
  assert.equal(runner.state().kind, "synced");
});

test("Y10: dispose during a run — later vaults are not called, nothing new starts, onState is quiet", async () => {
  const gate = deferred();
  const subject = fakes({
    vaultAnswer: (id) => (id === "v2" ? gate.promise : null),
  });
  const states = [];
  const runner = createSyncRunner({ ...subject, onState: (state) => states.push(state.kind) });
  runner.request("v1");
  runner.request("v2");
  runner.request("v3");
  await tick();
  assert.deepEqual(states, ["syncing"]);
  runner.dispose();
  gate.resolve();
  gate.settled = true;
  await tick();
  await tick();
  assert.deepEqual(subject.calls.slice(0, 3), ["list", "vault:v1", "vault:v2"], "the vaults after the one in flight are not called");
  const after = [...subject.calls];
  const statesAfter = [...states];
  runner.request("v4");
  runner.syncNow();
  runner.resume();
  await tick();
  await tick();
  assert.deepEqual(subject.calls, after, "nothing new starts");
  assert.deepEqual(states, statesAfter, "onState is not called again");
  await runner.flush();
});

test("Y11: a refused vault is tried again, last, by the next run", async () => {
  let answer = (id) => (id === "v1" ? { ok: false, code: "server-error" } : null);
  const subject = fakes({ vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner(subject);
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "error", code: "server-error" });
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "the run ends at the failure");
  // The server accepts again: the next run syncs v2 first, then the refused v1 — even though only v2 was asked for.
  answer = () => null;
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(
    subject.calls,
    ["list", "vault:v1", "list", "vault:v2", "vault:v1"],
    "the refused vault is tried again, after every other vault",
  );
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y12: a vault that left the list is not synced again; not-found makes the runner forget it", async () => {
  let list = ["v1", "v2"];
  let answer = () => null;
  const subject = {
    calls: [],
    syncVaultList: async () => {
      subject.calls.push("list");
      return { ok: true, value: list };
    },
    syncVault: async (vaultId) => {
      subject.calls.push(`vault:${vaultId}`);
      return answer(vaultId) ?? { ok: true, value: null };
    },
  };
  const runner = createSyncRunner(subject);
  runner.request(null);
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "vault:v2"]);
  // v1 leaves the list: the next full request never syncs it again.
  list = ["v2"];
  subject.calls.length = 0;
  runner.request(null);
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v2"], "the vault that left the list is forgotten");
  assert.deepEqual(runner.state().kind, "synced");
  // The list still names v2, but the server answers not-found: the run ends at v2 and v2 is forgotten.
  list = ["v1", "v2"];
  answer = (id) => (id === "v2" ? { ok: false, code: "not-found" } : null);
  subject.calls.length = 0;
  runner.request(null);
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "vault:v2"], "the run ends at the vault that is not on the server");
  assert.deepEqual(runner.state(), { kind: "error", code: "not-found" });
  // The list drops v2 as well, and it accepts again: v2 is never synced again.
  list = ["v1"];
  answer = () => null;
  subject.calls.length = 0;
  runner.request(null);
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "the forgotten vault is not synced again");
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y13: a vault behind one that answers not-found is not dropped", async () => {
  let answer = (id) => (id === "a" ? { ok: false, code: "not-found" } : null);
  const subject = fakes({ listValue: ["a", "c"], vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner(subject);
  runner.request(null);
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "error", code: "not-found" }, "not-found for a vault the list names is a fault");
  assert.deepEqual(subject.calls, ["list", "vault:a"], "the run ends at that vault");
  // Sync now: the vault behind it was kept in the queue and syncs; the forgotten one is not asked again.
  answer = () => null;
  runner.syncNow();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:a", "list", "vault:c"], "c was queued and syncs; a is forgotten");
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y14: an old address — not-found for a vault the list does not name is skipped and the run goes on", async () => {
  let answer = (id) => (id === "x" ? { ok: false, code: "not-found" } : null);
  const subject = fakes({ listValue: ["b"], vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner(subject);
  runner.request("x");
  runner.request("b");
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:x", "vault:b"], "the old address is skipped without a fault and b syncs");
  assert.deepEqual(runner.state().kind, "synced", "an old address is not a fault");
  // Sync now: the forgotten address is not asked again.
  subject.calls.length = 0;
  runner.syncNow();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:b"], "x is forgotten");
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y15: vault-gone is skipped, the vault is forgotten and the run goes on", async () => {
  let list = ["g", "y"];
  let answer = (id) => (id === "g" ? { ok: false, code: "vault-gone" } : null);
  const subject = {
    calls: [],
    syncVaultList: async () => {
      subject.calls.push("list");
      return { ok: true, value: list };
    },
    syncVault: async (vaultId) => {
      subject.calls.push(`vault:${vaultId}`);
      return answer(vaultId) ?? { ok: true, value: null };
    },
  };
  const runner = createSyncRunner(subject);
  runner.request(null);
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:g", "vault:y"], "the run goes on after the vault-gone");
  assert.deepEqual(runner.state().kind, "synced", "a vault deleted on another device is not a fault");
  // Sync now after the list drops g: only y syncs, and g is not asked again.
  list = ["y"];
  subject.calls.length = 0;
  runner.syncNow();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:y"], "g is forgotten");
  assert.deepEqual(runner.state().kind, "synced");
});
