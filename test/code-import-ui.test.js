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

const SAVE_OUTCOME = {
  promptVersion: "atlas-code-1",
  model: "anthropic/claude-sonnet-4-6",
  english: { T1: 'Reference source file "Workers"', T2: "IF …", T3: "ELSE …" },
  held: { T2: ["Choose the right column."] },
  roundTrip: {
    headline: "Structural match: 2 of 3 steps.",
    notes: { "step::T2": ["The code joins on two keys."] },
    general: [],
  },
  result: {
    summary: "Active workers",
    sources: [
      {
        ref: "S1",
        codeName: "wd",
        origin: { kind: "table", name: "Workers" },
        fields: ["Status", "ID"],
      },
      {
        ref: "S2",
        codeName: "step_1",
        origin: { kind: "cte", name: "step_1" },
        fields: [],
      },
    ],
    steps: [
      {
        ref: "T1",
        parentRef: null,
        branch: null,
        step_type: "reference_source",
        title: "Reference Workers",
        params: { source_file: "Workers", source_alias: "wd" },
        spans: [{ file: "f1", cell: 1, from: 1, to: 2 }],
        confidence: "high",
      },
      {
        ref: "T2",
        parentRef: "T1",
        branch: "then",
        step_type: "if_then",
        title: "Status check",
        params: { source_file: "Workers", conditions_json: "[]" },
        spans: [{ file: "f1", cell: 1, from: 3, to: 4 }],
        confidence: "low",
      },
      {
        ref: "T3",
        parentRef: "T1",
        branch: "else",
        step_type: "else",
        title: "Else",
        params: { parent_if_step_id: "T2" },
        spans: [{ file: "f1", cell: 1, from: 5, to: 5 }],
        confidence: "medium",
      },
    ],
    untranslated: [
      {
        kind: "io",
        reason: "Writes the results to a file.",
        suggestion: "ignore",
        spans: [{ file: "f1", cell: 1, from: 9, to: 9 }],
      },
    ],
    discrepancies: [
      {
        comment: "Says active only",
        code: "WHERE [Status] <> 'X'",
        followed: "code",
        spans: [{ file: "f1", cell: 1, from: 3, to: 3 }],
      },
    ],
    questions: [],
  },
};
const SAVE_FILES = [{ id: "f1", name: "workers.sql", cells: [{ index: 1 }] }];

function buildAudit(context, include) {
  context.__outcome = SAVE_OUTCOME;
  context.__files = SAVE_FILES;
  context.__include = include;
  return plain(
    run(
      context,
      `(() => { let n = 0; return atlasCodeImportBuildAudit(__outcome, new Set(__include), __files, {
        name: " Workers check ", hashes: { f1: "abc123" }, now: "2026-12-03T00:00:00Z",
        newId: (prefix) => prefix + "_" + (++n), legacyType: (t) => "legacy-" + t,
      }); })()`,
    ),
  );
}

test("the built audit keeps steps, tree, refs and where each came from", async () => {
  const context = await loadApp();
  const audit = buildAudit(context, ["T1", "T2", "T3"]);
  assert.equal(audit.name, "Workers check");
  assert.equal(audit.status, "Draft");
  assert.deepEqual(
    audit.sources.map((s) => [s.name, s.alias]),
    [["Workers", "wd"]],
  );
  assert.deepEqual(
    audit.fields.map((f) => f.name),
    ["Status", "ID"],
  );
  const [ref, cond, other] = audit.steps;
  assert.equal(ref.branchType, "root");
  assert.equal(ref.type, "legacy-reference_source");
  assert.equal(ref.action, 'Reference source file "Workers"');
  assert.equal(cond.parentId, ref.id);
  assert.equal(cond.branchType, "then");
  assert.equal(other.branchType, "else");
  assert.equal(other.params.parent_if_step_id, cond.id);
  assert.deepEqual(cond.metadata.codeOrigin, {
    files: [
      {
        fileName: "workers.sql",
        fileSha256: "abc123",
        spans: [{ cell: 1, from: 3, to: 4 }],
      },
    ],
    confidence: "low",
    held: ["Choose the right column."],
    roundTripNotes: ["The code joins on two keys."],
  });
  assert.deepEqual(audit.metadata.codeImport.files, [
    { fileName: "workers.sql", fileSha256: "abc123" },
  ]);
  assert.equal(
    audit.metadata.codeImport.untranslated[0].reason,
    "Writes the results to a file.",
  );
  // No code text is kept, even the model's description of a mismatch.
  assert.ok(!JSON.stringify(audit).includes("WHERE"));
  assert.deepEqual(audit.metadata.codeImport.discrepancies, [
    {
      files: [
        {
          fileName: "workers.sql",
          fileSha256: "abc123",
          spans: [{ cell: 1, from: 3, to: 3 }],
        },
      ],
    },
  ]);
});

test("a step is saved only when its parent and IF / THEN step are", async () => {
  const context = await loadApp();
  assert.deepEqual(
    buildAudit(context, ["T2", "T3"]).steps,
    [],
    "children of an excluded parent are left out",
  );
  const noIf = buildAudit(context, ["T1", "T3"]);
  assert.deepEqual(
    noIf.steps.map((s) => s.title),
    ["Reference Workers"],
  );
  assert.equal(noIf.metadata.codeImport.notSaved, 2);
});

test("the From code chip names the file and lines", async () => {
  const context = await loadApp();
  context.__step = {
    metadata: {
      codeOrigin: {
        files: [
          {
            fileName: "q.sql",
            spans: [
              { cell: 1, from: 3, to: 9 },
              { cell: 1, from: 12, to: 12 },
            ],
          },
        ],
      },
    },
  };
  assert.equal(
    run(context, "atlasCodeOriginLabel(__step)"),
    "From q.sql, lines 3–9 and 1 more",
  );
  assert.equal(run(context, "atlasCodeOriginLabel({})"), "");
  assert.equal(
    run(
      context,
      "atlasCodeImportDefaultName([{ name: '' }, { name: 'dcl_loa-90.sql' }])",
    ),
    "dcl loa 90",
  );
});
