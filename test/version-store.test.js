// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  contentHash,
  DEFAULT_VERSION_LIMITS,
  isValidVersionKey,
  parseVersionId,
  planVersionPrune,
  resolveVersionLimits,
  VersionStore,
  versionsRoot,
} from "../src/version-store.js";

const KEY = "0123456789abcdef";
const OTHER = "fedcba9876543210";

async function withStore(limits, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "lavish-versions-"));
  try {
    await run(new VersionStore(versionsRoot(dir), limits), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const page = (text) => Buffer.from(`<!doctype html><html><body><p>${text}</p></body></html>\n`);

test("record keeps each distinct save once and numbers versions upward", async () => {
  await withStore({}, async (store) => {
    const first = await store.record(KEY, page("one"), { source: "open" });
    assert.equal(first.recorded, true);
    assert.equal(first.version.id, 1);
    assert.equal(first.version.summary.kind, "first");

    const same = await store.record(KEY, page("one"));
    assert.equal(same.recorded, false);
    assert.equal(same.reason, "unchanged");

    const second = await store.record(KEY, page("two"));
    assert.equal(second.version.id, 2);
    assert.equal(second.version.summary.kind, "text");
    assert.equal(second.version.summary.excerpt, "two");

    const list = await store.list(KEY);
    assert.deepEqual(
      list.map((version) => [version.id, version.source]),
      [
        [1, "open"],
        [2, "save"],
      ],
    );
    const read = await store.read(KEY, 1);
    assert.equal(read.bytes.toString(), page("one").toString());
    assert.equal(await store.read(KEY, 9), null);
  });
});

test("going back to earlier content adds a version but stores no new object", async () => {
  await withStore({}, async (store) => {
    await store.record(KEY, page("a"));
    await store.record(KEY, page("b"));
    const back = await store.record(KEY, page("a"));
    assert.equal(back.recorded, true);
    assert.equal(back.version.id, 3);
    const objects = (await readdir(store.dirFor(KEY))).filter((name) => name.endsWith(".html.gz"));
    assert.equal(objects.length, 2);
  });
});

test("the version cap drops the oldest entries and their unreferenced objects", async () => {
  await withStore({ maxVersions: 3 }, async (store) => {
    for (const text of ["a", "b", "c", "d", "e"]) await store.record(KEY, page(text));
    const list = await store.list(KEY);
    assert.deepEqual(
      list.map((version) => version.id),
      [3, 4, 5],
    );
    const objects = (await readdir(store.dirFor(KEY))).filter((name) => name.endsWith(".html.gz"));
    assert.deepEqual(objects.sort(), list.map((version) => `${version.hash}.html.gz`).sort());
  });
});

test("the byte cap prunes oldest first and always keeps the newest version", async () => {
  await withStore({ maxPageBytes: 1 }, async (store) => {
    await store.record(KEY, page("a"));
    await store.record(KEY, page("b"));
    const list = await store.list(KEY);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 2);
  });
});

test("planVersionPrune counts shared objects once", () => {
  const versions = [
    { id: 1, hash: "a" },
    { id: 2, hash: "b" },
    { id: 3, hash: "a" },
  ];
  const stored = new Map([
    ["a", 10],
    ["b", 10],
  ]);
  assert.deepEqual(
    planVersionPrune(versions, stored, { maxVersions: 10, maxPageBytes: 20 }).kept.map((v) => v.id),
    [1, 2, 3],
  );
  const tight = planVersionPrune(versions, stored, { maxVersions: 10, maxPageBytes: 10 });
  assert.deepEqual(
    tight.kept.map((v) => v.id),
    [3],
  );
  assert.deepEqual(tight.dropHashes, ["b"]);
});

test("a page over the size cap is not versioned", async () => {
  await withStore({ maxVersionBytes: 64 }, async (store) => {
    const result = await store.record(KEY, Buffer.alloc(200, 65));
    assert.equal(result.recorded, false);
    assert.equal(result.reason, "too-large");
    assert.deepEqual(await store.list(KEY), []);
  });
});

test("disabled recording still lists and reads what is stored", async () => {
  await withStore({}, async (store, dir) => {
    await store.record(KEY, page("kept"));
    const off = new VersionStore(versionsRoot(dir), { enabled: false });
    const result = await off.record(KEY, page("new"));
    assert.equal(result.recorded, false);
    assert.equal(result.reason, "disabled");
    assert.equal((await off.list(KEY)).length, 1);
    assert.equal((await off.read(KEY, 1)).bytes.toString(), page("kept").toString());
  });
});

test("pages never share a version directory", async () => {
  await withStore({}, async (store) => {
    await store.record(KEY, page("mine"));
    assert.deepEqual(await store.list(OTHER), []);
    assert.equal(await store.read(OTHER, 1), null);
    assert.throws(() => store.dirFor("../escape"), /invalid page key/);
  });
});

test("a damaged object is refused rather than restored", async () => {
  await withStore({}, async (store) => {
    const { version } = await store.record(KEY, page("original"));
    await writeFile(path.join(store.dirFor(KEY), `${version.hash}.html.gz`), gzipSync(Buffer.from("tampered")));
    await assert.rejects(() => store.read(KEY, version.id), /damaged/);
  });
});

test("a damaged index stops the next save and keeps every stored version", async () => {
  await withStore({}, async (store) => {
    for (const text of ["a", "b", "c"]) await store.record(KEY, page(text));
    const dir = store.dirFor(KEY);
    const index = path.join(dir, "index.json");
    const whole = await readFile(index, "utf8");
    const files = await readdir(dir);
    const badEntry = JSON.parse(whole);
    badEntry.versions[0].hash = "?";
    for (const damaged of [whole.slice(0, 80), "", "null", "{}", JSON.stringify(badEntry)]) {
      await writeFile(index, damaged);
      await assert.rejects(() => store.record(KEY, page("d")), { code: "VERSIONS_DAMAGED" }, damaged);
      await assert.rejects(() => store.list(KEY), /version list of this page is damaged/);
      assert.deepEqual(await readdir(dir), files);
      assert.equal(await readFile(index, "utf8"), damaged, "the damaged list is left for repair");
    }
    await writeFile(index, whole);
    assert.equal((await store.record(KEY, page("d"))).version.id, 4, "a repaired list carries on");
  });
});

test("a missing index beside stored versions counts as damaged, never as an empty list", async () => {
  await withStore({}, async (store) => {
    assert.deepEqual(await store.list(KEY), [], "a page that never had versions has an empty list");
    for (const text of ["a", "b", "c"]) await store.record(KEY, page(text));
    const dir = store.dirFor(KEY);
    await rm(path.join(dir, "index.json"));
    const objects = await readdir(dir);
    assert.equal(objects.length, 3);
    await assert.rejects(() => store.record(KEY, page("d")), { code: "VERSIONS_DAMAGED" });
    await assert.rejects(() => store.list(KEY), { code: "VERSIONS_DAMAGED" });
    assert.deepEqual(await readdir(dir), objects, "every stored version stays");

    await rm(dir, { recursive: true });
    assert.equal((await store.record(KEY, page("d"))).version.id, 1, "moving the folder away starts a new list");
  });
});

test("the list stays readable while the first version is being saved", async () => {
  await withStore({}, async (store) => {
    const bytes = Buffer.concat([page("big"), crypto.randomBytes(2 * 1024 * 1024)]);
    let saving = true;
    const save = store.record(KEY, bytes).finally(() => (saving = false));
    while (saving) assert.ok((await store.list(KEY)).length <= 1);
    assert.equal((await save).version.id, 1);
  });
});

test("a first save keeps the version another process saved after this one read no list", async () => {
  for (const [text, count] of [
    ["b", 2],
    ["a", 1],
  ]) {
    await withStore({}, async (other) => {
      const store = new VersionStore(other.root);
      const readIndex = store.readIndex.bind(store);
      let first = true;
      store.readIndex = async (key) => {
        const index = await readIndex(key);
        if (first) {
          first = false;
          await other.recordUnlocked(KEY, page("a")); // an older server does not know the lock
        }
        return index;
      };
      await store.record(KEY, page(text));
      assert.equal((await other.list(KEY)).length, count, `saving "${text}" after "a"`);
      assert.deepEqual((await other.read(KEY, 1)).bytes, page("a"), "the other process's version is still there");
    });
  }
});

// Saves "<name> <i>" as a version of page i, at the same moment as the other process.
const SAVER = `
  const [url, root, name, pages] = process.argv.slice(1);
  const { VersionStore } = await import(url);
  const store = new VersionStore(root);
  process.send("ready");
  const start = await new Promise((resolve) => process.once("message", resolve));
  for (let i = 0; i < pages; i++) {
    while (Date.now() < start + i * 100);
    await store.record(String(i).padStart(16, "0"), Buffer.from(name + " " + i));
  }
  process.disconnect();
`;

test("two processes that save one page at the same moment keep both versions", async () => {
  await withStore({}, async (store) => {
    const pages = 8;
    const url = new URL("../src/version-store.js", import.meta.url).href;
    const savers = ["a", "b"].map((name) =>
      spawn(process.execPath, ["--input-type=module", "-e", SAVER, url, store.root, name, String(pages)], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      }),
    );
    await Promise.all(savers.map((saver) => once(saver, "message")));
    const ended = savers.map((saver) => once(saver, "exit"));
    const start = Date.now() + 100;
    for (const saver of savers) saver.send(start);
    assert.deepEqual(await Promise.all(ended), [
      [0, null],
      [0, null],
    ]);
    for (let i = 0; i < pages; i++) {
      const key = String(i).padStart(16, "0");
      const texts = [];
      for (const { id } of await store.list(key)) texts.push((await store.read(key, id)).bytes.toString());
      assert.deepEqual(texts.sort(), [`a ${i}`, `b ${i}`]);
    }
    assert.deepEqual(
      (await readdir(store.root)).filter((name) => name.endsWith(".lock")),
      [],
      "no lock stays",
    );
  });
});

test("a lock left by a crash goes with the next save", async () => {
  const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
  // The last one is cut off before it names a process, so it goes after `lockStaleMs`.
  /** @type {[string, { lockStaleMs: number }][]} */
  const cases = [
    [`${gone} crashed`, { lockStaleMs: 60_000 }],
    [`${process.pid} an earlier process with our pid`, { lockStaleMs: 60_000 }],
    ["", { lockStaleMs: 60 }],
  ];
  for (const [left, limits] of cases) {
    await withStore(limits, async (store) => {
      await store.record(KEY, page("one"));
      const lock = `${store.dirFor(KEY)}.lock`;
      await writeFile(lock, left);
      assert.equal((await store.record(KEY, page("two"))).version.id, 2);
      await assert.rejects(() => stat(lock), { code: "ENOENT" });
    });
  }
});

// Holds the lock of a page until it is killed.
const HOLDER = `
  const [url, root, key] = process.argv.slice(1);
  const { VersionStore } = await import(url);
  setInterval(() => {}, 1000);
  await new VersionStore(root).withLock(key, () => new Promise(() => process.send("held")));
`;

test("a slow save keeps its lock for as long as its process lives", async () => {
  await withStore({ lockStaleMs: 50 }, async (store) => {
    await store.record(KEY, page("one"));
    const url = new URL("../src/version-store.js", import.meta.url).href;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER, url, store.root, KEY], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    try {
      await once(holder, "message");
      let saved = false;
      const save = store.record(KEY, page("two")).finally(() => (saved = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(saved, false, "the save waits for the other process");
      const impatient = new VersionStore(store.root, { lockWaitMs: 50 });
      await assert.rejects(() => impatient.record(KEY, page("three")), { code: "VERSIONS_BUSY" });
      holder.kill("SIGKILL");
      assert.equal((await save).version.id, 2);
    } finally {
      holder.kill("SIGKILL");
    }

    // The same between two stores of one process.
    const other = new VersionStore(store.root, { lockStaleMs: 50 });
    let done = false;
    let slow;
    await new Promise((holds) => {
      slow = store.withLock(KEY, async () => {
        holds(undefined);
        await new Promise((resolve) => setTimeout(resolve, 300));
        done = true;
      });
    });
    await other.withLock(KEY, async () => assert.equal(done, true));
    await slow;
  });
});

test("a save whose lock was taken leaves the list to the other process", async () => {
  await withStore({}, async (store) => {
    await store.record(KEY, page("one"));
    const lock = `${store.dirFor(KEY)}.lock`;
    await assert.rejects(
      () =>
        store.withLock(KEY, async () => {
          await writeFile(lock, "another holder");
          return store.recordUnlocked(KEY, page("two"));
        }),
      { code: "VERSIONS_BUSY" },
    );
    assert.equal((await store.list(KEY)).length, 1);
    assert.equal(await readFile(lock, "utf8"), "another holder", "the other lock stays");
  });
});

test("a restore repairs a damaged stored copy of the page as it is now", async () => {
  await withStore({}, async (store, dir) => {
    for (const text of ["one", "two"]) await store.record(KEY, page(text));
    const target = await store.get(KEY, 1);
    const copy = path.join(store.dirFor(KEY), `${contentHash(page("two"))}.html.gz`);
    const off = new VersionStore(versionsRoot(dir), { enabled: false });
    for (const damage of [() => writeFile(copy, "damaged"), () => rm(copy)]) {
      await damage();
      await assert.rejects(() => off.checkRestore(KEY, page("two"), target), { code: "RESTORE_UNSAVED" });
      await store.checkRestore(KEY, page("two"), target);
      assert.deepEqual((await store.read(KEY, 2)).bytes, page("two"));
    }
    await writeFile(copy, "damaged");
    await store.record(KEY, page("three"));
    await store.record(KEY, page("two"));
    assert.deepEqual((await store.read(KEY, 4)).bytes, page("two"), "a save of the same content repairs it too");
  });
});

test("concurrent records for one page keep every distinct save", async () => {
  await withStore({}, async (store) => {
    await Promise.all(["a", "b", "c", "d"].map((text) => store.record(KEY, page(text))));
    const list = await store.list(KEY);
    assert.deepEqual(
      list.map((version) => version.id),
      [1, 2, 3, 4],
    );
  });
});

test("version files are owner-only", { skip: process.platform === "win32" }, async () => {
  await withStore({}, async (store) => {
    const { version } = await store.record(KEY, page("private"));
    const dirMode = (await stat(store.dirFor(KEY))).mode & 0o777;
    const fileMode = (await stat(path.join(store.dirFor(KEY), `${version.hash}.html.gz`))).mode & 0o777;
    const indexMode = (await stat(path.join(store.dirFor(KEY), "index.json"))).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
    assert.equal(indexMode, 0o600);
    const index = JSON.parse(await readFile(path.join(store.dirFor(KEY), "index.json"), "utf8"));
    assert.equal(index.format, 1);
    assert.equal(index.versions[0].hash, contentHash(page("private")));
    assert.equal("file" in index, false, "the index never stores the page path");
  });
});

test("record does not recreate a state directory that is gone", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lavish-versions-gone-"));
  await rm(dir, { recursive: true, force: true });
  const store = new VersionStore(versionsRoot(dir));
  await assert.rejects(() => store.record(KEY, page("late")));
  await assert.rejects(() => stat(dir));
});

test("resolveVersionLimits reads the environment and keeps defaults on bad values", () => {
  assert.deepEqual(resolveVersionLimits({}), { enabled: true, ...DEFAULT_VERSION_LIMITS });
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS: "off" }).enabled, false);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS: "0" }).enabled, false);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS: "1" }).enabled, true);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS_MAX: "7.9" }).maxVersions, 7);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS_MAX: "0" }).maxVersions, DEFAULT_VERSION_LIMITS.maxVersions);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS_MAX: "x" }).maxVersions, DEFAULT_VERSION_LIMITS.maxVersions);
  assert.equal(resolveVersionLimits({ LAVISH_AXI_VERSIONS_MAX_MB: "2" }).maxPageBytes, 2 * 1024 * 1024);
});

test("parseVersionId and isValidVersionKey accept only plain values", () => {
  assert.equal(parseVersionId("12"), 12);
  assert.equal(parseVersionId(" 3 "), 3);
  for (const bad of ["0", "-1", "1.5", "1e3", "abc", "", "01", "9999999999"]) {
    assert.equal(parseVersionId(bad), null, bad);
  }
  assert.equal(isValidVersionKey(KEY), true);
  assert.equal(isValidVersionKey("../x"), false);
  assert.equal(isValidVersionKey("0123456789ABCDEF"), false);
});
