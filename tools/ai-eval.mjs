#!/usr/bin/env node
/**
 * Scores a translator on a Code to Logic gold set tier (plan §8.2).
 *
 * Usage:
 *   node tools/ai-eval.mjs [--tier g1] [--perturb none|drop_step|wrong_type|invent_name|change_value] [--json]
 *
 * Only the oracle translator exists today. The model translator will be added
 * here once the gateway prompt is in place.
 */
import { evaluateTier } from "../src/ai/code/eval/run.js";
import { PERTURBATIONS, oracleTranslate } from "../src/ai/code/eval/oracle.js";
import { TARGETS } from "../src/ai/code/eval/metrics.js";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const tier = option("tier", "g1");
const perturb = option("perturb", "none");
if (!PERTURBATIONS.includes(perturb)) {
  console.error(`--perturb must be one of: ${PERTURBATIONS.join(", ")}`);
  process.exit(2);
}

const folder = new URL(
  `../test/fixtures/code-import/${tier}/`,
  import.meta.url,
);
const run = await evaluateTier(folder, ({ gold, language, today }) =>
  oracleTranslate(gold, { language, today, perturb }),
);

if (args.includes("--json")) {
  console.log(JSON.stringify(run, null, 2));
  process.exit(0);
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;
const show = (metric, value) =>
  metric === "inventedNames" ? String(value) : pct(value);
const metrics = Object.keys(TARGETS);
console.log(`Tier ${run.tier}, oracle translator, perturbation: ${perturb}\n`);
console.log(
  ["script".padEnd(48), ...metrics.map((m) => m.padStart(14))].join(""),
);
for (const s of run.scripts)
  console.log(
    [
      `${s.id} (${s.language})`.padEnd(48),
      ...metrics.map((m) =>
        `${show(m, s.scores[m])}${s.meets[m] ? " " : "*"}`.padStart(14),
      ),
    ].join(""),
  );
console.log(
  [
    "overall".padEnd(48),
    ...metrics.map((m) =>
      `${show(m, run.overall[m])}${run.meets[m] ? " " : "*"}`.padStart(14),
    ),
  ].join(""),
);
const target = (t) => (t.max !== undefined ? `≤ ${t.max}` : `≥ ${pct(t.min)}`);
console.log(
  `\nTargets: ${metrics.map((m) => `${m} ${target(TARGETS[m])}`).join(", ")}. * misses its target.`,
);
