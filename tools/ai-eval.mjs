#!/usr/bin/env node
/**
 * Scores a translator on a Code to Logic gold set tier (plan §8.2).
 *
 * Usage:
 *   node tools/ai-eval.mjs [--tier g1] [--perturb none|drop_step|wrong_type|invent_name|change_value] [--json]
 *   node tools/ai-eval.mjs --translator model [--tier g1] [--language sql|python] [--json]
 *
 * The oracle translator needs nothing. The model translator calls the AI
 * Gateway with the same settings as the server (STUDIOSHARE_AI_GATEWAY_URL,
 * a token, STUDIOSHARE_AI_CODE_MODELS) and leaves out the few-shot examples.
 * It never prints code or model replies, only scores.
 */
import { evaluateTier } from "../src/ai/code/eval/run.js";
import { PERTURBATIONS, oracleTranslate } from "../src/ai/code/eval/oracle.js";
import { TARGETS } from "../src/ai/code/eval/metrics.js";
import { modelTranslator } from "../src/ai/code/eval/model.js";
import { EXAMPLE_SCRIPTS } from "../src/ai/code/prompt.js";
import { createAiClient } from "../src/ai/client.js";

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
const translator = option("translator", "oracle");
const language = option("language", null);
if (!["oracle", "model"].includes(translator)) {
  console.error("--translator must be oracle or model");
  process.exit(2);
}
const languages = language ? [language] : undefined;
let run;
if (translator === "model") {
  const client = createAiClient();
  if (!client.configured()) {
    console.error(
      "The AI Gateway isn't configured. Set STUDIOSHARE_AI_GATEWAY_URL and a token, as for the server.",
    );
    process.exit(2);
  }
  const usage = { calls: 0, prompt: 0, completion: 0 };
  run = await evaluateTier(
    folder,
    modelTranslator({
      client,
      onOutcome: (outcome) => {
        usage.calls += outcome.attempts;
        usage.prompt += outcome.usage?.prompt_tokens || 0;
        usage.completion += outcome.usage?.completion_tokens || 0;
      },
    }),
    { languages, skip: [...EXAMPLE_SCRIPTS] },
  );
  run.usage = usage;
} else {
  run = await evaluateTier(
    folder,
    ({ gold, language: lang, today }) =>
      oracleTranslate(gold, { language: lang, today, perturb }),
    { languages },
  );
}

if (args.includes("--json")) {
  console.log(JSON.stringify(run, null, 2));
  process.exit(0);
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;
const show = (metric, value) =>
  metric === "inventedNames" ? String(value) : pct(value);
const metrics = Object.keys(TARGETS);
console.log(
  translator === "model"
    ? `Tier ${run.tier}, model translator\n`
    : `Tier ${run.tier}, oracle translator, perturbation: ${perturb}\n`,
);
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
for (const s of run.skipped || [])
  console.log(`skipped ${s.id} (${s.language}): ${s.reason}`);
for (const s of run.scripts)
  if (s.detail?.error)
    console.log(`failed ${s.id} (${s.language}): ${s.detail.error}`);
if (run.usage)
  console.log(
    `\nModel calls: ${run.usage.calls}, prompt tokens: ${run.usage.prompt}, completion tokens: ${run.usage.completion}`,
  );
const target = (t) => (t.max !== undefined ? `≤ ${t.max}` : `≥ ${pct(t.min)}`);
console.log(
  `\nTargets: ${metrics.map((m) => `${m} ${target(TARGETS[m])}`).join(", ")}. * misses its target.`,
);
