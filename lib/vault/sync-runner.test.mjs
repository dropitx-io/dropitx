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
  const second = fakes({ listValue: { added: 1, gone: 0 } });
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

test("Y3: network gives offline, the other vaults stay queued, nothing runs by itself, a new request runs", async () => {
  const subject = fakes({
    vaultAnswer: (id) => (id === "v1" ? { ok: false, code: "network" } : null),
  });
  const states = [];
  const runner = createSyncRunner({ ...subject, onState: (state) => states.push(state.kind) });
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "the run ends at the failure");
  assert.deepEqual(runner.state(), { kind: "offline" });
  await tick();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "nothing runs by itself");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "list", "vault:v2"], "a new request runs");
  assert.deepEqual(states, ["syncing", "offline", "syncing", "synced"]);
});

test("Y4: rate-limited gives paused until the given time; syncNow runs; after the time a request runs", async () => {
  const clock = { value: 1_000 };
  let answer = (id) => (id === "v1" ? { ok: false, code: "rate-limited", pausedUntil: 5_000 } : null);
  const subject = fakes({ vaultAnswer: (id) => answer(id) });
  const runner = createSyncRunner({ ...subject, now: () => clock.value });
  runner.request("v1");
  runner.request("v2");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "paused", until: 5_000 });
  // Before the time: a request remembers and does nothing.
  runner.request("v2");
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"]);
  // syncNow runs while paused.
  runner.syncNow();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "list", "vault:v2"]);
  assert.deepEqual(runner.state().kind, "synced", "the pause is gone after a run");
  // Paused again, then past the time a request runs.
  answer = (id) => (id === "v3" ? { ok: false, code: "rate-limited", pausedUntil: 8_000 } : null);
  runner.request("v3");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "paused", until: 8_000 });
  runner.request("v3");
  await tick();
  assert.deepEqual(subject.calls.slice(-1), ["vault:v3"], "still paused: no new run");
  answer = () => null;
  clock.value = 9_000;
  runner.request("v3");
  await runner.flush();
  assert.deepEqual(subject.calls.slice(-2), ["list", "vault:v3"], "after the time the request runs");
  assert.deepEqual(runner.state().kind, "synced");
});

test("Y5: locked gives stopped; request does nothing; resume runs what was remembered", async () => {
  const subject = fakes({
    vaultAnswer: (id) => (id === "v1" ? { ok: false, code: "locked" } : null),
  });
  const runner = createSyncRunner(subject);
  runner.request("v1");
  await runner.flush();
  assert.deepEqual(runner.state(), { kind: "stopped", code: "locked" });
  runner.request("v2");
  await tick();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "a stopped runner does nothing");
  runner.syncNow();
  await tick();
  assert.deepEqual(subject.calls, ["list", "vault:v1"], "syncNow does nothing while stopped");
  runner.resume();
  await runner.flush();
  assert.deepEqual(subject.calls, ["list", "vault:v1", "list", "vault:v2"], "resume runs what was remembered");
});

test("Y6: storage-limit and every other code give their states", async () => {
  const storage = fakes({ vaultAnswer: () => ({ ok: false, code: "storage-limit" }) });
  const one = createSyncRunner(storage);
  one.request("v1");
  await one.flush();
  assert.deepEqual(one.state(), { kind: "storage-full" });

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
