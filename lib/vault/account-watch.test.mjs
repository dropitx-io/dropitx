// An account switch or sign-out in another tab, as this tab sees it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SETTLE_MS, storedAccountKey, storedUid, watchAccount } from "./account-watch.ts";

const KEY = storedAccountKey("api-key");
const user = (uid) => JSON.stringify({ uid, email: `${uid}@example.test` });

/** A tab: a stored value, the events, and timers run by hand. */
function tab(initial) {
  const values = new Map(initial === null ? [] : [[KEY, initial]]);
  const target = new EventTarget();
  const timers = [];
  let changes = 0;
  const stop = watchAccount({
    uid: "uid-a",
    apiKey: "api-key",
    storage: { getItem: (key) => values.get(key) ?? null },
    target,
    onChanged: () => (changes += 1),
    schedule: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return () => (timer.live = false);
    },
  });
  const emit = (key) => target.dispatchEvent(Object.assign(new Event("storage"), { key }));
  return {
    stop,
    timers,
    target,
    changes: () => changes,
    /** Another tab writes the stored user. */
    write(value, event = KEY) {
      if (value === null) values.delete(KEY);
      else values.set(KEY, value);
      emit(event);
    },
    emit,
    runTimers: () => timers.splice(0).forEach((timer) => timer.live && timer.fn()),
  };
}

test("the key is the Firebase web SDK's, and only a uid is read from it", () => {
  assert.equal(KEY, "firebase:authUser:api-key:[DEFAULT]");
  assert.equal(storedUid(user("uid-a")), "uid-a");
  for (const raw of [null, "", "{", "null", "[]", '{"uid":7}', '{"uid":""}']) assert.equal(storedUid(raw), null, String(raw));
});

test("another account signing in is reported at once, and once", () => {
  const t = tab(user("uid-a"));
  assert.equal(t.changes(), 0);
  t.write(user("uid-b"));
  t.write(user("uid-c"));
  t.emit(KEY);
  assert.equal(t.changes(), 1);
});

test("a sign-out is reported after the wait", () => {
  const t = tab(user("uid-a"));
  t.write(null);
  assert.equal(t.changes(), 0);
  assert.equal(t.timers[0].ms, SETTLE_MS);
  t.runTimers();
  assert.equal(t.changes(), 1);
});

test("a tab that loads removes the user and writes it again: nothing changed", () => {
  const t = tab(user("uid-a"));
  t.write(null);
  t.write(user("uid-a"));
  t.runTimers();
  assert.equal(t.changes(), 0);
});

test("clearing the whole storage counts as a sign-out", () => {
  const t = tab(user("uid-a"));
  t.write(null, null);
  t.runTimers();
  assert.equal(t.changes(), 1);
});

test("an account that already changed before the screen opened is reported at the start", () => {
  assert.equal(tab(user("uid-b")).changes(), 1);
});

test("coming back to the tab looks again", () => {
  const values = [user("uid-a")];
  const target = new EventTarget();
  let changes = 0;
  watchAccount({ uid: "uid-a", apiKey: "api-key", storage: { getItem: () => values.at(-1) }, target, onChanged: () => (changes += 1) });
  values.push(user("uid-b"));
  target.dispatchEvent(new Event("focus"));
  assert.equal(changes, 1);
});

test("other keys, a browser that never stored the user, and a stopped watch report nothing", () => {
  const other = tab(user("uid-a"));
  other.emit("theme");
  assert.equal(other.changes(), 0);

  const never = tab(null);
  never.emit(KEY);
  never.runTimers();
  assert.equal(never.changes(), 0);

  const stopped = tab(user("uid-a"));
  stopped.write(null);
  stopped.stop();
  stopped.runTimers();
  stopped.write(user("uid-b"));
  assert.equal(stopped.changes(), 0);
});
