// Portions copyright (c) 2026 JADEV-CORP. MIT License, see LICENSE.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

// express is about half the start of every command, and only the server needs it.
test("the CLI starts without loading express", async () => {
  const cli = new URL("../src/cli.js", import.meta.url).href;
  const script = `
    import { createRequire } from "node:module";
    await import(${JSON.stringify(cli)});
    const { cache } = createRequire(${JSON.stringify(cli)});
    console.log(Object.keys(cache).filter((file) => /node_modules[\\\\/]express[\\\\/]/.test(file)).length);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script]);
  assert.equal(stdout.trim(), "0");
});
