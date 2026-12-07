/**
 * Sync tests: the REAL client code (src/db/{index,sync,syncTracking,crypto,planMerge}.ts
 * and repos.ts) running as several devices, each with its own fake-indexeddb, storage and
 * clock, against a real sync server in a child process.
 *
 * Run: pnpm test:sync   (or: node --test-reporter=spec scripts/test-sync.mjs)
 *
 * Every case runs twice: against the v0.4.0 server (production runs it until the next
 * deploy, so every client fix must work with it) and against the current server.
 * Needs Node 23.6+ (the TypeScript sources are imported directly).
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { device } from "./lib/sync-devices.mjs";
import { startServer, serverRows, post } from "./lib/sync-server.mjs";

/* ------------------------------- network hooks ------------------------------- */

const realFetch = globalThis.fetch;
/** Test hooks: `before(url, init)` may return a Response; `after(url, init)` runs before the client sees the response. */
const net = { before: null, after: null, log: [] };
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const early = net.before ? await net.before(u, init) : undefined;
  if (early) return early;
  const res = await realFetch(url, init);
  const text = await res.text();
  net.log.push({ url: u, req: init?.body ?? null, status: res.status, body: text });
  if (net.after) await net.after(u, init, text);
  return new Response(text, { status: res.status, headers: res.headers });
};
const resetNet = () => {
  net.before = null;
  net.after = null;
  net.log.length = 0;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
after(async () => {
  for (const s of servers) await s.stop();
});

async function server(flavor, opts) {
  const s = await startServer(flavor, opts);
  servers.push(s);
  return s;
}

/** Sign a new device in (signup for the first, login after). */
async function signedIn(srv, email, opts = {}) {
  const d = await device(opts.name, opts);
  const r = (await d.sync.signup("selfhost", srv.url, email, "password123")).ok
    ? { ok: true }
    : await d.sync.login("selfhost", srv.url, email, "password123");
  assert.ok(r.ok, `sign-in failed: ${JSON.stringify(r)}`);
  await d.sync.syncNow();
  return d;
}

/** Sync the devices in turn, twice, so every change has reached everyone. */
async function syncAll(...devices) {
  for (let i = 0; i < 2; i++) for (const d of devices) await d.sync.syncNow();
}

const journal = (id, body, extra = {}) => ({ id, title: "t", body, tags: [], linkedOsis: [], source: "manual", createdAt: 1, updatedAt: 1, ...extra });
const note = (id, body) => ({ id, osis: id, bbcccvvv: 1, body, createdAt: 1, updatedAt: 1 });
const rowOf = async (srv, tbl, id) => (await serverRows(srv)).find((r) => r.tbl === tbl && r.id === id);

// The UI store's persistence has no localStorage in Node (each device keeps its store in
// memory); its warning about that is noise here.
const realWarn = console.warn;
console.warn = (...a) => (String(a[0]).includes("zustand persist") ? undefined : realWarn(...a));

/** Load the UI store and key sync as this device, and start the key mirror. */
async function withKeys(d) {
  d.ui = (await d.load("store/ui.ts")).useUI;
  d.keys = await d.load("store/keySync.ts");
  d.keys.startKeySync();
  return d;
}
const ESV_KEY = "esvkey0123456789abcdef0123456789abcdef01";
const ESV_KEY_B = "bbbbkey0123456789abcdef0123456789abcdef";

for (const flavor of ["v0.4.0", "current"]) {
  describe(`against the ${flavor} server`, () => {
    test("B1: an edit made while a push is in flight is not dropped from the outbox", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b1@x.org");
      await A.db.journal.put(journal("j1", "v1"));
      net.after = async (url) => {
        if (!url.endsWith("/push")) return;
        net.after = null;
        await A.db.journal.update("j1", { body: "v2-typed-during-push" });
      };
      await A.sync.syncNow();
      assert.equal((await A.db.outbox.toArray()).filter((e) => e.key === "journal:j1").length, 1, "the newer edit stays queued");
      await A.sync.syncNow();
      assert.equal((await rowOf(srv, "journal", "j1")).data.body, "v2-typed-during-push");
      assert.equal(await A.db.outbox.count(), 0);
    });

    test("B13: a write and its outbox entry commit together", async () => {
      const A = await device("A");
      await A.db.notes.put(note("John.1.1", "x"));
      assert.equal((await A.db.outbox.get("notes:John.1.1"))?.op, "upsert", "queued with no timer in between");
      await assert.rejects(
        A.db.transaction("rw", A.db.notes, async () => {
          await A.db.notes.put(note("John.1.2", "y"));
          throw new Error("abort");
        }),
      );
      assert.equal(await A.db.outbox.get("notes:John.1.2"), undefined, "an aborted write leaves no entry");
    });

    test("B2: a device whose clock runs fast doesn't make later edits vanish", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b2@x.org");
      const B = await signedIn(srv, "b2@x.org", { skewMs: 10 * 60_000 }); // phone 10 minutes fast
      await B.db.notes.put(note("John.3.16", "B's note"));
      await syncAll(B, A);
      assert.equal((await A.db.notes.get("John.3.16")).body, "B's note");
      await A.db.notes.update("John.3.16", { body: "A's later correction" });
      await syncAll(A, B);
      assert.equal((await A.db.notes.get("John.3.16")).body, "A's later correction");
      assert.equal((await B.db.notes.get("John.3.16")).body, "A's later correction");
      assert.equal((await rowOf(srv, "notes", "John.3.16")).data.body, "A's later correction");
      assert.equal(await A.db.outbox.count(), 0);
    });

    for (const pushedFirst of [false, true]) {
      test(`B19: undoing a delete sticks when the item was last edited on a fast-clock device${pushedFirst ? " (tombstone already pushed)" : ""}`, async () => {
        resetNet();
        const srv = await server(flavor);
        const email = `b19${pushedFirst ? "p" : ""}@x.org`;
        const A = await signedIn(srv, email);
        const B = await signedIn(srv, email, { skewMs: 20_000 }); // phone 20 seconds fast
        const prayer = { id: "p1", title: "Mum", body: "", category: "family", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [], linkedJournalIds: [] };
        await B.db.journal.put(journal("j1", "written on the phone"));
        await B.db.prayers.put(prayer);
        await syncAll(B, A);
        const j = await A.db.journal.get("j1");
        const p = await A.db.prayers.get("p1");
        assert.ok(j && p);
        await A.repos.deleteJournalEntry("j1");
        await A.repos.deletePrayer("p1");
        if (pushedFirst) await A.sync.syncNow();
        await A.repos.restoreJournalEntry(j); // Undo
        await A.repos.restorePrayer(p);
        await syncAll(A, B);
        assert.equal((await rowOf(srv, "journal", "j1"))?.deleted ? "deleted" : "present", "present", "server keeps the undone journal entry");
        assert.equal((await rowOf(srv, "prayers", "p1"))?.deleted ? "deleted" : "present", "present", "server keeps the undone prayer");
        assert.equal((await A.db.journal.get("j1"))?.body, "written on the phone", "still here after syncing");
        assert.equal((await A.db.prayers.get("p1"))?.title, "Mum");
        assert.equal((await B.db.journal.get("j1"))?.body, "written on the phone", "and on the other device");
        const C = await signedIn(srv, email, { name: "C" });
        assert.ok(await C.db.journal.get("j1"), "a fresh device gets it");
        assert.ok(await C.db.prayers.get("p1"));
      });
    }

    test("B2: a push the server ignores is not cleared until the server's copy is here", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b2b@x.org");
      // Someone else wrote a far-future copy that A has never pulled.
      const { data } = await post(srv, "/auth/login", { email: "b2b@x.org", password: "password123" });
      await post(srv, "/push", { changes: [{ table: "notes", id: "Ps.1.1", updatedAt: Date.now() + 3_600_000, deleted: false, data: note("Ps.1.1", "future") }] }, data.token);
      const s = await A.sync.getState();
      const top = Math.max(...(await serverRows(srv)).map((r) => r.seq));
      await A.db.syncState.put({ key: "main", value: { ...s, cursor: top } }); // A never saw it
      await A.db.notes.put(note("Ps.1.1", "A's edit"));
      await A.sync.syncNow();
      await A.sync.syncNow();
      const onServer = (await rowOf(srv, "notes", "Ps.1.1")).data.body;
      assert.equal((await A.db.notes.get("Ps.1.1")).body, onServer, "A converged on the server's copy");
      assert.equal(await A.db.outbox.count(), 0, "nothing left pending");
    });

    test("B3: an older remote delete doesn't remove a newer local edit", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b3@x.org");
      const B = await signedIn(srv, "b3@x.org");
      await A.db.highlights.put({ id: "Rom.8.28", osis: "Rom.8.28", bbcccvvv: 45008028, color: "amber", createdAt: 1 });
      await syncAll(A, B);
      await B.db.highlights.delete("Rom.8.28");
      await B.sync.syncNow();
      await sleep(5);
      // A re-highlights (later) while its pull of B's delete is in flight.
      net.after = async (url) => {
        if (!url.endsWith("/pull")) return;
        net.after = null;
        await A.db.highlights.put({ id: "Rom.8.28", osis: "Rom.8.28", bbcccvvv: 45008028, color: "rose", createdAt: 2 });
      };
      await A.sync.syncNow();
      await syncAll(A, B);
      assert.equal((await A.db.highlights.get("Rom.8.28"))?.color, "rose");
      assert.equal((await B.db.highlights.get("Rom.8.28"))?.color, "rose");
      const row = await rowOf(srv, "highlights", "Rom.8.28");
      assert.equal(row.deleted, 0);
    });

    test("B3: a queued upsert for a row a pull deleted does not push a new delete", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b3b@x.org");
      await A.db.notes.put(note("Gen.1.1", "x"));
      await A.sync.syncNow();
      const row = await rowOf(srv, "notes", "Gen.1.1");
      // A stale entry left behind (as the old hooks could) for a row that is gone.
      await A.db.transaction("rw", A.db.notes, A.db.outbox, async (tx) => {
        A.tracking.untracked(tx);
        await A.db.notes.delete("Gen.1.1");
        await A.db.outbox.put({ key: "notes:Gen.1.1", table: "notes", id: "Gen.1.1", op: "upsert", at: Date.now() });
      });
      await A.sync.syncNow();
      assert.equal((await rowOf(srv, "notes", "Gen.1.1")).seq, row.seq, "the server row is untouched");
      assert.equal(await A.db.outbox.count(), 0);
    });

    test("B4: plan days finished offline on two devices both survive, and un-ticking wins over an older tick", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b4@x.org");
      const B = await signedIn(srv, "b4@x.org");
      for (const d of [0, 1, 2, 3, 4]) await A.repos.setDayDone("mcheyne", d, true);
      await syncAll(A, B);
      await A.repos.setDayDone("mcheyne", 5, true); // phone, in the car, offline
      await A.repos.setChapterDone("mcheyne", 7, 0, true, 4);
      await sleep(3);
      await B.repos.setDayDone("mcheyne", 6, true); // desktop, offline
      await B.repos.setChapterDone("mcheyne", 7, 1, true, 4);
      await syncAll(A, B);
      const a = await A.db.plans.get("mcheyne");
      const b = await B.db.plans.get("mcheyne");
      assert.deepEqual(a.completedDays, [0, 1, 2, 3, 4, 5, 6]);
      assert.deepEqual(b.completedDays, [0, 1, 2, 3, 4, 5, 6]);
      // Day 7 was touched on both: the later change (B's) wins that day.
      assert.deepEqual(a.chapterProgress[7], [1]);
      // The guided reader un-ticks day 5 on the desktop; the phone's older tick loses.
      await sleep(3);
      await B.repos.setDayDone("mcheyne", 5, false);
      await syncAll(B, A);
      assert.deepEqual((await A.db.plans.get("mcheyne")).completedDays, [0, 1, 2, 3, 4, 6]);
      assert.deepEqual((await B.db.plans.get("mcheyne")).completedDays, [0, 1, 2, 3, 4, 6]);
      assert.deepEqual((await rowOf(srv, "plans", "mcheyne")).data.completedDays, [0, 1, 2, 3, 4, 6]);
    });

    test("B4: rows from before per-day stamps merge as a union", async () => {
      const merge = (await import("../src/db/planMerge.ts")).mergePlans;
      const m = merge(
        { planId: "p", startedAt: 5, completedDays: [0, 1, 5], chapterProgress: { 2: [0] } },
        { planId: "p", startedAt: 3, completedDays: [0, 1, 6], chapterProgress: { 2: [1] } },
      );
      assert.deepEqual(m.completedDays, [0, 1, 5, 6]);
      assert.deepEqual(m.chapterProgress[2], [0, 1]);
      assert.equal(m.startedAt, 3);
    });

    test("B5: device-local settings never leave the device, and pulled ones are ignored", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b5@x.org");
      const B = await signedIn(srv, "b5@x.org");
      await A.db.settings.put({ key: "misslerLibraryPath", value: "/home/contra/missler-library" });
      await A.db.settings.put({ key: "ui.translation", value: "KJV" });
      await syncAll(A, B);
      assert.equal(await rowOf(srv, "settings", "misslerLibraryPath"), undefined, "not uploaded");
      assert.equal((await B.db.settings.get("ui.translation"))?.value, "KJV", "account settings still sync");
      // An older app (v0.4.0) uploads its path anyway.
      const { data } = await post(srv, "/auth/login", { email: "b5@x.org", password: "password123" });
      await post(srv, "/push", { changes: [{ table: "settings", id: "misslerLibraryPath", updatedAt: Date.now(), deleted: false, data: { key: "misslerLibraryPath", value: "/home/x" } }] }, data.token);
      await B.sync.syncNow();
      assert.equal(await B.db.settings.get("misslerLibraryPath"), undefined, "a pulled device-local setting is ignored");
    });

    test("B6: a pull of more than one page catches up in one round, and the round signal waits for it", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b6@x.org");
      const B = await signedIn(srv, "b6@x.org");
      // (settings rows: the table with no secondary indexes, which fake-indexeddb is slow to maintain)
      await A.db.settings.bulkPut(Array.from({ length: 6000 }, (_, i) => ({ key: `ui.test.${i}`, value: i })));
      await A.sync.syncNow();
      const rounds = [];
      const off = B.sync.onSyncRound((r) => rounds.push(r));
      await B.sync.syncNow();
      assert.equal(await B.db.settings.where("key").startsWith("ui.test.").count(), 6000, "all 6000 rows in one round");
      assert.deepEqual(rounds, [{ caughtUp: true }]);
      // A failed round says nothing.
      net.before = async (url) => (url.endsWith("/pull") ? new Response("", { status: 502 }) : undefined);
      await B.sync.syncNow();
      assert.equal(rounds.length, 1, "no round signal after a failed pull");
      net.before = null;
      off();
    });

    test("B7: pushes are chunked and one row the server refuses doesn't block the rest", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b7@x.org");
      await A.db.journal.bulkPut(Array.from({ length: 40 }, (_, i) => journal(`j${i}`, "x".repeat(40_000))));
      await A.db.journal.put(journal("poison", "POISON"));
      // Stand-in for a row that fails the whole batch on the server.
      net.before = async (url, init) => (url.endsWith("/push") && String(init.body).includes("POISON") ? new Response(JSON.stringify({ error: "boom" }), { status: 500 }) : undefined);
      await A.sync.syncNow();
      net.before = null;
      const pushes = net.log.filter((l) => l.url.endsWith("/push") && l.status === 200 && l.req.length > 100);
      assert.ok(pushes.length >= 2, "split into several requests");
      assert.ok(pushes.every((p) => p.req.length <= 1_100_000), "each request is bounded");
      const stored = (await serverRows(srv)).filter((r) => r.tbl === "journal");
      assert.equal(stored.length, 40, "every other row uploaded");
      const status = await A.sync.getSyncStatus();
      assert.equal(status.pending, 1, "the refused row stays queued, not dropped");
    });

    test("S2: turning on encryption re-uploads existing personal content encrypted", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await device("A");
      await A.db.journal.put(journal("j1", "my private confession"));
      await A.db.prayers.put({ id: "p1", title: "Pray for X's diagnosis", body: "", category: "family", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [] });
      await A.sync.signup("selfhost", srv.url, "s2@x.org", "password123");
      await A.sync.syncNow();
      assert.equal((await rowOf(srv, "journal", "j1")).data.body, "my private confession");
      const r = await A.sync.enableE2E();
      assert.ok(r.ok);
      await A.sync.syncNow();
      for (const row of (await serverRows(srv)).filter((x) => ["journal", "prayers", "notes"].includes(x.tbl))) {
        assert.equal(typeof row.data.__enc, "string", `${row.tbl}/${row.id} is encrypted on the server`);
        assert.ok(!JSON.stringify(row.data).includes("confession"));
      }
      assert.equal(await A.db.outbox.count(), 0);
    });

    test("S2b: turning on encryption re-uploads pre-sync rows (updatedAt == null) instead of leaving plaintext", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await device("A");
      // Write pre-sync rows without updatedAt (untracked, simulating data from before sync existed).
      await A.db.transaction("rw", [A.db.journal, A.db.prayers, A.db.notes], async (tx) => {
        A.tracking.untracked(tx);
        await A.db.journal.put({ id: "j-pre", title: "old", body: "pre-sync secret journal", tags: [], linkedOsis: [], source: "manual", createdAt: 1 });
        await A.db.prayers.put({ id: "p-pre", title: "pre-sync secret prayer", body: "", category: "personal", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [] });
        await A.db.notes.put({ id: "John.3.16", osis: "John.3.16", bbcccvvv: 43003016, body: "pre-sync secret note", createdAt: 1 });
      });
      assert.equal((await A.db.journal.get("j-pre")).updatedAt, undefined);
      await A.sync.signup("selfhost", srv.url, "s2pre@x.org", "password123");
      await A.sync.syncNow();
      // Server initially holds plaintext with updated_at = 1.
      assert.equal((await rowOf(srv, "journal", "j-pre")).data.body, "pre-sync secret journal");
      assert.equal((await rowOf(srv, "journal", "j-pre")).updated_at, 1);

      const r = await A.sync.enableE2E();
      assert.ok(r.ok);
      assert.equal(await A.sync.syncNow(), "ok");
      for (const [tbl, id] of [["journal", "j-pre"], ["prayers", "p-pre"], ["notes", "John.3.16"]]) {
        const row = await rowOf(srv, tbl, id);
        assert.equal(typeof row.data.__enc, "string", `${tbl}/${id} must be encrypted on the server`);
        assert.ok(row.updated_at >= 2, `${tbl}/${id} stamp bumped past 1`);
        assert.ok(!JSON.stringify(row.data).includes("pre-sync secret"), `${tbl}/${id} has no plaintext leak`);
      }
      assert.equal(await A.db.outbox.count(), 0);
    });

    test("E2E offline/auth guard: enableE2E refuses to mint a split key when server is unreachable or token rejected", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "split@x.org");
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();

      // B signs in, then loses network before it can pull A's e2e.check.
      let B = await device("B");
      assert.ok((await B.sync.login("selfhost", srv.url, "split@x.org", "password123")).ok);
      B = await device("B", { restartOf: B }); // cold featureCache
      net.before = async () => new Response("", { status: 503 });
      assert.equal(await B.sync.syncNow(), "offline");
      assert.deepEqual(await B.sync.enableE2E(), { ok: false, reason: "offline" });
      assert.equal((await B.sync.getE2EStatus()).enabled, false, "no split key minted while offline");
      assert.equal(await B.db.settings.get("e2e.check"), undefined, "no check row minted while offline");

      // Corrupt token -> auth failure refuses to mint a key too.
      net.before = null;
      const st = await B.sync.getState();
      await B.db.syncState.put({ key: "main", value: { ...st, token: st.token.slice(0, -2) + "zz" } });
      assert.deepEqual(await B.sync.enableE2E(), { ok: false, reason: "auth" });
      assert.equal((await B.sync.getE2EStatus()).enabled, false, "no split key minted on auth error");
    });

    test("B9b: legacy devotion put + newer delete in the same pull batch does not resurrect the deleted row", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b9del@x.org");
      const { data } = await post(srv, "/auth/login", { email: "b9del@x.org", password: "password123" });
      const t1 = new Date(2026, 8, 25, 7).getTime();
      const t2 = t1 + 60_000;
      await post(srv, "/push", {
        changes: [
          { table: "devotions", id: "spurgeon-morning-evening:09-25:0", updatedAt: t1, deleted: false, data: { id: "spurgeon-morning-evening:09-25:0", completedAt: t1 } },
          { table: "devotions", id: "spurgeon-morning-evening:2026-09-25:0", updatedAt: t2, deleted: true, data: null },
        ],
      }, data.token);
      assert.equal(await A.sync.syncNow(), "ok");
      assert.equal(await A.db.devotions.get("spurgeon-morning-evening:2026-09-25:0"), undefined, "newer delete wins over legacy put in same pull batch");

      // Reverse order: newer delete first, older legacy put second in the same applyRemote batch.
      await A.sync.applyRemote([
        { table: "devotions", id: "spurgeon-morning-evening:2026-09-26:0", updatedAt: t2, deleted: true, data: null },
        { table: "devotions", id: "spurgeon-morning-evening:09-26:0", updatedAt: t1, deleted: false, data: { id: "spurgeon-morning-evening:09-26:0", completedAt: t1 } },
      ]);
      assert.equal(await A.db.devotions.get("spurgeon-morning-evening:2026-09-26:0"), undefined, "older legacy put after newer delete does not resurrect");
    });

    test("Account switch in-session resets keySync, disables offline reconcile, and re-arms syncedPrefs seeding", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await withKeys(await signedIn(srv, "sw-alice@x.org"));
      const prefs = await A.load("store/syncedPrefs.ts");
      prefs.startPrefSync();
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();
      await A.keys.setKeySyncEnabled(true);
      A.ui.getState().setBibleKey("esv", ESV_KEY);
      await A.keys.keySyncIdle();
      await A.sync.syncNow();
      assert.equal(A.ui.getState().keySync, true);
      assert.ok(A.ui.getState().keySyncAgreed.esv);

      // Sign out in the same session -> keySync disabled, keySyncAgreed cleared.
      await A.sync.signOut();
      assert.equal(A.ui.getState().keySync, false, "keySync disabled on sign-out");
      assert.deepEqual(A.ui.getState().keySyncAgreed, {}, "keySyncAgreed cleared on sign-out");

      // Remove ui.translation from Dexie settings while keeping it in the UI store, then sign into Bob.
      await A.db.transaction("rw", A.db.settings, async (tx) => {
        A.tracking.untracked(tx);
        await A.db.settings.delete("ui.translation");
      });
      const r = await A.sync.signup("selfhost", srv.url, "sw-bob@x.org", "password123");
      assert.ok(r.ok);
      if (r.needsAccountChoice) await A.sync.resolveAccountChoice("keep-local");
      assert.equal(await A.sync.syncNow(), "ok");
      // Wait a tick for the async seedMissing() triggered by onSyncRound.
      await sleep(30);
      assert.equal((await A.db.settings.get("ui.translation"))?.value, A.ui.getState().translation, "syncedPrefs re-armed and seeded for the new account");
      assert.equal(await A.db.apiKeys.count(), 0, "previous account's apiKeys rows cleared on account switch");

      // Offline setKeySyncEnabled(true) must NOT reconcile before reaching the server.
      const bobE2E = await A.sync.enableE2E();
      assert.ok(bobE2E.ok);
      await A.sync.syncNow();
      net.before = async (url) => (url.endsWith("/pull") || url.endsWith("/push") ? new Response("", { status: 503 }) : undefined);
      await A.keys.setKeySyncEnabled(true);
      net.before = null;
      assert.equal(await A.db.apiKeys.count(), 0, "offline setKeySyncEnabled(true) did not write apiKeys before syncing");
      prefs.stopPrefSync();
    });

    test("S1: pulled plaintext for an encrypted table is refused once the account encrypts", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "s1@x.org");
      assert.ok((await A.sync.enableE2E()).ok);
      await A.sync.syncNow();
      const { data } = await post(srv, "/auth/login", { email: "s1@x.org", password: "password123" });
      await post(srv, "/push", { changes: [{ table: "journal", id: "evil", updatedAt: Date.now(), deleted: false, data: journal("evil", "<img src=x onerror=alert(1)>") }] }, data.token);
      await A.sync.syncNow();
      assert.equal(await A.db.journal.get("evil"), undefined);
    });

    test("B10 + B11: a second device is told to enter the phrase, keeps locked rows across a restart, and unlocks them", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "e2e@x.org");
      await A.db.journal.put(journal("j1", "secret"));
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();

      let B = await signedIn(srv, "e2e@x.org");
      assert.equal(await B.db.journal.get("j1"), undefined, "unreadable here");
      assert.equal((await B.sync.getE2EStatus()).needsKey, true);
      assert.deepEqual(await B.sync.enableE2E(), { ok: false, reason: "account-has-key" }, "no second key");
      // Journal edits made here wait for the key instead of going up readable.
      await B.db.journal.put(journal("j2", "written on B"));
      await B.sync.syncNow();
      assert.equal(await rowOf(srv, "journal", "j2"), undefined);
      assert.equal((await B.sync.getSyncStatus()).waitingForKey, 1);

      B = await device("B", { restartOf: B }); // app restart
      assert.equal((await B.sync.getE2EStatus()).needsKey, true, "still flagged after a restart");
      const other = await A.crypto.keyToPhrase(A.crypto.generateDataKey());
      assert.equal(await B.sync.restoreE2E(other), "mismatch", "a phrase for another key is refused");
      assert.equal(await B.sync.restoreE2E("not a phrase"), "invalid");
      assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
      assert.equal((await B.db.journal.get("j1"))?.body, "secret", "held row unlocked");
      await B.sync.syncNow();
      assert.equal(typeof (await rowOf(srv, "journal", "j2")).data.__enc, "string", "the waiting edit uploaded, encrypted");
      await A.sync.syncNow();
      assert.equal((await A.db.journal.get("j2"))?.body, "written on B");
      assert.equal((await B.sync.getE2EStatus()).needsKey, false);
    });

    test("B12: signing in to a different account doesn't upload the previous account's data without asking", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "alice@x.org");
      await A.db.journal.put(journal("j1", "alice's entry"));
      await A.sync.syncNow();
      await A.sync.signOut();
      const r = await A.sync.signup("selfhost", srv.url, "bob@x.org", "password123");
      assert.deepEqual(r, { ok: true, needsAccountChoice: true });
      await A.sync.syncNow();
      const bobRows = async () => {
        const { data } = await post(srv, "/auth/login", { email: "bob@x.org", password: "password123" });
        return (await post(srv, "/pull", { since: 0 }, data.token)).data.changes;
      };
      assert.deepEqual(await bobRows(), [], "nothing uploaded before the user chooses");
      await A.sync.resolveAccountChoice("keep-local");
      await A.sync.syncNow();
      assert.equal((await bobRows()).filter((c) => c.table === "journal").length, 0);
      assert.equal((await A.db.journal.get("j1"))?.body, "alice's entry", "still on the device");
    });

    test("B12: the previous account's encryption doesn't follow the device into a new account", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "carol@x.org");
      assert.ok((await A.sync.enableE2E()).ok);
      await A.sync.syncNow();
      await A.sync.signOut();
      const r = await A.sync.signup("selfhost", srv.url, "dave@x.org", "password123");
      assert.ok(r.ok);
      await A.sync.resolveAccountChoice("upload");
      await A.sync.syncNow();
      const e2e = await A.sync.getE2EStatus();
      assert.equal(e2e.enabled, false, "carol's key is parked, not used for dave");
      assert.equal(e2e.accountEncrypted, false);
      // Back to carol: her key comes back.
      await A.sync.signOut();
      await A.sync.login("selfhost", srv.url, "carol@x.org", "password123");
      assert.equal((await A.sync.getE2EStatus()).enabled, true);
    });

    test("B14: a row from before sync existed doesn't beat a newer server copy", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b14@x.org");
      await A.db.notes.put(note("Ps.23.1", "current text"));
      await A.sync.syncNow();
      const B = await device("B");
      await B.db.transaction("rw", B.db.notes, async (tx) => {
        B.tracking.untracked(tx);
        await B.db.notes.put({ id: "Ps.23.1", osis: "Ps.23.1", bbcccvvv: 1, body: "old pre-sync text", createdAt: 1 }); // no updatedAt
      });
      await B.sync.login("selfhost", srv.url, "b14@x.org", "password123");
      await syncAll(B, A);
      assert.equal((await rowOf(srv, "notes", "Ps.23.1")).data.body, "current text");
      assert.equal((await B.db.notes.get("Ps.23.1")).body, "current text");
      assert.equal(await B.db.outbox.count(), 0);
    });

    test("B17: a refused token shows as signed out and stops the round", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b17@x.org");
      const s = await A.sync.getState();
      await A.db.syncState.put({ key: "main", value: { ...s, token: s.token.slice(0, -2) + "xx" } });
      await A.db.notes.put(note("Ps.1.1", "x"));
      await A.sync.syncNow();
      const status = await A.sync.getSyncStatus();
      assert.equal(status.signedOut, true);
      assert.equal(status.pending, 1, "the change waits for the new sign-in");
      const r = await A.sync.login("selfhost", srv.url, "b17@x.org", "password123");
      assert.ok(r.ok && !r.needsAccountChoice, "same account: no prompt");
      await A.sync.syncNow();
      assert.equal((await A.sync.getSyncStatus()).signedOut, false);
      assert.equal((await rowOf(srv, "notes", "Ps.1.1")).data.body, "x");
    });

    test("B9: devotion completions carry the year; older keys are converted on arrival", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "b9@x.org");
      const { data } = await post(srv, "/auth/login", { email: "b9@x.org", password: "password123" });
      const at = new Date(2026, 8, 25, 7).getTime();
      await post(srv, "/push", { changes: [{ table: "devotions", id: "spurgeon-morning-evening:09-25:0", updatedAt: at, deleted: false, data: { id: "spurgeon-morning-evening:09-25:0", completedAt: at } }] }, data.token);
      await A.sync.syncNow();
      assert.ok(await A.db.devotions.get("spurgeon-morning-evening:2026-09-25:0"));
      assert.equal(await A.db.devotions.get("spurgeon-morning-evening:09-25:0"), undefined);
    });


    test("K1: a key saved with sync on reaches the other device only encrypted, and its removal follows", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await withKeys(await signedIn(srv, "k1@x.org"));
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();
      await A.keys.setKeySyncEnabled(true);
      A.ui.getState().setBibleKey("esv", ESV_KEY);
      await A.keys.keySyncIdle();
      await A.db.journal.put(journal("j1", "still syncs"));
      await A.sync.syncNow();
      const all = JSON.stringify(await serverRows(srv));
      assert.ok(!all.includes(ESV_KEY), "the key is nowhere on the server in the clear");
      assert.ok(!net.log.some((l) => String(l.req ?? "").includes(ESV_KEY)), "and never crossed the wire in the clear");
      assert.equal(await A.db.outbox.count(), 0, "nothing wedged");
      assert.equal((await rowOf(srv, "journal", "j1"))?.data.__enc ? "enc" : "plain", "enc");

      const B = await withKeys(await signedIn(srv, "k1@x.org"));
      await B.keys.setKeySyncEnabled(true);
      if (flavor === "v0.4.0") {
        assert.equal(await rowOf(srv, "apiKeys", "esv"), undefined, "the v0.4.0 server never gets the key");
        assert.equal(await A.sync.keySyncGate(), "old-server");
        assert.equal(B.ui.getState().bibleKeys.esv, "", "so it stays on device A");
        assert.equal(A.ui.getState().bibleKeys.esv, ESV_KEY);
        return;
      }
      const row = await rowOf(srv, "apiKeys", "esv");
      assert.equal(typeof row.data.__enc, "string");
      assert.deepEqual(Object.keys(row.data), ["__enc"]);
      assert.equal(await A.sync.keySyncGate(), "ready");
      assert.equal(B.ui.getState().bibleKeys.esv, "", "locked until B has the phrase");
      assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
      await B.keys.reconcileKeys();
      assert.equal(B.ui.getState().bibleKeys.esv, ESV_KEY, "B has the key after unlocking");
      const st = B.ui.getState();
      assert.equal(B.keys.keySyncState("esv", st, await B.db.apiKeys.get("esv")).kind, "from-other");

      // Removed on A: removed on B.
      A.ui.getState().setBibleKey("esv", "");
      await A.keys.keySyncIdle();
      await syncAll(A, B);
      await B.keys.reconcileKeys();
      assert.equal((await rowOf(srv, "apiKeys", "esv")).deleted, 1, "a tombstone on the server");
      assert.equal(B.ui.getState().bibleKeys.esv, "", "removed on B too");
    });

    test("K2: a different key set on this device is not overwritten; turning sync off leaves keys", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await withKeys(await signedIn(srv, "k2@x.org"));
      const on = await A.sync.enableE2E();
      await A.sync.syncNow();
      await A.keys.setKeySyncEnabled(true);
      A.ui.getState().setBibleKey("esv", ESV_KEY);
      await A.keys.keySyncIdle();
      await A.sync.syncNow();
      const B = await withKeys(await signedIn(srv, "k2@x.org"));
      B.ui.getState().setBibleKey("esv", ESV_KEY_B); // B's own key, before sync
      assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
      await B.keys.setKeySyncEnabled(true);
      assert.equal(B.ui.getState().bibleKeys.esv, ESV_KEY_B, "B keeps its own key");
      if (flavor === "current") {
        const kind = B.keys.keySyncState("esv", B.ui.getState(), await B.db.apiKeys.get("esv"));
        assert.deepEqual(kind, { kind: "conflict", other: ESV_KEY });
        await B.keys.adoptSyncedKey("esv");
        assert.equal(B.ui.getState().bibleKeys.esv, ESV_KEY, "until B chooses the synced one");
      }
      await B.keys.setKeySyncEnabled(false);
      A.ui.getState().setBibleKey("esv", "");
      await A.keys.keySyncIdle();
      await syncAll(A, B);
      await B.keys.reconcileKeys();
      assert.equal(B.ui.getState().bibleKeys.esv === "", false, "with sync off, B's key stays");
    });

    test("K3: without encryption nothing about a key is queued, and the guards throw", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await withKeys(await signedIn(srv, "k3@x.org"));
      await A.keys.setKeySyncEnabled(true);
      A.ui.getState().setBibleKey("nlt", "nlt-key-123456");
      await A.keys.keySyncIdle();
      await A.sync.syncNow();
      assert.equal(await A.sync.keySyncGate(), "no-e2e");
      assert.equal((await A.db.outbox.toArray()).filter((e) => e.table === "apiKeys").length, 0, "nothing queued");
      assert.equal(await A.db.apiKeys.count(), 0);
      assert.equal(await rowOf(srv, "apiKeys", "nlt"), undefined);
      await assert.rejects(A.db.apiKeys.put({ id: "nlt", value: "nlt-key-123456" }), /without end-to-end encryption/);
      assert.equal(await A.db.outbox.count(), 0, "the refused write left no entry");
      assert.throws(
        () => A.sync.assertNoPlaintextSecrets([{ table: "apiKeys", id: "esv", updatedAt: 1, deleted: false, data: { id: "esv", value: "x" } }]),
        /unencrypted/,
      );
      assert.throws(() => A.sync.assertNoPlaintextSecrets([{ table: "apiKeys", id: "esv", updatedAt: 1, deleted: false, data: { __enc: "x", value: "x" } }]));
      A.sync.assertNoPlaintextSecrets([{ table: "apiKeys", id: "esv", updatedAt: 1, deleted: false, data: { __enc: "x" } }]);
      A.sync.assertNoPlaintextSecrets([{ table: "apiKeys", id: "esv", updatedAt: 1, deleted: true, data: null }]);
      // Forgetting the key here with a key row waiting: it waits, it is not sent.
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.db.apiKeys.put({ id: "esv", value: ESV_KEY });
      A.sync.disableE2E();
      await A.sync.syncNow();
      assert.ok(!JSON.stringify(await serverRows(srv)).includes(ESV_KEY));
      const waiting = (await A.db.outbox.toArray()).filter((e) => e.table === "apiKeys").length;
      // The v0.4.0 server can't store keys: the entry is dropped, and the whole table is
      // queued once the server can (see gateTables). Otherwise it waits for the key.
      assert.equal(waiting, flavor === "v0.4.0" ? 0 : 1);
      if (flavor !== "v0.4.0") assert.equal((await A.sync.getSyncStatus()).waitingForKey, 1);
    });

    test("K4: a pulled readable key row is refused, and backups never hold keys", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "k4@x.org");
      assert.ok((await A.sync.enableE2E()).ok);
      await A.sync.syncNow();
      const { data } = await post(srv, "/auth/login", { email: "k4@x.org", password: "password123" });
      await post(srv, "/push", { changes: [{ table: "apiKeys", id: "esv", updatedAt: Date.now(), deleted: false, data: { id: "esv", value: "planted" } }] }, data.token);
      await A.sync.syncNow();
      assert.equal(await A.db.apiKeys.get("esv"), undefined);
      await A.db.apiKeys.put({ id: "nlt", value: "nlt-secret-999" });
      const backup = await A.load("lib/backup.ts");
      const file = backup.serializeBackup(await backup.createBackup("test"));
      assert.ok(!file.includes("nlt-secret-999"), "not in the backup");
    });

    test("First sign-in to an encrypted account pulls e2e.check before pushing local personal content", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "first-e2e@x.org");
      await A.db.journal.put(journal("j-a", "alice secret"));
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();

      // Brand-new device B creates local journal, prayer, and note BEFORE signing in.
      const B = await device("B");
      await B.db.journal.put(journal("j-b", "local-secret-journal"));
      await B.db.notes.put(note("John.3.16", "local-secret-note"));
      await B.db.prayers.put({ id: "p-b", title: "local-secret-prayer", body: "", category: "personal", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [] });

      net.log.length = 0;
      assert.ok((await B.sync.login("selfhost", srv.url, "first-e2e@x.org", "password123")).ok);
      assert.equal(await B.sync.syncNow(), "ok");

      const wire = JSON.stringify(net.log.map((l) => l.req ?? ""));
      assert.ok(!wire.includes("local-secret-journal"), "journal never crossed wire in plaintext");
      assert.ok(!wire.includes("local-secret-note"), "note never crossed wire in plaintext");
      assert.ok(!wire.includes("local-secret-prayer"), "prayer never crossed wire in plaintext");
      assert.equal(await rowOf(srv, "journal", "j-b"), undefined);
      assert.equal(await rowOf(srv, "notes", "John.3.16"), undefined);
      assert.equal(await rowOf(srv, "prayers", "p-b"), undefined);
      assert.equal((await B.sync.getSyncStatus()).waitingForKey, 3);
      assert.equal((await B.sync.getE2EStatus()).needsKey, true);

      // Once B restores the recovery phrase, all three upload encrypted and reach A.
      assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
      await B.sync.syncNow();
      await A.sync.syncNow();
      assert.equal(typeof (await rowOf(srv, "journal", "j-b")).data.__enc, "string");
      assert.equal(typeof (await rowOf(srv, "notes", "John.3.16")).data.__enc, "string");
      assert.equal(typeof (await rowOf(srv, "prayers", "p-b")).data.__enc, "string");
      assert.equal((await A.db.journal.get("j-b"))?.body, "local-secret-journal");
      assert.equal((await A.db.notes.get("John.3.16"))?.body, "local-secret-note");
      assert.equal((await A.db.prayers.get("p-b"))?.title, "local-secret-prayer");
    });

    test("keyMismatch blocks upserts for ALL encrypted tables so a wrong-key device cannot overwrite server ciphertext", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "mismatch-gate@x.org");
      await A.db.journal.put(journal("j1", "alice-j1"));
      await A.db.notes.put(note("Rom.8.28", "alice-note"));
      await A.db.prayers.put({ id: "p1", title: "alice-prayer", body: "", category: "personal", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [] });
      const on = await A.sync.enableE2E();
      assert.ok(on.ok);
      await A.sync.syncNow();
      const origJ = (await rowOf(srv, "journal", "j1")).data.__enc;
      const origN = (await rowOf(srv, "notes", "Rom.8.28")).data.__enc;
      const origP = (await rowOf(srv, "prayers", "p1")).data.__enc;

      // B holds a DIFFERENT data key locally before signing in, triggering keyMismatch.
      const B = await device("B");
      B.crypto.saveDataKey(B.crypto.generateDataKey());
      assert.ok((await B.sync.login("selfhost", srv.url, "mismatch-gate@x.org", "password123")).ok);
      assert.equal(await B.sync.syncNow(), "ok");
      assert.equal((await B.sync.getE2EStatus()).keyMismatch, true);

      // B writes edits to journal, notes, prayers with the wrong key — none may upload.
      await B.db.journal.put(journal("j1", "wrong-key-overwrite"));
      await B.db.notes.put(note("Rom.8.28", "wrong-key-note"));
      await B.db.prayers.put({ id: "p1", title: "wrong-key-prayer", body: "", category: "personal", status: "active", prayedCount: 0, lastPrayedAt: null, createdAt: 1, answeredAt: null, answerNote: null, linkedOsis: [] });
      assert.equal(await B.sync.syncNow(), "ok");

      assert.equal((await rowOf(srv, "journal", "j1")).data.__enc, origJ, "server journal ciphertext untouched");
      assert.equal((await rowOf(srv, "notes", "Rom.8.28")).data.__enc, origN, "server note ciphertext untouched");
      assert.equal((await rowOf(srv, "prayers", "p1")).data.__enc, origP, "server prayer ciphertext untouched");
      assert.equal((await B.sync.getSyncStatus()).waitingForKey, 3);
    });

    test("In-flight sync round aborted on signOut/account switch never writes into next account's session", async () => {
      resetNet();
      const srv = await server(flavor);
      const AliceOther = await signedIn(srv, "gen-alice@x.org");
      await AliceOther.db.notes.put(note("Ps.1.1", "alice-only-note"));
      await AliceOther.sync.syncNow();

      const A = await signedIn(srv, "gen-alice@x.org");
      // Make sure A's next pull will fetch Alice's note, then sign out + switch to Bob mid-pull!
      await A.db.transaction("rw", [A.db.notes, A.db.syncState], async (tx) => {
        A.tracking.untracked(tx);
        await A.db.notes.delete("Ps.1.1");
        const st = await A.sync.getState();
        await A.db.syncState.put({ key: "main", value: { ...st, cursor: 0 } });
      });

      let switched;
      net.after = async (url) => {
        if (!url.endsWith("/pull")) return;
        net.after = null;
        switched = (async () => {
          await A.sync.signOut();
          const r = await A.sync.signup("selfhost", srv.url, "gen-bob@x.org", "password123");
          assert.ok(r.ok);
        })();
        await switched;
      };
      await A.sync.syncNow();
      await switched;
      assert.equal(await A.db.notes.get("Ps.1.1"), undefined, "Alice's in-flight pull row was not written into Bob's Dexie");
      assert.equal((await A.sync.getState()).email, "gen-bob@x.org");
      assert.equal((await A.sync.getState()).cursor, 0, "Alice's cursor was not written into Bob's syncState");
    });

    test("Devotion delete on pull page 1 is not resurrected by a legacy devotion put on pull page 2", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "page-del@x.org");
      const t1 = new Date(2026, 8, 25, 7).getTime();
      const t2 = t1 + 60_000;
      let page = 0;
      net.before = async (url) => {
        if (!url.endsWith("/pull")) return undefined;
        page++;
        if (page === 1) {
          return new Response(JSON.stringify({
            cursor: 1,
            more: true,
            changes: [{ table: "devotions", id: "spurgeon-morning-evening:2026-09-25:0", updatedAt: t2, deleted: true, data: null }],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (page === 2) {
          return new Response(JSON.stringify({
            cursor: 2,
            more: false,
            changes: [{ table: "devotions", id: "spurgeon-morning-evening:09-25:0", updatedAt: t1, deleted: false, data: { id: "spurgeon-morning-evening:09-25:0", completedAt: t1 } }],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return undefined;
      };
      assert.equal(await A.sync.syncNow(), "ok");
      net.before = null;
      assert.equal(page, 2);
      assert.equal(await A.db.devotions.get("spurgeon-morning-evening:2026-09-25:0"), undefined, "cross-page legacy devotion put did not resurrect page 1 delete");
    });

    test("Offline delete tombstones survive same-account signOut and propagate on re-login, but clear on account switch", async () => {
      resetNet();
      const srv = await server(flavor);
      const A = await signedIn(srv, "del-signout@x.org");
      await A.db.journal.put(journal("j-del", "to be deleted"));
      await A.sync.syncNow();
      assert.equal((await rowOf(srv, "journal", "j-del")).deleted, 0);

      // Delete locally, then sign out BEFORE syncing.
      await A.db.journal.delete("j-del");
      await A.sync.signOut();
      assert.equal((await A.db.outbox.get("journal:j-del"))?.op, "delete", "delete tombstone preserved across same-account sign-out");

      // Sign back into the SAME account: delete tombstone wins over server copy and deletes on server.
      assert.ok((await A.sync.login("selfhost", srv.url, "del-signout@x.org", "password123")).ok);
      assert.equal(await A.sync.syncNow(), "ok");
      assert.equal(await A.db.journal.get("j-del"), undefined, "deleted entry did not resurrect locally");
      assert.equal((await rowOf(srv, "journal", "j-del")).deleted, 1, "delete tombstone reached server");

      // Now delete another entry, sign out, and switch to a DIFFERENT account -> outbox cleared.
      await A.db.journal.put(journal("j-other", "alice other"));
      await A.sync.syncNow();
      await A.db.journal.delete("j-other");
      await A.sync.signOut();
      assert.equal((await A.db.outbox.get("journal:j-other"))?.op, "delete");
      const sw = await A.sync.signup("selfhost", srv.url, "del-signout-bob@x.org", "password123");
      assert.ok(sw.ok);
      assert.equal(await A.db.outbox.get("journal:j-other"), undefined, "previous account delete tombstone cleared on account switch");
    });

    if (flavor === "current") {
      test("Concurrent enableE2E race: only one device wins; the loser clears its key and adopts the winner's e2e.check", async () => {
        resetNet();
        const srv = await server(flavor);
        const A = await signedIn(srv, "race-e2e@x.org");
        const B = await signedIn(srv, "race-e2e@x.org");
        await A.db.journal.put(journal("j1", "shared entry"));
        await syncAll(A, B);

        // Let B run its initial pre-check syncNow (sees no e2e.check), then right before B
        // pushes its candidate e2e.check, let A complete enableE2E() first.
        let raced = false;
        let aResult = null;
        net.before = async (url, init) => {
          if (!raced && url.endsWith("/push") && String(init?.body ?? "").includes("e2e.check")) {
            raced = true;
            const prevHook = net.before;
            net.before = null;
            aResult = await A.sync.enableE2E();
            await A.sync.syncNow();
            net.before = prevHook;
          }
          return undefined;
        };

        const bResult = await B.sync.enableE2E();
        net.before = null;
        assert.ok(aResult?.ok, "Device A won the race");
        assert.deepEqual(bResult, { ok: false, reason: "account-has-key" }, "Device B saw the race loss");
        assert.equal((await B.sync.getE2EStatus()).enabled, false, "Device B cleared its losing key");
        assert.equal((await B.sync.getE2EStatus()).accountEncrypted, true, "Device B adopted A's winning e2e.check");
        // Device B can immediately unlock using Device A's phrase and read A's ciphertext.
        assert.equal(await B.sync.restoreE2E(aResult.phrase), "ok");
        assert.equal((await B.db.journal.get("j1"))?.body, "shared entry");
      });

      test("Adopted (from: 'other') Bible keys are cleared on sign-out / account switch while locally-entered keys stay", async () => {
        resetNet();
        const srv = await server(flavor);
        const A = await withKeys(await signedIn(srv, "key-leak-alice@x.org"));
        const on = await A.sync.enableE2E();
        assert.ok(on.ok);
        await A.sync.syncNow();
        await A.keys.setKeySyncEnabled(true);
        A.ui.getState().setBibleKey("esv", ESV_KEY);
        await A.keys.keySyncIdle();
        await A.sync.syncNow();

        // Device B adopts Alice's ESV key (from: "other") and also enters its own local NLT key (from: "here").
        const B = await withKeys(await signedIn(srv, "key-leak-alice@x.org"));
        assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
        await B.keys.setKeySyncEnabled(true);
        await B.keys.reconcileKeys();
        assert.equal(B.ui.getState().bibleKeys.esv, ESV_KEY);
        assert.equal(B.ui.getState().keySyncAgreed.esv?.from, "other");
        B.ui.getState().setBibleKey("nlt", "local-nlt-key-12345");
        await B.keys.keySyncIdle();
        assert.equal(B.ui.getState().keySyncAgreed.nlt?.from, "here");

        // Sign out and switch to Bob: Alice's adopted ESV key MUST be cleared; B's local NLT key stays.
        await B.sync.signOut();
        assert.equal(B.ui.getState().bibleKeys.esv, "", "remotely adopted key cleared on sign-out");
        assert.equal(B.ui.getState().bibleKeys.nlt, "local-nlt-key-12345", "locally entered key preserved");
        assert.deepEqual(B.ui.getState().keySyncAgreed, {});
        assert.equal(B.ui.getState().keySync, false);
      });

      test("B18: this device's own writes are not sent back to it", async () => {
        resetNet();
        const srv = await server(flavor);
        const A = await signedIn(srv, "b18@x.org");
        await A.db.progress.bulkPut(Array.from({ length: 200 }, (_, i) => ({ chapterOsis: `X.${i}`, ho: "GEN", chapter: i, lastVerse: 1, at: 1 })));
        net.log.length = 0;
        await A.sync.syncNow();
        const pulls = net.log.filter((l) => l.url.endsWith("/pull"));
        assert.ok(pulls.every((p) => JSON.parse(p.body).changes.length === 0), "no echo");
        assert.equal(await A.db.outbox.count(), 0);
      });

      test("S3: a server that offers account deletion lets the app delete the account", async () => {
        resetNet();
        const srv = await server(flavor);
        const A = await signedIn(srv, "gone@x.org");
        await A.db.notes.put(note("Ps.1.1", "x"));
        await A.sync.syncNow();
        assert.deepEqual(await A.sync.accountFeatures(), { logoutAll: true, changePassword: true, deleteAccount: true });
        assert.equal((await A.sync.deleteAccount("wrong-password")).ok, false);
        assert.ok((await A.sync.deleteAccount("password123")).ok);
        assert.equal((await serverRows(srv)).length, 0, "server data gone");
        assert.equal((await A.sync.getSyncStatus()).mode, "off");
        assert.equal((await A.db.notes.get("Ps.1.1"))?.body, "x", "the device keeps its own copy");
      });

      test("Offline gateTables does not wipe pending apiKeys or readingLog delete tombstones", async () => {
        resetNet();
        const srv = await server(flavor);
        let A = await withKeys(await signedIn(srv, "offline-gate@x.org"));
        const on = await A.sync.enableE2E();
        assert.ok(on.ok);
        await A.sync.syncNow();
        await A.keys.setKeySyncEnabled(true);
        A.ui.getState().setBibleKey("esv", ESV_KEY);
        await A.keys.keySyncIdle();
        await A.db.readingLog.put({ id: "2026-10-01:John.3", dayKey: "2026-10-01", osis: "John.3", ho: "JHN", chapter: 3, source: "reader", at: 1000 });
        await A.sync.syncNow();

        const B = await withKeys(await signedIn(srv, "offline-gate@x.org"));
        assert.equal(await B.sync.restoreE2E(on.phrase), "ok");
        await B.keys.setKeySyncEnabled(true);
        assert.equal(B.ui.getState().bibleKeys.esv, ESV_KEY);
        assert.ok(await B.db.readingLog.get("2026-10-01:John.3"));

        // Restart A (cold featureCache), go completely offline (including /health), and delete both rows.
        A = await withKeys(await device("A", { restartOf: A }));
        A.ui.setState({ keySync: true, bibleKeys: { esv: ESV_KEY, nlt: "", apiBible: "" }, keySyncAgreed: { esv: { value: ESV_KEY, from: "here" } } });
        const gatedBefore = { ...(await A.sync.getState()).gatedSent };
        net.before = async () => new Response("", { status: 503 });
        A.ui.getState().setBibleKey("esv", "");
        await A.keys.keySyncIdle();
        await A.db.readingLog.delete("2026-10-01:John.3");

        assert.equal(await A.sync.syncNow(), "offline");
        assert.equal((await A.db.outbox.get("apiKeys:esv"))?.op, "delete", "apiKeys delete tombstone survived offline round");
        assert.equal((await A.db.outbox.get("readingLog:2026-10-01:John.3"))?.op, "delete", "readingLog delete tombstone survived offline round");
        assert.deepEqual((await A.sync.getState()).gatedSent, gatedBefore, "gatedSent not churned while offline");

        // Back online: both tombstones push and remove the rows on B.
        net.before = null;
        await syncAll(A, B);
        await B.keys.reconcileKeys();
        assert.equal((await rowOf(srv, "apiKeys", "esv"))?.deleted, 1, "apiKeys tombstone reached server");
        assert.equal((await rowOf(srv, "readingLog", "2026-10-01:John.3"))?.deleted, 1, "readingLog tombstone reached server");
        assert.equal(B.ui.getState().bibleKeys.esv, "", "key removed on B");
        assert.equal(await B.db.readingLog.get("2026-10-01:John.3"), undefined, "readingLog entry removed on B");
      });
    } else {
      test("the v0.4.0 server offers no account actions, so the app shows none", async () => {
        const srv = await server(flavor);
        const A = await signedIn(srv, "old@x.org");
        assert.deepEqual(await A.sync.accountFeatures(), { logoutAll: false, changePassword: false, deleteAccount: false });
      });
    }
  });
}

test("S9: plain http:// self-hosted addresses are flagged unless they stay on this machine or network", async () => {
  const { sync } = await device("url");
  assert.equal(sync.isInsecureSyncUrl("http://sync.example.org"), true);
  assert.equal(sync.isInsecureSyncUrl("https://sync.example.org"), false);
  assert.equal(sync.isInsecureSyncUrl("http://localhost:4000"), false);
  assert.equal(sync.isInsecureSyncUrl("http://nas.local:4000"), false);
});

test("setChapterDone and setDayDone record read.at on completedAt instead of stamping today", async () => {
  const A = await device("plan-at");
  const yesterday = Date.now() - 24 * 60 * 60_000;
  await A.repos.setChapterDone("plan-a", 0, 0, true, 1, { source: "audio", at: yesterday });
  assert.equal((await A.db.plans.get("plan-a"))?.completedAt?.[0], yesterday);
  await A.repos.setDayDone("plan-b", 0, true, { source: "audio", at: yesterday });
  assert.equal((await A.db.plans.get("plan-b"))?.completedAt?.[0], yesterday);
});

test("Missler validateLibraryRelPath rejects path traversal, absolute paths, and backslashes", async () => {
  const d = await device("missler");
  const { validateLibraryRelPath } = await d.load("data/missler.ts");
  assert.deepEqual(validateLibraryRelPath("missler-library.json"), ["missler-library.json"]);
  assert.deepEqual(validateLibraryRelPath("commentary/JHN.json"), ["commentary", "JHN.json"]);
  assert.deepEqual(validateLibraryRelPath("audio/John/01 Session.mp3"), ["audio", "John", "01 Session.mp3"]);
  for (const bad of [
    "",
    "/etc/passwd",
    "\\windows\\system32",
    "audio\\..\\evil.mp3",
    "../secret.json",
    "audio/../../evil.mp3",
    "./evil.mp3",
    "audio/./evil.mp3",
    "audio//evil.mp3",
    "audio/",
    "C:/evil.mp3",
    "audio/a\0b.mp3",
    null,
  ]) {
    assert.throws(() => validateLibraryRelPath(bad), /Invalid library path/, `must reject ${JSON.stringify(bad)}`);
  }
});

test("licensed html decodeEntities guards out-of-range numeric code points", async () => {
  const { decodeEntities } = await import("../src/data/licensed/html.ts");
  assert.equal(decodeEntities("&#99999999; &#x110000; &#0; &#65; &#x2014; &amp;"), "&#99999999; &#x110000; &#0; A — &");
});
