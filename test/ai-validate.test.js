import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ingestCode } from "../src/ai/code/ingest.js";
import { maskCode } from "../src/ai/code/scan.js";
import { codeFacts } from "../src/ai/code/facts/index.js";
import { oracleTranslate } from "../src/ai/code/eval/oracle.js";
import {
  addUncovered,
  checkShape,
  validateTranslation,
} from "../src/ai/code/validate.js";

const G1 = new URL("fixtures/code-import/g1/", import.meta.url);
const read = (file) => readFileSync(new URL(file, G1), "utf8");
const manifest = JSON.parse(read("manifest.json"));

// Steps whose names the export leaves out of the code, so no translator
// could ground them: dcl-it210's pandas "mask = the run date" and the DIESI
// source the SQL and pandas exports never name.
const KNOWN_HELD = {
  "dcl-it210 python": ["s16"],
  "diesi-sapl-infotypes-missing sql": ["s19"],
  "diesi-sapl-infotypes-missing python": ["s19"],
};

test("the oracle's G1 translations pass validation", () => {
  for (const entry of manifest.scripts)
    for (const language of ["sql", "python"]) {
      const key = `${entry.id} ${language}`;
      const file = language === "sql" ? entry.sql : entry.python;
      const ingested = ingestCode([{ name: file, text: read(file) }]);
      const result = oracleTranslate(JSON.parse(read(entry.expected)), {
        language,
        today: manifest.exportDate,
      });
      assert.deepEqual(checkShape(result), [], key);
      const checked = validateTranslation(result, {
        ingested,
        facts: codeFacts(ingested),
      });
      assert.deepEqual(Object.keys(checked.held), KNOWN_HELD[key] ?? [], key);
      assert.deepEqual(checked.uncovered, [], key);
      assert.equal(checked.droppedSpans, 0, key);
    }
});

test("shape errors name the path and what's wrong", () => {
  assert.deepEqual(checkShape([]), [
    { path: "", message: "must be one JSON object" },
  ]);
  const errors = checkShape({
    extra: 1,
    sources: [{ ref: "S1" }],
    steps: [
      { ref: "T1", step_type: "join", branch: "maybe", confidence: 0.9 },
      { ref: "T1", step_type: "join", title: "x".repeat(81) },
      { step_type: "" },
    ],
    untranslated: [{ kind: "pivot" }],
    questions: [{}],
  }).map((e) => `${e.path} ${e.message}`);
  assert.deepEqual(errors, [
    "/extra is not a TranslationResult key",
    "/sources/0/codeName is required",
    '/steps/0/branch must be "then", "else" or null',
    '/steps/0/confidence must be "high", "medium" or "low"',
    "/steps/1/ref is used twice",
    "/steps/1/title must be 80 characters or fewer",
    "/steps/2/ref is required",
    "/steps/2/step_type is required",
    "/untranslated/0/kind must be one of io, plot, export, helper, dynamic_sql, unknown",
    "/questions/0/text is required",
  ]);
});

const CODE = [
  "SELECT [Worker ID], [Status]",
  "FROM [Workers]",
  "WHERE [Status] = 'Active'",
  "-- contact ops.lead@example.com",
  "SELECT COUNT(*) FROM [Workers] GROUP BY [Status]",
].join("\n");

function context() {
  const ingested = ingestCode([{ name: "workers.sql", text: CODE }]);
  const { ingested: masked, values } = maskCode(ingested);
  return { ingested: masked, facts: codeFacts(masked), masks: values };
}

const conditions = (fieldName, compareValue) =>
  JSON.stringify([
    {
      connector: "IF",
      sourceFile: "Workers",
      sourceAlias: "Workers",
      fieldName,
      operator: "is equal to",
      valueMode: "values",
      compareValue,
    },
  ]);

function result(steps) {
  return {
    summary: "Active workers",
    sources: [
      {
        ref: "S1",
        codeName: "Workers",
        origin: { kind: "table", name: "Workers" },
        fields: ["Worker ID", "Status", "Salary"],
      },
    ],
    steps,
    untranslated: [],
    discrepancies: [],
    questions: [],
  };
}

const source = {
  ref: "T1",
  step_type: "reference_source",
  params: { source_file: "Workers", source_alias: "Workers" },
  spans: [{ file: "f1", from: 1, to: 2 }],
};

test("unknown names are cleared and the step held, never guessed", () => {
  const checked = validateTranslation(
    result([
      source,
      {
        ref: "T2",
        step_type: "if_then",
        params: { conditions_json: conditions("Department", "Sales") },
        spans: [{ file: "f1", from: 3, to: 3 }],
      },
    ]),
    context(),
  );
  assert.deepEqual(checked.result.sources[0].fields, ["Worker ID", "Status"]);
  const [condition] = JSON.parse(
    checked.result.steps[1].params.conditions_json,
  );
  assert.equal(condition.fieldName, "");
  assert.match(checked.held.T2[0], /"department" isn't in the code/);
  assert.equal(checked.held.T1, undefined);
});

test("bad spans, step types and structure hold the step", () => {
  const checked = validateTranslation(
    result([
      {
        ref: "T0",
        step_type: "sort_records",
        params: {
          sort_fields_json: JSON.stringify([
            {
              sourceFile: "Workers",
              fieldName: "Status",
              direction: "Ascending",
            },
          ]),
        },
        spans: [{ file: "f1", from: 3, to: 3 }],
      },
      source,
      {
        ref: "T2",
        step_type: "pivot_table",
        params: {},
        spans: [{ file: "f1", from: 5, to: 5 }],
      },
      {
        ref: "T3",
        step_type: "else",
        parentRef: "T1",
        branch: "else",
        params: { parent_if_step_id: "T1" },
        spans: [
          { file: "f9", from: 1, to: 1 },
          { file: "f1", from: 40, to: 41 },
        ],
      },
      {
        ref: "T4",
        step_type: "step_type_needed",
        params: {},
        spans: [{ file: "f1", from: 5, to: 5 }],
      },
    ]),
    context(),
  );
  assert.match(checked.held.T0.join(" "), /Data must start with a source/);
  assert.match(checked.held.T2.join(" "), /"pivot_table" isn't a step type/);
  assert.match(checked.held.T3.join(" "), /No code lines/);
  assert.match(checked.held.T3.join(" "), /must follow the IF \/ THEN step/);
  assert.equal(checked.droppedSpans, 2);
  // A blank placeholder is held for its missing operation; the "needs a
  // step type" note alone doesn't hold it.
  assert.ok(checked.held.T4.length >= 1);
  assert.ok(!checked.held.T4.some((r) => /doesn't exist yet/.test(r)));
});

test("uncovered statements become untranslated unknown items", () => {
  const steps = [
    source,
    {
      ref: "T2",
      step_type: "if_then",
      params: { conditions_json: conditions("Status", "Active") },
      spans: [{ file: "f1", from: 3, to: 3 }],
    },
  ];
  const checked = validateTranslation(result(steps), context());
  assert.deepEqual(checked.held, {});
  assert.deepEqual(
    checked.uncovered.map((u) => [u.file, u.line]),
    [["f1", 5]],
  );
  const filled = addUncovered(checked.result, checked.uncovered);
  assert.deepEqual(filled.untranslated.at(-1), {
    spans: [{ file: "f1", cell: 1, from: 5, to: 5 }],
    kind: "unknown",
    reason: "This code wasn't translated or explained. Check what it does.",
    suggestion: "manual_step",
  });
  assert.deepEqual(validateTranslation(filled, context()).uncovered, []);
});

test("masked values are restored in what the user sees", () => {
  const ctx = context();
  const token = [...ctx.masks.keys()][0];
  assert.match(token, /^⟨L\d+⟩$/);
  const checked = validateTranslation(
    {
      ...result([{ ...source, note: `Owner is ${token}` }]),
      questions: [{ id: "Q1", text: `Ask ${token}?`, spans: [] }],
    },
    ctx,
  );
  assert.equal(checked.result.steps[0].note, "Owner is ops.lead@example.com");
  assert.equal(checked.result.questions[0].text, "Ask ops.lead@example.com?");
});
