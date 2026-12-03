/**
 * A fake translator for the eval harness: it builds the TranslationResult a
 * perfect model would return for a gold script, straight from the gold
 * audit. Perturbed modes make it wrong in one known way, so every metric can
 * be shown to notice.
 *
 * Never used outside tests and tools/ai-eval.mjs.
 */
import { exportAuditCode } from "../export-sandbox.js";
import { exportedStepSpans, factsFor } from "../round-trip.js";
import { SETUP_KINDS } from "./metrics.js";
import { STEP_REF_PARAMS } from "../translation.js";

export const PERTURBATIONS = Object.freeze([
  "none",
  "drop_step",
  "wrong_type",
  "invent_name",
  "change_value",
]);

/** The gold audit's steps, depth first, the way the export numbers them. */
function orderedSteps(audit, stepNumbers) {
  const byId = new Map((audit.steps || []).map((s) => [s.id, s]));
  return Object.values(stepNumbers)
    .map((id) => byId.get(id))
    .filter(Boolean);
}

/** Step ids in params become refs, the way a model would write them. */
function withRefs(params, refs) {
  const out = structuredClone(params || {});
  for (const key of STEP_REF_PARAMS)
    if (refs.has(out[key])) out[key] = refs.get(out[key]);
  return out;
}

export function oracleTranslate(
  gold,
  { language, perturb = "none", today = null, file = "f1" } = {},
) {
  const exported = exportAuditCode(gold, { today });
  const code = language === "sql" ? exported.sql : exported.python;
  const spans = exportedStepSpans(code, exported.stepNumbers, file);
  const refs = new Map();
  const steps = orderedSteps(gold, exported.stepNumbers).map((step, i) => {
    refs.set(step.id, `s${i + 1}`);
    return step;
  });
  const fieldsBySource = new Map();
  for (const field of gold.fields || []) {
    const key = field.sourceKey || field.sourceFile;
    if (!fieldsBySource.has(key)) fieldsBySource.set(key, []);
    fieldsBySource.get(key).push(field.rawFieldName || field.name);
  }
  const result = {
    summary: gold.name || "",
    // Only sources the code names: the gold audit can list unused ones.
    sources: (gold.sources || [])
      .filter((source) =>
        [source.alias, source.name].some(
          (n) => n && code.toLowerCase().includes(String(n).toLowerCase()),
        ),
      )
      .map((source, i) => ({
        ref: `src${i + 1}`,
        codeName: source.alias || source.name,
        origin: { kind: "table", name: source.name },
        fields: fieldsBySource.get(source.sourceKey || source.name) || [],
        libraryHint: null,
      })),
    steps: steps.map((step) => ({
      ref: refs.get(step.id),
      parentRef: step.parentId ? (refs.get(step.parentId) ?? null) : null,
      branch: step.branchType || "root",
      step_type: step.step_type,
      title: step.title || "",
      params: withRefs(step.params, refs),
      spans: spans[step.id] || [],
      confidence: "high",
      note: "",
    })),
    untranslated: untranslatedOutside(factsFor(language, code), spans, file),
    discrepancies: [],
    questions: [],
  };
  return perturbResult(result, perturb);
}

/**
 * Working statements outside every step's lines: the export's file reading
 * and writing helpers. A good translation lists them as untranslated "io".
 */
function untranslatedOutside(facts, spans, file) {
  const inSteps = Object.values(spans).flat();
  const lines = facts.statements
    .filter((st) => !SETUP_KINDS.has(st.kind) && st.kind !== "unknown")
    .filter((st) => !inSteps.some((s) => s.from <= st.line && st.line <= s.to))
    .map((st) => st.line);
  if (!lines.length) return [];
  const groups = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (last && line - last.to <= 3) last.to = line;
    else groups.push({ file, cell: 1, from: line, to: line });
  }
  return [
    {
      spans: groups,
      kind: "io",
      reason:
        "Reads source files and writes the results. ATLAS loads sources and writes results itself.",
      suggestion: "ignore",
    },
  ];
}

/** One known mistake, on the first step it applies to. */
export function perturbResult(result, perturb) {
  const out = structuredClone(result);
  const leaf = (s) => !out.steps.some((o) => o.parentRef === s.ref);
  if (perturb === "drop_step") {
    const index = out.steps.findIndex(
      (s) => leaf(s) && s.step_type !== "reference_source",
    );
    if (index >= 0) out.steps.splice(index, 1);
  } else if (perturb === "wrong_type") {
    const step = out.steps.find((s) => s.step_type === "join");
    if (step) step.step_type = "union_sources";
  } else if (perturb === "invent_name") {
    const step = out.steps.find((s) => s.params.conditions_json);
    if (step)
      step.params.conditions_json = step.params.conditions_json.replace(
        /"fieldName":"[^"]+"/,
        '"fieldName":"Invented Column"',
      );
  } else if (perturb === "change_value") {
    const step = out.steps.find((s) =>
      /"compareValue":"[^"]+"/.test(s.params.conditions_json || ""),
    );
    if (step)
      step.params.conditions_json = step.params.conditions_json.replace(
        /"compareValue":"[^"]+"/,
        '"compareValue":"Changed Value"',
      );
  }
  return out;
}
