import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The whiteboard relies on details of the converter and the editor: the ids they
// keep, how a subgraph is drawn, when fonts load. Both are pinned exactly, so a
// bump is deliberate and runs test/whiteboard-render.browser.test.js first.

const REQUIRED_EXACT_PINS = {
  "@excalidraw/excalidraw": "0.18.1",
  "@excalidraw/mermaid-to-excalidraw": "3.6.0",
};

function readJson(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

test("whiteboard dependencies are pinned exactly in package.json", () => {
  const pkg = readJson("../package.json");
  for (const [name, version] of Object.entries(REQUIRED_EXACT_PINS)) {
    assert.equal(pkg.devDependencies[name], version, `${name} must be pinned exactly to ${version}`);
  }
});

// Excalidraw asks for converter 2.x, which brings Mermaid 11.12 and its advisories back.
test("the bundle has one converter and no Mermaid", () => {
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  const locked = new Set(lock.match(/(?<=^ {2}["']?)(?:@excalidraw\/mermaid-to-excalidraw|mermaid)@[\d.]+/gm));
  assert.deepEqual([...locked], ["@excalidraw/mermaid-to-excalidraw@3.6.0"]);
});

test("the converter and editor resolve to their pinned versions", () => {
  assert.equal(
    readJson("../node_modules/@excalidraw/mermaid-to-excalidraw/package.json").version,
    REQUIRED_EXACT_PINS["@excalidraw/mermaid-to-excalidraw"],
  );
  assert.equal(
    readJson("../node_modules/@excalidraw/excalidraw/package.json").version,
    REQUIRED_EXACT_PINS["@excalidraw/excalidraw"],
  );
});
