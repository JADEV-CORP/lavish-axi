// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { replaceFile, replacePage } from "../src/atomic-write.js";
import { SessionStore } from "../src/session-store.js";

async function withDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "lavish-replace-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Lets others read and write the file, but not replace it, until its stdin closes.
const KEEP_OPEN =
  "$f = [IO.File]::Open($env:KEEP_FILE, 'Open', 'Read', 'ReadWrite'); 'open'; [void][Console]::In.ReadLine(); $f.Close()";

test("a file Windows never lets go of stays whole", { skip: process.platform !== "win32" }, async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "state.json");
    await writeFile(file, "old");
    const holder = spawn("powershell", ["-NoProfile", "-Command", KEEP_OPEN], {
      env: { ...process.env, KEEP_FILE: file },
      stdio: ["pipe", "pipe", "inherit"],
    });
    try {
      await once(holder.stdout, "data");
      await assert.rejects(() => replaceFile(file, "new"), { syscall: "rename" });
      assert.equal(await readFile(file, "utf8"), "old");
      assert.deepEqual(await readdir(dir), ["state.json"], "no temp file stays");
    } finally {
      holder.stdin.end("\n");
      await once(holder, "exit");
    }
  });
});

test("a replaced page keeps its permissions, and a read-only page is refused", async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, "page.html");
    await writeFile(file, "old");
    await chmod(file, 0o664);
    const { mode } = await stat(file);
    await replacePage(file, Buffer.from("new"));
    assert.equal(await readFile(file, "utf8"), "new");
    assert.equal((await stat(file)).mode, mode);
    if (process.getuid?.() === 0) return; // root writes anywhere
    await chmod(file, 0o444);
    await assert.rejects(() => replacePage(file, Buffer.from("newer")));
    assert.equal(await readFile(file, "utf8"), "new");
    await chmod(file, 0o664);
  });
});

test("a reader never sees a half-written state.json", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lavish-state-"));
  try {
    const file = path.join(dir, "state.json");
    const store = new SessionStore(file);
    const state = { sessions: { page: { note: "x".repeat(200_000) } } };
    await store.writeState(state);
    let writing = true;
    const writes = (async () => {
      for (let i = 0; i < 60; i++) await store.writeState(state);
    })().finally(() => (writing = false));
    let reads = 0;
    try {
      for (; writing; reads++) {
        assert.deepEqual(JSON.parse(await readFile(file, "utf8")), state);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    } finally {
      await writes;
    }
    assert.ok(reads > 0);
    assert.deepEqual(await readdir(dir), ["state.json"], "no temp file stays");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
