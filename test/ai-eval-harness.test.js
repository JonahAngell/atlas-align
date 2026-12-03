import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateTier } from "../src/ai/code/eval/run.js";
import { oracleTranslate } from "../src/ai/code/eval/oracle.js";
import {
  TARGETS,
  meetsTargets,
  stepScores,
} from "../src/ai/code/eval/metrics.js";
import {
  STEP_TYPE_NEEDED,
  resultToAudit,
  stepTypeDefinitions,
} from "../src/ai/code/translation.js";

const G1 = new URL("fixtures/code-import/g1/", import.meta.url);
const oracle =
  (perturb = "none") =>
  ({ gold, language, today }) =>
    oracleTranslate(gold, { language, today, perturb });

// The pandas export writes "mask = the run date" for a comparison with a
// free-text expression and drops the column, so no translator reading that
// script can know the name. Both uses are in one step of dcl-it210.
const KNOWN_GAPS = { "dcl-it210 python": 2 };

test("the oracle meets every target on G1", async () => {
  const run = await evaluateTier(G1, oracle());
  assert.equal(run.tier, "G1");
  assert.equal(run.scripts.length, 18);
  for (const script of run.scripts) {
    const key = `${script.id} ${script.language}`;
    assert.equal(script.scores.inventedNames, KNOWN_GAPS[key] ?? 0, key);
    assert.equal(script.scores.coverage, 1, key);
    assert.equal(script.scores.stepTypeF1, 1, key);
    assert.equal(script.scores.paramsMatch, 1, key);
    assert.equal(
      script.scores.roundTrip,
      1,
      `${key}: ${script.detail.headline}`,
    );
  }
});

test("each perturbation lowers the metric that should catch it", async () => {
  const languages = ["sql"];
  const base = (await evaluateTier(G1, oracle(), { languages })).overall;
  const run = async (perturb) =>
    (await evaluateTier(G1, oracle(perturb), { languages })).overall;

  const dropped = await run("drop_step");
  assert.ok(dropped.coverage < base.coverage);
  assert.ok(dropped.stepTypeF1 < base.stepTypeF1);
  assert.ok(dropped.roundTrip < base.roundTrip);

  const wrong = await run("wrong_type");
  assert.ok(wrong.stepTypeF1 < base.stepTypeF1);
  assert.ok(wrong.roundTrip < base.roundTrip);

  const invented = await run("invent_name");
  assert.ok(invented.inventedNames > base.inventedNames);

  const changed = await run("change_value");
  assert.ok(changed.paramsMatch < base.paramsMatch);
  assert.ok(changed.roundTrip < base.roundTrip);
  assert.equal(changed.inventedNames, base.inventedNames);
});

test("resultToAudit maps refs, step types and placeholders", () => {
  const { audit, stepSpans } = resultToAudit({
    sources: [
      {
        ref: "src1",
        codeName: "emp",
        origin: { kind: "table", name: "Employees" },
        fields: ["id"],
      },
    ],
    steps: [
      {
        ref: "s1",
        step_type: "if_then",
        params: {},
        conditions_json: [{ fieldName: "id" }],
        spans: [{ file: "f1", from: 3, to: 4 }],
      },
      {
        ref: "s2",
        parentRef: "s1",
        branch: "else",
        step_type: "else",
        params: { parent_if_step_id: "s1" },
      },
      { ref: "s3", step_type: STEP_TYPE_NEEDED, params: {}, note: "pivot" },
    ],
  });
  assert.deepEqual(audit.sources[0], {
    id: "source::src1",
    name: "Employees",
    alias: "emp",
    sourceKey: "Employees",
    sourceFile: "Employees",
  });
  assert.equal(audit.fields[0].sourceAlias, "emp");
  const [ifStep, elseStep, placeholder] = audit.steps;
  assert.equal(ifStep.type, "if");
  assert.equal(JSON.parse(ifStep.params.conditions_json)[0].fieldName, "id");
  assert.deepEqual(stepSpans[ifStep.id], [{ file: "f1", from: 3, to: 4 }]);
  assert.equal(elseStep.parentId, ifStep.id);
  assert.equal(elseStep.branchType, "else");
  assert.equal(elseStep.params.parent_if_step_id, ifStep.id);
  assert.equal(placeholder.enabled, true);
  assert.equal(placeholder.type, "transform");
  assert.equal(stepTypeDefinitions().get("join").legacyType, "join");
});

test("step scores line steps up by type and compare params without ids", () => {
  const gold = [
    { step_type: "reference_source", params: { source_alias: "a" } },
    {
      step_type: "if_then",
      params: { conditions_json: '[{"id":"x","fieldName":"f"}]' },
    },
    { step_type: "join", params: { join_type: "LEFT JOIN" } },
  ];
  const scores = stepScores(
    {
      steps: [
        { step_type: "reference_source", params: { source_alias: "a" } },
        {
          step_type: "if_then",
          params: { conditions_json: '[{"id":"y","fieldName":"f"}]' },
        },
        { step_type: STEP_TYPE_NEEDED, params: {} },
      ],
    },
    gold,
  );
  assert.equal(scores.matchedSteps, 2);
  assert.equal(scores.paramsMatch, 1);
  assert.equal(Number(scores.stepTypeF1.toFixed(3)), 0.8);
  assert.deepEqual(
    meetsTargets({
      inventedNames: 0,
      coverage: 1,
      stepTypeF1: 0.9,
      paramsMatch: 0.85,
      roundTrip: 0.84,
    }),
    {
      inventedNames: true,
      coverage: true,
      stepTypeF1: true,
      paramsMatch: true,
      roundTrip: false,
    },
  );
  assert.deepEqual(Object.keys(TARGETS), [
    "inventedNames",
    "coverage",
    "stepTypeF1",
    "paramsMatch",
    "roundTrip",
  ]);
  assert.ok(
    readFileSync(new URL("manifest.json", G1), "utf8").includes('"G1"'),
  );
});
