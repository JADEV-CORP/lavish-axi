import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import { parseMermaidToExcalidraw } from "@excalidraw/mermaid-to-excalidraw";

import { groupSubgraphElements, sceneIsImageFallback, summarizeSceneEdits } from "../../src/whiteboard-core.js";

// Ids are the node ids edit summaries report, so each diagram type lists the ones it must keep.
const diagrams = {
  flowchart: { source: "flowchart LR\n  a[Start] -->|yes| b{Check}\n  b --> c[(Store)]", ids: ["a", "b", "c"] },
  subgraph: {
    source: "flowchart TD\n  subgraph api [Public API]\n    a --> b\n  end\n  b --> c",
    ids: ["api", "a", "b", "c"],
  },
  sequence: {
    source: "sequenceDiagram\n  participant U as User\n  U->>S: login\n  S-->>U: token",
    ids: ["U-top", "S-top"],
  },
  class: { source: "classDiagram\n  Animal <|-- Dog\n  Animal : +run() void", ids: ["Animal", "Dog"] },
  er: {
    source: "erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER {\n    int id PK\n  }",
    ids: ["entity-CUSTOMER-0", "entity-ORDER-1"],
  },
  state: { source: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy : start", ids: ["Idle", "Busy"] },
  gantt: { source: "gantt\n  dateFormat YYYY-MM-DD\n  section Plan\n  Build :a1, 2027-01-04, 5d", ids: [] },
  quadrant: { source: "quadrantChart\n  x-axis Low --> High\n  y-axis Low --> High\n  Idea: [0.3, 0.6]", ids: [] },
  timeline: { source: "timeline\n  2026 : Design\n  2027 : Launch", ids: [] },
};

async function convert(source) {
  const { elements } = await parseMermaidToExcalidraw(source, { themeVariables: { fontSize: "16px" } });
  return convertToExcalidrawElements(elements, { regenerateIds: false });
}

async function run() {
  for (const [type, { source, ids }] of Object.entries(diagrams)) {
    const elements = await convert(source);
    if (sceneIsImageFallback(elements)) throw new Error(`${type}: converted to an image`);
    const missing = ids.filter((id) => !elements.some((element) => element.id === id));
    if (missing.length > 0) throw new Error(`${type}: lost the ids ${missing.join(", ")}`);
  }
  const before = groupSubgraphElements(await convert(diagrams.subgraph.source));
  const moved = before.map((element) =>
    element.groupIds.includes("subgraph_group_api") ? { ...element, x: element.x + 200 } : element,
  );
  return { pass: true, converted: Object.keys(diagrams), subgraphMove: summarizeSceneEdits(before, moved).lines };
}

function report(result) {
  location.replace(`/result?value=${encodeURIComponent(JSON.stringify(result))}`);
}

run().then(
  (result) => report(result),
  (error) => report({ pass: false, error: error?.stack || String(error) }),
);
