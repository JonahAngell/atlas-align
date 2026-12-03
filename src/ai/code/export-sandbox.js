/**
 * Runs ATLAS's own T-SQL and pandas export on the server for any audit.
 *
 * The export builders in js/12b-code-export.js read state.audit and a few
 * browser helpers. Loading them into a node:vm context with state.audit set,
 * and small stand-ins for those helpers, gives the exact text the browser's
 * "Export code" writes, without changing the browser code.
 *
 * Used for the round trip (translated steps → code → compare with the
 * original) and to build the G1 gold set.
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), "utf8");

function scriptList() {
  const engine = JSON.parse(read("js/step-types/engine-manifest.json"));
  return [
    "js/07-phrase-catalog.js",
    "js/02-hierarchy.js",
    "js/02-logic-rendering.js",
    "js/02b-developer-formulas.js",
    ...engine.scripts,
    "js/step-types/definitions.generated.js",
    "js/13-step-type-library.js",
    "js/13a-step-type-runtime.js",
    "js/12b-code-export.js",
  ];
}

let compiled = null;

/** The scripts, compiled once per process. */
function scripts() {
  if (!compiled) {
    compiled = {
      list: scriptList().map(
        (file) => new vm.Script(read(file), { filename: file }),
      ),
      catalog: new vm.Script(
        `phraseCatalog = ${read("catalogs/logic_phrase_catalog.json")};`,
        { filename: "catalogs/logic_phrase_catalog.json" },
      ),
    };
  }
  return compiled;
}

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const noDocument = {
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
};

function helpers(audit) {
  const sources = audit.sources || [];
  return {
    sourceAliasFor: (source) =>
      sources.find((item) => item.name === source || item.alias === source)
        ?.alias || String(source || ""),
    fieldsForSource: (source) =>
      (audit.fields || [])
        .filter(
          (field) =>
            !source ||
            field.sourceKey === source ||
            field.sourceFile === source ||
            field.sourceAlias === source,
        )
        .map((field, index) => ({
          order: index + 1,
          fieldName: field.rawFieldName || field.name,
          vanityLabel: field.name,
          label: field.name,
          ...field,
        })),
  };
}

const asText = (value) =>
  typeof value === "string" ? value : String(value?.text ?? "");

/**
 * { sql, python, stepNumbers } for the audit, as ATLAS's export writes them.
 * The audit is copied, so the caller's object is never changed. `today`
 * fixes the export date in the header, for fixtures.
 */
/** A node:vm context with ATLAS's step type runtime and state.audit set. */
function auditContext(audit, today) {
  const copy = structuredClone(audit || {});
  let counter = 0;
  const context = vm.createContext({
    state: { audit: copy },
    console: quiet,
    document: noDocument,
    uid: (prefix = "id") => `${prefix}_${++counter}`,
    today: () => today || new Date().toISOString().slice(0, 10),
    atlasDisplayDocument: () => null,
  });
  const { list, catalog } = scripts();
  for (const script of list) script.runInContext(context);
  catalog.runInContext(context);
  Object.assign(context, helpers(copy));
  return context;
}

export function exportAuditCode(
  audit,
  { timeoutMs = 5000, today = null } = {},
) {
  const context = auditContext(audit, today);
  const entries = JSON.parse(
    vm.runInContext(
      "JSON.stringify(hierarchicalStepEntries({ includeDisabled: false }).map((e) => [e.number, e.step.id]))",
      context,
      { timeout: timeoutMs },
    ),
  );
  return {
    sql: asText(
      vm.runInContext("buildAuditSqlScript()", context, { timeout: timeoutMs }),
    ),
    python: asText(
      vm.runInContext("buildAuditPythonScript()", context, {
        timeout: timeoutMs,
      }),
    ),
    // "2.1" → step id, numbered the way the export's "Step 2.1" comments are.
    // Object keys like "1" and "2" sort before "1.1", so use stepOrder for
    // the tree's order.
    stepNumbers: Object.fromEntries(entries),
    // Step ids depth first: each step, then its THEN and ELSE steps.
    stepOrder: entries.map(([, id]) => id),
  };
}

/**
 * Runs the step type runtime on each step of `audit`: its English, its
 * Developer Logic formulas and its definition's validation issues. Returns
 * { [stepId]: { english, formulas, issues } or { error } }. Used to check
 * translated steps before anyone sees them (plan §3.5).
 */
export function renderAuditSteps(audit, { timeoutMs = 5000 } = {}) {
  const context = auditContext(audit, null);
  return JSON.parse(
    vm.runInContext(
      `JSON.stringify(Object.fromEntries(state.audit.steps.map((step) => {
        try {
          const runtime = ATLASStepTypeRuntime;
          if (!runtime.definitionFor(step))
            return [step.id, { error: "No step type definition." }];
          const formulas = runtime.formulas(step);
          return [step.id, {
            english: String(runtime.english(step) ?? ""),
            formulas: formulas ? { sql: String(formulas.sql ?? ""), python: String(formulas.python ?? "") } : null,
            issues: runtime.validate(step) || [],
          }];
        } catch (error) {
          return [step.id, { error: String(error?.message || error) }];
        }
      })))`,
      context,
      { timeout: timeoutMs },
    ),
  );
}
