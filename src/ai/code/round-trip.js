/**
 * The round trip (plan §3.6): export the translated steps with ATLAS's own
 * code export, read the result with the same facts lexer, and compare its
 * signature with the original code's. Every difference becomes a note on the
 * nearest step.
 *
 * Nothing is stored: the exported code lives only for this call.
 */
import { exportAuditCode } from "./export-sandbox.js";
import { sqlFacts } from "./facts/sql.js";
import { pythonFacts } from "./facts/python.js";
import { CATEGORIES, codeSignature, compareSignatures } from "./signature.js";

const LABELS = {
  sources: "source",
  joins: "join",
  filters: "filter",
  assigned: "new or changed column",
  rules: "column rule",
  dedupes: "duplicate removal",
  sorts: "sort",
  unions: "union",
};

// "-- Step 2.1: …", and for skipped steps "-- TODO (skipped) Step 2.1: …".
const STEP_HEADER =
  /^\s*(?:--|#)\s*(?:TODO \([^)]*\)\s+)?Step\s+(\d+(?:\.\d+)*)\b/;

/** Line → step id for exported code, from its "Step 2.1" comments. */
function exportedLineSteps(code, stepNumbers) {
  const byLine = [];
  let current = null;
  String(code)
    .split("\n")
    .forEach((text, index) => {
      const match = STEP_HEADER.exec(text);
      if (match) current = stepNumbers[match[1]] ?? current;
      byLine[index + 1] = current;
    });
  return (line) => byLine[line] ?? null;
}

/**
 * Each step's lines in exported code: { [stepId]: [{ from, to }] }, from its
 * "Step 2.1" comment to the line before the next one.
 */
export function exportedStepSpans(code, stepNumbers, file = null) {
  const lineOf = exportedLineSteps(code, stepNumbers);
  const lines = String(code).split("\n").length;
  const spans = {};
  for (let line = 1; line <= lines; line += 1) {
    const stepId = lineOf(line);
    if (!stepId) continue;
    const list = (spans[stepId] ||= []);
    const last = list.at(-1);
    if (last && last.to === line - 1) last.to = line;
    else list.push({ file, from: line, to: line });
  }
  return spans;
}

/**
 * Line → step id for the original code, from each step's spans. The
 * tightest span holding the line wins; otherwise the last step starting
 * before it.
 */
function originalLineSteps(stepSpans, file) {
  const spans = Object.entries(stepSpans || {}).flatMap(([stepId, list]) =>
    (list || [])
      .filter((span) => !file || !span.file || span.file === file)
      .map((span) => ({ stepId, from: span.from, to: span.to ?? span.from })),
  );
  return (line) => {
    if (!line) return null;
    const holding = spans
      .filter((s) => s.from <= line && line <= s.to)
      .sort((a, b) => a.to - a.from - (b.to - b.from));
    if (holding.length) return holding[0].stepId;
    const before = spans
      .filter((s) => s.from <= line)
      .sort((a, b) => b.from - a.from);
    return before[0]?.stepId ?? null;
  };
}

function describe(category, item) {
  const label = LABELS[category];
  switch (category) {
    case "filters":
      return `${label} "${item.column} ${item.op}${item.value ? ` ${item.value}` : ""}"`;
    case "joins":
      return `${item.type} ${label} on ${item.keys.join(", ") || "no keys"}`;
    case "rules":
      return `${label} "${item.target}" when "${item.column} ${item.op}${item.value ? ` ${item.value}` : ""}"`;
    case "assigned":
      return `${label} "${item.column}"`;
    case "dedupes":
      return `${label} on ${item.keys.join(", ")}${item.keep === "none" ? " (drop every copy)" : ""}`;
    case "sorts":
      return `${label} by ${item.columns.join(", ")}`;
    case "sources":
      return `${label} "${item.name}"`;
    default:
      return label;
  }
}

export const factsFor = (language, code) =>
  language === "sql" ? sqlFacts(code) : pythonFacts(code);

/**
 * Compares original code with the export of `audit`.
 *
 * - original: { language: "sql" | "python", facts, file? }
 * - audit: the temporary audit built from the translation
 * - stepSpans: { [stepId]: [{ file, from, to }] }, where each step came from
 *
 * Returns { matched, total, headline, notes: { [stepId]: [text] },
 * general: [text], differences }. `general` holds differences no step
 * could be found for.
 */
export function roundTrip({ original, audit, stepSpans = {}, today = null }) {
  const language = original.language;
  const exported = exportAuditCode(audit, { today });
  const code = language === "sql" ? exported.sql : exported.python;
  const sources = audit.sources || [];
  const before = codeSignature(original.facts, { sources });
  const after = codeSignature(factsFor(language, code), { sources });
  const differences = compareSignatures(before, after);

  const fromOriginal = originalLineSteps(stepSpans, original.file);
  const fromExport = exportedLineSteps(code, exported.stepNumbers);
  const notes = {};
  const general = [];
  const add = (stepId, text) => {
    if (stepId) (notes[stepId] ||= []).push(text);
    else general.push(text);
  };
  for (const category of CATEGORIES) {
    const { missing, extra } = differences[category];
    for (const item of missing)
      add(
        category === "sources" ? null : fromOriginal(item.line),
        `The code has a ${describe(category, item)}${item.line ? ` (line ${item.line})` : ""} that the steps don't.`,
      );
    for (const item of extra)
      add(
        category === "sources" ? null : fromExport(item.line),
        `The steps have a ${describe(category, item)} that the code doesn't.`,
      );
  }

  const stepIds = Object.values(exported.stepNumbers);
  const total = stepIds.length;
  const matched = stepIds.filter((id) => !notes[id]).length;
  return {
    matched,
    total,
    headline: `Structural match: ${matched} of ${total} steps.`,
    notes,
    general,
    differences,
  };
}
