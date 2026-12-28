// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
// A restore overwrites the page file, so it must refuse when what the page holds now cannot be kept.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { replacePage } from "../src/atomic-write.js";
import { serve } from "../src/server.js";
import { canonicalFile, sessionKey } from "../src/session-store.js";
import { VersionStore, versionsRoot } from "../src/version-store.js";

const BIN = fileURLToPath(new URL("../bin/lavish-axi.js", import.meta.url));
const page = (text) => `<!doctype html><title>Plan</title><p>${text}</p>\n`;

const cases = [
  { name: "versions off", env: { LAVISH_AXI_VERSIONS: "0" }, edit: page("edited"), why: /saving versions is off/ },
  { name: "a page over 10 MB", env: {}, edit: page("x".repeat(10 * 1024 * 1024)), why: /it is over 10/ },
  { name: "a limit of 1", env: { LAVISH_AXI_VERSIONS_MAX: "1" }, edit: page("edited"), why: /version limit/ },
];

// A page saved as version 1.
async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lavish-restore-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "plan.html");
  await writeFile(file, page("one"));
  const key = sessionKey(await canonicalFile(file));
  const store = new VersionStore(versionsRoot(dir));
  await store.record(key, Buffer.from(page("one")));
  return { dir, file, key, store };
}

async function assertUntouched({ file, key, store }, edit) {
  assert.ok((await readFile(file, "utf8")) === edit, "the page keeps its edit");
  assert.equal((await store.read(key, 1)).bytes.toString(), page("one"), "version 1 is still there");
}

function cliRestore({ dir, file }, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN, "versions", file, "--restore", "1"],
      { env: { ...process.env, LAVISH_AXI_STATE_DIR: dir, ...env } },
      (error, stdout) => resolve({ failed: Boolean(error), stdout }),
    );
  });
}

for (const { name, env, edit, why } of cases) {
  test(`the CLI refuses a restore that would lose the page: ${name}`, async (t) => {
    const f = await fixture(t);
    await writeFile(f.file, edit);
    const { failed, stdout } = await cliRestore(f, env);
    await assertUntouched(f, edit);
    assert.equal(failed, true);
    assert.match(stdout, /The page was not changed/);
    assert.match(stdout, why);
  });

  test(`the server refuses a restore that would lose the page: ${name}`, async (t) => {
    const f = await fixture(t);
    const server = await serve({
      env: { ...process.env, ...env },
      port: 0,
      host: "127.0.0.1",
      hosts: ["127.0.0.1"],
      stateFile: path.join(f.dir, "state.json"),
      idleTimeoutMs: null,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const post = (url, body) =>
        fetch(base + url, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify(body),
        });
      assert.equal((await post("/api/sessions", { file: f.file })).status, 200);
      // Opening saves a version in the background; the list answers once that is done.
      assert.equal((await fetch(`${base}/api/${f.key}/versions`)).status, 200);
      await writeFile(f.file, edit);
      const response = await post(`/api/${f.key}/versions/1/restore`, {});
      assert.ok((await readFile(f.file, "utf8")) === edit, "the page keeps its edit");
      // With a limit of 1 the server's own watcher may save the edit at any moment, which drops version 1.
      const watched = Boolean(env.LAVISH_AXI_VERSIONS_MAX);
      if (watched && response.status === 404) return;
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, why);
      if (!watched) await assertUntouched(f, edit);
    } finally {
      await server.close();
    }
  });
}

test("versions off still restores when what the page holds now is already saved", async (t) => {
  const f = await fixture(t);
  await f.store.record(f.key, Buffer.from(page("two")));
  await writeFile(f.file, page("two"));
  const { failed } = await cliRestore(f, { LAVISH_AXI_VERSIONS: "0" });
  assert.equal(failed, false);
  assert.equal(await readFile(f.file, "utf8"), page("one"));
});

// Writing into the page would change what a second name of the same file holds; replacing the page does not.
test("the CLI replaces the page in one step, and a link to it stays a link", async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, page("two"));
  const old = path.join(f.dir, "old.html");
  await link(f.file, old);
  // A junction to the folder needs no rights on Windows, and a page reached through it is a linked page.
  const linked = path.join(f.dir, "linked");
  await mkdir(path.join(f.dir, "elsewhere"));
  await symlink(f.dir, linked, "junction");
  const { failed } = await cliRestore({ ...f, file: path.join(linked, "plan.html") }, {});
  assert.equal(failed, false);
  assert.equal(await readFile(f.file, "utf8"), page("one"));
  assert.equal(await readFile(old, "utf8"), page("two"), "the old page was never written to");
  assert.equal((await lstat(linked)).isSymbolicLink(), true);
});

test("the server replaces the page in one step, and the open review reloads", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, page("two"));
  // Linked before the server watches the page: on Linux the watcher stops following a page that is linked and
  // replaced within 5 ms.
  const old = path.join(f.dir, "old.html");
  await link(f.file, old);
  const server = await serve({
    port: 0,
    host: "127.0.0.1",
    hosts: ["127.0.0.1"],
    stateFile: path.join(f.dir, "state.json"),
    idleTimeoutMs: null,
  });
  let socket;
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const post = (url, body) =>
      fetch(base + url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify(body),
      });
    assert.equal((await post("/api/sessions", { file: f.file })).status, 200);
    assert.equal((await fetch(`${base}/api/${f.key}/versions`)).status, 200);
    socket = new WebSocket(`ws://127.0.0.1:${server.port}/events/${f.key}`, { origin: base });
    const reloaded = new Promise((resolve) => {
      socket.on("message", (message) => JSON.parse(String(message)).type === "reload" && resolve(true));
    });
    await once(socket, "open");
    assert.equal((await post(`/api/${f.key}/versions/1/restore`, {})).status, 200);
    assert.equal(await readFile(f.file, "utf8"), page("one"));
    assert.equal(await readFile(old, "utf8"), page("two"), "the old page was never written to");
    assert.equal(await reloaded, true);
    // The watcher follows the new file: a later save becomes a version. On Linux it needs a moment to move to
    // the replaced file and misses a save in that moment, so the page is saved again until one is seen.
    while ((await f.store.list(f.key)).length < 4) {
      await replacePage(f.file, Buffer.from(page("three")));
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal((await f.store.read(f.key, 4)).bytes.toString(), page("three"));
  } finally {
    socket?.terminate();
    await server.close();
  }
});
