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

/**
 * Every script in a tier folder (manifest.json), both dialects. Returns
 * { scripts: [{ id, language, scores, meets, detail }], overall }, where
 * overall averages each metric (invented names are summed).
 */
export async function evaluateTier(folder, translate, { languages } = {}) {
  const dir = folder instanceof URL ? folder : new URL(`file://${folder}/`);
  const read = (file) => readFileSync(new URL(file, dir), "utf8");
  const manifest = JSON.parse(read("manifest.json"));
  const scripts = [];
  for (const entry of manifest.scripts)
    for (const language of languages || ["sql", "python"]) {
      const file = language === "sql" ? entry.sql : entry.python;
      if (!file) continue;
      const scored = await evaluateScript({
        code: read(file),
        language,
        gold: JSON.parse(read(entry.expected)),
        translate,
        today: manifest.exportDate ?? null,
      });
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
    overall,
    meets: meetsTargets(overall),
  };
}
