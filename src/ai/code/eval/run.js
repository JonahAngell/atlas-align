/**
 * Runs a translator over a gold set tier and scores every script (plan
 * §8.2). A translator is ({ code, language, file, gold, today }) →
 * TranslationResult; the oracle in ./oracle.js is one, the model client
 * will be another.
 */
import { readFileSync } from "node:fs";
import { exportAuditCode } from "../export-sandbox.js";
import { factsFor, roundTrip } from "../round-trip.js";
import { resultToAudit } from "../translation.js";
import {
  coverage,
  inventedNames,
  meetsTargets,
  stepScores,
} from "./metrics.js";

/** The gold audit's enabled steps, depth first, as the export numbers them. */
function goldSteps(gold, today) {
  const { stepNumbers } = exportAuditCode(gold, { today });
  const byId = new Map(gold.steps.map((s) => [s.id, s]));
  return Object.values(stepNumbers).map((id) => byId.get(id));
}

export async function evaluateScript({
  code,
  language,
  gold,
  translate,
  today = null,
  file = "f1",
}) {
  const facts = factsFor(language, code);
  const result = await translate({ code, language, file, gold, today });
  const { audit, stepSpans } = resultToAudit(result);
  const trip = roundTrip({
    original: { language, facts, file },
    audit,
    stepSpans,
    today,
  });
  const invented = inventedNames(result, facts, code);
  const covered = coverage(result, facts, file);
  const steps = stepScores(result, goldSteps(gold, today));
  const scores = {
    inventedNames: invented.length,
    coverage: covered.value,
    stepTypeF1: steps.stepTypeF1,
    paramsMatch: steps.paramsMatch,
    roundTrip: trip.total ? trip.matched / trip.total : 1,
  };
  return {
    scores,
    meets: meetsTargets(scores),
    detail: {
      invented,
      uncovered: covered.uncovered,
      headline: trip.headline,
      notes: trip.notes,
      general: trip.general,
    },
  };
}

/** A script the translator failed on scores zero on every metric. */
function failedScript(error) {
  const scores = {
    inventedNames: 0,
    coverage: 0,
    stepTypeF1: 0,
    paramsMatch: 0,
    roundTrip: 0,
  };
  return {
    scores,
    meets: meetsTargets(scores),
    detail: { error: String(error?.message || error) },
  };
}

/**
 * Every script in a tier folder (manifest.json), both dialects. Returns
 * { scripts: [{ id, language, scores, meets, detail }], skipped, overall },
 * where overall averages each metric (invented names are summed).
 *
 * `skip` lists script ids to leave out (few-shot examples). A translator
 * that throws an error named EvalSkip skips that script with its message;
 * any other error is scored as a failed script.
 */
export async function evaluateTier(
  folder,
  translate,
  { languages, skip = [] } = {},
) {
  const dir = folder instanceof URL ? folder : new URL(`file://${folder}/`);
  const read = (file) => readFileSync(new URL(file, dir), "utf8");
  const manifest = JSON.parse(read("manifest.json"));
  const scripts = [];
  const skipped = [];
  for (const entry of manifest.scripts)
    for (const language of languages || ["sql", "python"]) {
      const file = language === "sql" ? entry.sql : entry.python;
      if (!file) continue;
      if (skip.includes(entry.id)) {
        skipped.push({ id: entry.id, language, reason: "few-shot example" });
        continue;
      }
      let scored;
      try {
        scored = await evaluateScript({
          code: read(file),
          language,
          gold: JSON.parse(read(entry.expected)),
          translate,
          today: manifest.exportDate ?? null,
        });
      } catch (error) {
        if (error?.name === "EvalSkip") {
          skipped.push({ id: entry.id, language, reason: error.message });
          continue;
        }
        scored = failedScript(error);
      }
      scripts.push({ id: entry.id, language, ...scored });
    }
  const mean = (metric) =>
    scripts.reduce((sum, s) => sum + s.scores[metric], 0) /
    Math.max(1, scripts.length);
  const overall = {
    inventedNames: scripts.reduce((sum, s) => sum + s.scores.inventedNames, 0),
    coverage: mean("coverage"),
    stepTypeF1: mean("stepTypeF1"),
    paramsMatch: mean("paramsMatch"),
    roundTrip: mean("roundTrip"),
  };
  return {
    tier: manifest.tier,
    scripts,
    skipped,
    overall,
    meets: meetsTargets(overall),
  };
}
