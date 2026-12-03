import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { loadApp } from "./support/step-type-harness.js";

const run = (context, code, values = {}) => {
  Object.assign(context, values);
  return vm.runInContext(code, context);
};
const plain = (value) => JSON.parse(JSON.stringify(value));

const OUTCOME = {
  result: {
    summary: "Workers",
    steps: [
      {
        ref: "T1",
        parentRef: null,
        step_type: "reference_source",
        spans: [{ file: "f1", cell: 1, from: 1, to: 2 }],
        confidence: "high",
      },
      {
        ref: "T2",
        parentRef: "T1",
        step_type: "if_then",
        spans: [{ file: "f1", cell: 1, from: 3, to: 3 }],
        confidence: "low",
      },
      {
        ref: "T3",
        parentRef: null,
        step_type: "join",
        spans: [{ file: "f1", cell: 1, from: 4, to: 4 }],
        confidence: "high",
      },
    ],
    untranslated: [
      { spans: [{ file: "f1", cell: 1, from: 5, to: 5 }], kind: "io" },
    ],
    discrepancies: [{ spans: [{ file: "f1", cell: 1, from: 2, to: 2 }] }],
    questions: [
      { id: "Q1", text: "Keep inactive?", suggestedAnswer: "No" },
      { id: "Q2", text: "Which date?", suggestedAnswer: "" },
    ],
  },
  held: { T3: ["Choose the right column."] },
  roundTrip: { notes: { "step::T1": ["The code joins on two keys."] } },
};

test("notebook cells keep the server's cell numbers", async () => {
  const context = await loadApp();
  const notebook = JSON.stringify({
    cells: [
      { cell_type: "markdown", source: ["# Title"] },
      { cell_type: "raw", source: "skip" },
      { cell_type: "code", source: ["a = 1\n", "b = 2"], outputs: [1] },
    ],
  });
  const files = plain(
    run(context, "atlasCodeImportViewFiles(__files)", {
      __files: [
        { name: "n.ipynb", text: notebook },
        { name: "", text: "SELECT 1\r\nFROM t" },
      ],
    }),
  );
  assert.deepEqual(
    files[0].cells.map((c) => [c.index, c.kind, c.lines]),
    [
      [1, "markdown", ["# Title"]],
      [3, "code", ["a = 1", "b = 2"]],
    ],
  );
  assert.equal(files[1].id, "f2");
  assert.equal(files[1].name, "Pasted code 2");
  assert.deepEqual(files[1].cells[0].lines, ["SELECT 1", "FROM t"]);
});

test("line statuses: a comment that differs wins, then untranslated", async () => {
  const context = await loadApp();
  const map = run(
    context,
    "atlasCodeImportLineMap(__outcome.result, [{ id: 'f1', cells: [] }])",
    { __outcome: OUTCOME },
  );
  const at = (line) => map.get(`f1:1:${line}`);
  assert.equal(at(1).status, "translated");
  assert.deepEqual(plain(at(1).steps), ["T1"]);
  assert.equal(at(2).status, "differs");
  assert.deepEqual(plain(at(2).steps), ["T1"]);
  assert.equal(at(5).status, "untranslated");
  assert.equal(at(6), undefined);
});

test("tab counts, default includes and answers", async () => {
  const context = await loadApp();
  context.__outcome = OUTCOME;
  assert.deepEqual(plain(run(context, "atlasCodeImportTabCounts(__outcome)")), {
    all: 3,
    attention: 3,
    untranslated: 1,
    questions: 2,
  });
  assert.deepEqual(
    plain([...run(context, "atlasCodeImportDefaultIncluded(__outcome)")]),
    ["T1", "T2"],
  );
  assert.deepEqual(
    plain(
      run(
        context,
        "atlasCodeImportAnswers(__outcome.result.questions, { Q2: ' Hire date ' })",
      ),
    ),
    [
      { id: "Q1", text: "Keep inactive?", answer: "No" },
      { id: "Q2", text: "Which date?", answer: "Hire date" },
    ],
  );
});

test("span labels and the step tree", async () => {
  const context = await loadApp();
  const files = [
    { id: "f1", name: "q.sql", cells: [{ index: 1 }] },
    { id: "f2", name: "n.ipynb", cells: [{ index: 1 }, { index: 3 }] },
  ];
  context.__files = files;
  assert.equal(
    run(
      context,
      "atlasCodeImportSpanLabel({ file: 'f1', from: 3, to: 9 }, __files)",
    ),
    "q.sql, lines 3–9",
  );
  assert.equal(
    run(
      context,
      "atlasCodeImportSpanLabel({ file: 'f2', cell: 3, from: 4 }, __files)",
    ),
    "n.ipynb, cell 3, line 4",
  );
  assert.deepEqual(
    plain(
      run(
        context,
        "atlasCodeImportStepTree(__outcome.result.steps).map((x) => x.depth)",
        { __outcome: OUTCOME },
      ),
    ),
    [0, 1, 0],
  );
});

test("outcome messages keep the user's code", async () => {
  const context = await loadApp();
  assert.match(
    run(context, "atlasCodeImportOutcomeMessage({ outcome: 'rate_limited' })"),
    /Your code is still here/,
  );
  assert.equal(
    run(context, "atlasCodeImportOutcomeMessage({ detail: 'From server.' })"),
    "From server.",
  );
});

test("the step tree puts THEN steps under their parent", async () => {
  const context = await loadApp();
  context.__steps = [
    { ref: "A", parentRef: null },
    { ref: "B", parentRef: null },
    { ref: "A1", parentRef: "A" },
    { ref: "B1", parentRef: "B" },
    { ref: "A1a", parentRef: "A1" },
    { ref: "X", parentRef: "missing" },
  ];
  assert.deepEqual(
    plain(
      run(
        context,
        "atlasCodeImportStepTree(__steps).map((x) => [x.step.ref, x.depth])",
      ),
    ),
    [
      ["A", 0],
      ["A1", 1],
      ["A1a", 2],
      ["B", 0],
      ["B1", 1],
      ["X", 0],
    ],
  );
});
