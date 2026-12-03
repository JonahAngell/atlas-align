/**
 * Server checks on a TranslationResult before anyone sees it (plan §3.5):
 * shape, step type, grounding, spans, structure, coverage, render, unmask.
 *
 * checkShape finds errors the model must fix (the caller retries once with
 * them, then gives up). validateTranslation fixes or holds everything else:
 * a held step is shown with "Needs edit" and its reasons. Names are never
 * invented here: an unknown name is blanked, and its step held.
 */
import { renderAuditSteps } from "./export-sandbox.js";
import {
  CREATED_PARAMS,
  NAME_PARAMS,
  coverage,
  parseParam,
} from "./eval/metrics.js";
import { normName } from "./signature.js";
import { unmask } from "./scan.js";
import {
  STEP_REF_PARAMS,
  STEP_TYPE_NEEDED,
  UNTRANSLATED_KINDS,
  resultToAudit,
  stepId,
  stepTypeDefinitions,
} from "./translation.js";

export const LIMITS = Object.freeze({
  summary: 600,
  title: 80,
  note: 300,
  reason: 300,
  comment: 200,
  code: 200,
  question: 300,
  suggestedAnswer: 200,
  steps: 500,
});

const TOP_KEYS = new Set([
  "summary",
  "sources",
  "steps",
  "untranslated",
  "discrepancies",
  "questions",
]);
const BRANCHES = new Set(["then", "else", "root", null, undefined]);
const CONFIDENCE = new Set(["high", "medium", "low"]);
const SUGGESTIONS = new Set(["manual_step", "ignore"]);
const SOURCE_PARAMS = new Set([
  "source_file",
  "source_alias",
  "left_source",
  "left_alias",
  "right_source",
  "right_alias",
  "union_left_source",
  "union_right_source",
]);
const PSEUDO_SOURCES = [
  "Calculated Field",
  "Created Columns",
  "Created Column",
];
/** Validation rules that only describe the step type, not a problem in it. */
const INFORMATIONAL_RULES = new Set(["code_step_type_needed"]);

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string";

/** Errors the model has to fix: [{ path, message }]. Empty when the shape is good. */
export function checkShape(result) {
  const errors = [];
  const error = (path, message) => errors.push({ path, message });
  const capped = (value, path, max) => {
    if (value === undefined || value === null) return;
    if (!isText(value)) error(path, "must be text");
    else if (value.length > max)
      error(path, `must be ${max} characters or fewer`);
  };
  const list = (value, path) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      error(path, "must be a list");
      return [];
    }
    return value;
  };
  if (!isObject(result)) {
    error("", "must be one JSON object");
    return errors;
  }
  for (const key of Object.keys(result))
    if (!TOP_KEYS.has(key)) error(`/${key}`, "is not a TranslationResult key");
  capped(result.summary, "/summary", LIMITS.summary);
  if (!Array.isArray(result.steps)) error("/steps", "must be a list");
  if (!Array.isArray(result.sources)) error("/sources", "must be a list");

  const sourceRefs = new Set();
  list(result.sources, "/sources").forEach((source, i) => {
    const at = `/sources/${i}`;
    if (!isObject(source)) return error(at, "must be an object");
    if (!isText(source.ref) || !source.ref) error(`${at}/ref`, "is required");
    else if (sourceRefs.has(source.ref)) error(`${at}/ref`, "is used twice");
    else sourceRefs.add(source.ref);
    if (!isText(source.codeName) || !source.codeName)
      error(`${at}/codeName`, "is required");
    if (source.fields !== undefined && !Array.isArray(source.fields))
      error(`${at}/fields`, "must be a list");
  });

  const steps = list(result.steps, "/steps");
  if (steps.length > LIMITS.steps)
    error("/steps", `must hold ${LIMITS.steps} steps or fewer`);
  const refs = new Set();
  steps.forEach((step, i) => {
    const at = `/steps/${i}`;
    if (!isObject(step)) return error(at, "must be an object");
    if (!isText(step.ref) || !step.ref) error(`${at}/ref`, "is required");
    else if (refs.has(step.ref)) error(`${at}/ref`, "is used twice");
    else refs.add(step.ref);
    if (!isText(step.step_type) || !step.step_type)
      error(`${at}/step_type`, "is required");
    if (step.params !== undefined && !isObject(step.params))
      error(`${at}/params`, "must be an object");
    if (!BRANCHES.has(step.branch))
      error(`${at}/branch`, 'must be "then", "else" or null');
    if (step.confidence !== undefined && !CONFIDENCE.has(step.confidence))
      error(`${at}/confidence`, 'must be "high", "medium" or "low"');
    if (step.spans !== undefined && !Array.isArray(step.spans))
      error(`${at}/spans`, "must be a list");
    capped(step.title, `${at}/title`, LIMITS.title);
    capped(step.note, `${at}/note`, LIMITS.note);
  });

  list(result.untranslated, "/untranslated").forEach((item, i) => {
    const at = `/untranslated/${i}`;
    if (!isObject(item)) return error(at, "must be an object");
    if (!UNTRANSLATED_KINDS.includes(item.kind))
      error(`${at}/kind`, `must be one of ${UNTRANSLATED_KINDS.join(", ")}`);
    if (item.suggestion !== undefined && !SUGGESTIONS.has(item.suggestion))
      error(`${at}/suggestion`, 'must be "manual_step" or "ignore"');
    capped(item.reason, `${at}/reason`, LIMITS.reason);
  });
  list(result.discrepancies, "/discrepancies").forEach((item, i) => {
    const at = `/discrepancies/${i}`;
    if (!isObject(item)) return error(at, "must be an object");
    capped(item.comment, `${at}/comment`, LIMITS.comment);
    capped(item.code, `${at}/code`, LIMITS.code);
  });
  list(result.questions, "/questions").forEach((item, i) => {
    const at = `/questions/${i}`;
    if (!isObject(item)) return error(at, "must be an object");
    if (!isText(item.text) || !item.text) error(`${at}/text`, "is required");
    capped(item.text, `${at}/text`, LIMITS.question);
    capped(
      item.suggestedAnswer,
      `${at}/suggestedAnswer`,
      LIMITS.suggestedAnswer,
    );
  });
  return errors;
}

/** Every column name key in a parsed *_json value, blanked when it's in `bad`. */
function blankNames(value, bad) {
  if (Array.isArray(value)) return value.map((v) => blankNames(v, bad));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      /field(name)?$/i.test(key) && isText(inner) && bad.has(normName(inner))
        ? ""
        : blankNames(inner, bad),
    ]),
  );
}

function jsonFieldNames(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => jsonFieldNames(v, out));
  else if (isObject(value))
    for (const [key, inner] of Object.entries(value)) {
      if (/field(name)?$/i.test(key) && isText(inner) && inner) out.push(inner);
      else jsonFieldNames(inner, out);
    }
  return out;
}

/** The ingested files' code text, lower-cased, for grounding. */
const codeText = (ingested) =>
  normName(
    (ingested.files || [])
      .flatMap((file) => file.cells.flatMap((cell) => cell.lines))
      .join("\n"),
  );

/**
 * Checks and repairs a TranslationResult whose shape passed checkShape.
 *
 * - ingested: ingestCode output (masked as sent to the model)
 * - facts: codeFacts output for the same files
 * - library: names of selected library sources and their fields
 * - masks: the Map maskCode returned, to restore ⟨L#⟩ values at the end
 *
 * Returns { result, held: { [ref]: [reason] }, uncovered: [{ file, cell,
 * line, kind }], droppedSpans }. `result` is a repaired copy.
 */
export function validateTranslation(
  input,
  { ingested, facts, library = [], masks = null } = {},
) {
  const result = structuredClone(input);
  result.sources ||= [];
  result.untranslated ||= [];
  result.discrepancies ||= [];
  result.questions ||= [];
  const held = {};
  const hold = (ref, reason) => {
    const reasons = (held[ref] ||= []);
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const types = stepTypeDefinitions();

  // Spans: drop the ones outside the ingested files.
  const files = new Map((ingested?.files || []).map((f) => [f.id, f]));
  const spanOk = (span) => {
    // A span without a file means the only file; a named file must exist.
    const only = files.size === 1 ? [...files.values()][0] : null;
    const file = span?.file ? files.get(span.file) : only;
    const cell = file?.cells.find((c) => c.index === (span.cell ?? 1));
    const to = span?.to ?? span?.from;
    return (
      Boolean(cell) &&
      Number.isInteger(span.from) &&
      Number.isInteger(to) &&
      span.from >= 1 &&
      span.from <= to &&
      to <= cell.lines.length
    );
  };
  let droppedSpans = 0;
  const keepSpans = (spans) => {
    const kept = (spans || []).filter(spanOk);
    droppedSpans += (spans || []).length - kept.length;
    return kept;
  };
  for (const item of [
    ...result.untranslated,
    ...result.discrepancies,
    ...result.questions,
  ])
    item.spans = keepSpans(item.spans);

  // Grounding: names must come from the code, a library source, or an
  // earlier step that creates them.
  const text = codeText(ingested || {});
  const known = new Set(
    [
      ...(facts?.files || []).flatMap((f) => [
        ...f.facts.identifiers.tables,
        ...f.facts.identifiers.columns,
        ...(f.facts.datasets || []).map((d) => d.name),
      ]),
      ...library,
      // ATLAS's own names for columns its steps create.
      ...PSEUDO_SOURCES,
    ].map(normName),
  );
  const grounded = (name) =>
    !name || known.has(normName(name)) || text.includes(normName(name));
  const sourceNames = new Set();
  for (const source of result.sources) {
    for (const n of [source.codeName, source.origin?.name])
      if (n) sourceNames.add(normName(n));
    source.fields = (source.fields || []).filter(grounded);
  }

  const allRefs = new Set(result.steps.map((step) => step.ref));
  const refs = new Set();
  const byRef = new Map();
  let hasData = false;
  for (const step of result.steps) {
    step.params = isObject(step.params) ? step.params : {};
    if (
      step.conditions_json !== undefined &&
      step.params.conditions_json === undefined
    )
      step.params.conditions_json = isText(step.conditions_json)
        ? step.conditions_json
        : JSON.stringify(step.conditions_json);
    delete step.conditions_json;
    if (step.branch === "root") step.branch = null;
    const params = step.params;

    // Step type
    const type = types.get(step.step_type);
    if (!type) {
      hold(step.ref, `"${step.step_type}" isn't a step type in ATLAS.`);
    }

    // Spans
    step.spans = keepSpans(step.spans);
    if (!step.spans.length)
      hold(step.ref, "No code lines are linked to this step.");

    // Grounding
    if (step.step_type !== STEP_TYPE_NEEDED) {
      const bad = new Set();
      for (const [key, value] of Object.entries(params)) {
        if (NAME_PARAMS.has(key) && isText(value) && !grounded(value)) {
          bad.add(normName(value));
          params[key] = "";
        } else if (SOURCE_PARAMS.has(key) && isText(value) && value) {
          if (!sourceNames.has(normName(value)) && !grounded(value)) {
            bad.add(normName(value));
            params[key] = "";
          }
        } else if (key.endsWith("_json")) {
          const parsed = parseParam(value);
          const names = jsonFieldNames(parsed).filter((n) => !grounded(n));
          if (names.length) {
            names.forEach((n) => bad.add(normName(n)));
            params[key] = JSON.stringify(blankNames(parsed, bad));
          }
        }
      }
      for (const name of bad)
        hold(
          step.ref,
          `"${name}" isn't in the code, so it was cleared. Choose the right column.`,
        );
      for (const key of CREATED_PARAMS)
        if (isText(params[key]) && params[key])
          known.add(normName(params[key]));
    }

    // Structure
    if (step.parentRef && !refs.has(step.parentRef))
      hold(step.ref, "Its parent step is missing or comes after it.");
    if (!step.parentRef && step.branch)
      hold(
        step.ref,
        `A ${step.branch.toUpperCase()} step needs a parent step.`,
      );
    if (step.step_type === "else") {
      const ifRef = params.parent_if_step_id;
      const ifStep = byRef.get(ifRef);
      if (!ifStep || ifStep.step_type !== "if_then")
        hold(
          step.ref,
          "An ELSE step must follow the IF / THEN step it belongs to.",
        );
      else if ((ifStep.parentRef ?? null) !== (step.parentRef ?? null))
        hold(
          step.ref,
          "An ELSE step must sit at the same level as its IF / THEN step.",
        );
    }
    for (const key of STEP_REF_PARAMS)
      if (allRefs.has(params[key]) && !refs.has(params[key]))
        hold(step.ref, "It points at a step that comes after it.");
    const startsData = ["reference_source", "join", "union_sources"].includes(
      step.step_type,
    );
    if (!hasData && !startsData && step.step_type !== STEP_TYPE_NEEDED)
      hold(
        step.ref,
        "Data must start with a source or a join before this step.",
      );
    if (startsData) hasData = true;
    refs.add(step.ref);
    byRef.set(step.ref, step);
  }

  // Render: English, formulas and the definition's own checks.
  const { audit } = resultToAudit(result);
  const rendered = renderAuditSteps(audit);
  for (const step of result.steps) {
    if (!types.has(step.step_type)) continue;
    const out = rendered[stepId(step.ref)];
    if (!out || out.error)
      hold(
        step.ref,
        `The step couldn't be shown: ${out?.error || "unknown error"}.`,
      );
    else {
      if (!out.english.trim()) hold(step.ref, "The step has no English.");
      for (const issue of out.issues)
        if (!INFORMATIONAL_RULES.has(issue.id))
          hold(step.ref, issue.message || issue.title);
    }
  }

  // Coverage
  const uncovered = (facts?.files || []).flatMap((file) =>
    coverage(result, file.facts, file.id).uncovered.map((item) => ({
      file: file.id,
      ...item,
    })),
  );

  const out = masks ? restoreMasked(result, masks) : result;
  return { result: out, held, uncovered, droppedSpans };
}

/** Lists statements no step or untranslated item covers as "unknown". */
export function addUncovered(result, uncovered) {
  if (!uncovered.length) return result;
  return {
    ...result,
    untranslated: [
      ...(result.untranslated || []),
      ...uncovered.map((item) => ({
        spans: [
          { file: item.file, cell: item.cell, from: item.line, to: item.line },
        ],
        kind: "unknown",
        reason: "This code wasn't translated or explained. Check what it does.",
        suggestion: "manual_step",
      })),
    ],
  };
}

/** ⟨L#⟩ placeholders back to their values, in what the user will see. */
function restoreMasked(result, masks) {
  return {
    ...result,
    summary: unmask(result.summary, masks),
    sources: unmask(result.sources, masks),
    steps: result.steps.map((step) => ({
      ...step,
      title: unmask(step.title, masks),
      note: unmask(step.note, masks),
      params: unmask(step.params, masks),
    })),
    untranslated: unmask(result.untranslated, masks),
    discrepancies: unmask(result.discrepancies, masks),
    questions: unmask(result.questions, masks),
  };
}
