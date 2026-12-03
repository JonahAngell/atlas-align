/**
 * Code to Logic eval metrics (plan §8.2), scored for one script:
 *
 * - inventedNames: names the steps use that appear nowhere in the code's
 *   facts or text and that no earlier step creates. Target 0.
 * - coverage: share of the code's working statements inside a step's or an
 *   untranslated item's span. Target 100%.
 * - stepTypeF1: F1 of the step type sequence against the gold audit's, by
 *   longest common subsequence. Target ≥ 90%.
 * - paramsMatch: on the step pairs the LCS lines up, the share of the gold
 *   step's params the translation got exactly. Target ≥ 85%.
 * - roundTrip: share of steps with no round-trip note. Target ≥ 85%.
 */
import { normName } from "../signature.js";
import { STEP_REF_PARAMS, STEP_TYPE_NEEDED } from "../translation.js";

export const TARGETS = Object.freeze({
  inventedNames: { max: 0 },
  coverage: { min: 1 },
  stepTypeF1: { min: 0.9 },
  paramsMatch: { min: 0.85 },
  roundTrip: { min: 0.85 },
});

/** Statement kinds that only set up the script and need no step. */
export const SETUP_KINDS = new Set([
  "import",
  "def",
  "class",
  "return",
  "control",
  "other",
  "output",
  "use",
  "batch",
  "option",
  "declare",
  "constant",
  "alias",
]);

export const NAME_PARAMS = new Set([
  "field_name",
  "left_field",
  "right_field",
  "compare_field_name",
]);
export const CREATED_PARAMS = new Set(["column_name", "output_column"]);

export const parseParam = (value) => {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** Every column name inside a parsed *_json param. */
export function jsonNames(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => jsonNames(v, out));
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      if (/field(name)?$/i.test(key) && typeof inner === "string" && inner)
        out.push(inner);
      else jsonNames(inner, out);
    }
  return out;
}

/**
 * A name is grounded when the facts know it or the code's text holds it
 * (comments included: a model can only have read it there).
 */
export function inventedNames(result, facts, code = "") {
  const text = normName(code);
  const known = new Set(
    [
      ...facts.identifiers.tables,
      ...facts.identifiers.columns,
      ...(facts.datasets || []).map((d) => d.name),
    ].map(normName),
  );
  const invented = [];
  const check = (name, where) => {
    const plain = normName(name);
    if (!plain || known.has(plain) || text.includes(plain)) return;
    invented.push({ name, where });
  };
  for (const source of result.sources || [])
    check(source.codeName, `source ${source.ref}`);
  for (const step of result.steps || []) {
    if (step.step_type === STEP_TYPE_NEEDED) continue;
    const params = step.params || {};
    for (const [key, value] of Object.entries(params)) {
      if (NAME_PARAMS.has(key)) check(value, `step ${step.ref} ${key}`);
      else if (key.endsWith("_json"))
        for (const name of jsonNames(parseParam(value)))
          check(name, `step ${step.ref} ${key}`);
    }
    // What a step creates is known to the steps after it.
    for (const key of CREATED_PARAMS)
      if (params[key]) known.add(normName(params[key]));
  }
  return invented;
}

export function coverage(result, facts, file = "f1") {
  const spans = [
    ...(result.steps || []).flatMap((s) => s.spans || []),
    ...(result.untranslated || []).flatMap((u) => u.spans || []),
  ].filter((span) => !span.file || span.file === file);
  const working = facts.statements.filter(
    (st) => !SETUP_KINDS.has(st.kind) && st.kind !== "unknown",
  );
  const covered = working.filter((st) =>
    spans.some(
      (span) =>
        (span.cell ?? 1) === (st.cell ?? 1) &&
        span.from <= st.line &&
        st.line <= (span.to ?? span.from),
    ),
  );
  return {
    value: working.length ? covered.length / working.length : 1,
    uncovered: working
      .filter((st) => !covered.includes(st))
      .map((st) => ({ line: st.line, cell: st.cell ?? 1, kind: st.kind })),
  };
}

/** Index pairs [i, j] of a longest common subsequence of a and b. */
function lcs(a, b, same) {
  const table = Array.from({ length: a.length + 1 }, () =>
    new Array(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      table[i][j] = same(a[i], b[j])
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;)
    if (same(a[i], b[j])) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  return pairs;
}

const IGNORED_PARAMS = new Set(STEP_REF_PARAMS);

/** A param value in comparable form: JSON parsed, ids dropped. */
function canonical(value) {
  const parsed = parseParam(value);
  const strip = (v) =>
    Array.isArray(v)
      ? v.map(strip)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([k]) => k !== "id")
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, inner]) => [k, strip(inner)]),
          )
        : typeof v === "string"
          ? v.trim()
          : v;
  return JSON.stringify(strip(parsed));
}

/**
 * Step type F1 and params match against the gold steps (depth first, the
 * export's order).
 */
export function stepScores(result, goldSteps) {
  const got = (result.steps || []).filter(
    (s) => s.step_type !== STEP_TYPE_NEEDED,
  );
  const pairs = lcs(got, goldSteps, (a, b) => a.step_type === b.step_type);
  const precision = got.length ? pairs.length / got.length : 0;
  const recall = goldSteps.length ? pairs.length / goldSteps.length : 1;
  const f1 =
    precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  const perPair = pairs.map(([i, j]) => {
    const gold = goldSteps[j].params || {};
    const keys = Object.keys(gold).filter(
      (k) => !IGNORED_PARAMS.has(k) && gold[k] !== "" && gold[k] != null,
    );
    if (!keys.length) return 1;
    const mine = got[i].params || {};
    return (
      keys.filter((k) => canonical(mine[k]) === canonical(gold[k])).length /
      keys.length
    );
  });
  return {
    stepTypeF1: f1,
    paramsMatch: perPair.length
      ? perPair.reduce((a, b) => a + b, 0) / perPair.length
      : 0,
    matchedSteps: pairs.length,
  };
}

/** Whether each metric meets its target. */
export function meetsTargets(scores) {
  return Object.fromEntries(
    Object.entries(TARGETS).map(([metric, target]) => {
      const value = scores[metric];
      return [
        metric,
        target.max !== undefined ? value <= target.max : value >= target.min,
      ];
    }),
  );
}
