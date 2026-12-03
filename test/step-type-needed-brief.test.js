import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { loadApp } from "./support/step-type-harness.js";

const run = (context, code) => vm.runInContext(code, context);

const FILLED = {
  id: "needed",
  step_type: "step_type_needed",
  title: "Step Type Needed",
  params: {
    operation:
      "Count IT0027 records per employee and keep employees with more than one.",
    inputs: "wd: Worker ID",
    outputs: "Adds Record Count. Removes rows.",
    rules: "1. Count rows per Worker ID. 2. Keep counts above 1.",
    example: "| Worker ID | Record Count |",
    suggested_type:
      "Count Records (transform). Closest: Remove Duplicates, which can't count.",
    code_location: "f1 lines 12-18",
  },
};

test("the brief lists the notes in the Step Type Builder's order", async () => {
  const context = await loadApp();
  context.__step = FILLED;
  const brief = run(
    context,
    'atlasStepTypeBrief(__step, { auditName: "DIESI", stepNumber: "4" })',
  );
  const headings = brief.match(/^## .+$/gm);
  assert.deepEqual(headings, [
    "## Suggested step type",
    "## Fields",
    "## English",
    "## Formulas",
    "## qTest",
    "## Validation",
  ]);
  assert.match(brief, /^# Step type brief: Count IT0027 records/);
  assert.match(brief, /Audit: DIESI · Step 4 · Code: f1 lines 12-18/);
  assert.match(brief, /\*\*Inputs:\*\* wd: Worker ID/);
  assert.match(brief, /\*\*Rules:\*\* 1\. Count rows per Worker ID/);
  assert.match(brief, /\*\*Example \(made-up values\):\*\*/);
});

test("a blank placeholder's brief says what isn't filled in", async () => {
  const context = await loadApp();
  const brief = run(
    context,
    'atlasStepTypeBrief({ step_type: "step_type_needed", params: {} })',
  );
  assert.match(brief, /^# Step type brief: New step type/);
  assert.equal(brief.match(/_Not filled in yet\._/g).length, 6);
});

test("only a step type needed step gets the copy button", async () => {
  const context = await loadApp();
  context.__step = FILLED;
  const html = run(context, "atlasStepTypeBriefHtml(__step)");
  assert.match(
    html,
    /data-copy-step-type-brief>Copy brief for Step Type Builder</,
  );
  assert.match(html, /aria-live="polite"/);
  assert.equal(
    run(context, 'atlasStepTypeBriefHtml({ step_type: "if_then" })'),
    "",
  );
});
