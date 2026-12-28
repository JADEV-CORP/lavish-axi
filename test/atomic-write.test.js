// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { SessionStore } from "../src/session-store.js";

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
