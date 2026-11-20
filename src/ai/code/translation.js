/**
 * The TranslationResult (plan §3.4) and the temporary audit built from it.
 *
 * A TranslationResult is what the model returns: sources, steps with their
 * params and code spans, untranslated spans, discrepancies and questions.
 * resultToAudit turns it into an audit ATLAS can export, for the round trip
 * and the eval harness. The temporary audit is never saved.
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";

export const STEP_TYPE_NEEDED = "step_type_needed";

export const UNTRANSLATED_KINDS = Object.freeze([
  "io",
  "plot",
  "export",
  "helper",
  "dynamic_sql",
  "unknown",
]);

let definitions = null;

/** step_type → { legacyType, fields } from the bundled definitions. */
export function stepTypeDefinitions() {
  if (!definitions) {
    const context = vm.createContext({});
    vm.runInContext(
      readFileSync(
        new URL(
          "../../../js/step-types/definitions.generated.js",
          import.meta.url,
        ),
        "utf8",
      ),
      context,
    );
    const list = Object.values(context.ATLASStepTypes.bundled.definitions);
    definitions = new Map(
      list
        .filter((d) => d.kind !== "action")
        .map((d) => [
          d.id,
          {
            id: d.id,
            status: d.status,
            legacyType: d.legacyType,
            params: d.fields.map((f) => f.param).filter(Boolean),
          },
        ]),
    );
  }
  return definitions;
}

/** Params that name another step. In a TranslationResult they hold its ref. */
export const STEP_REF_PARAMS = Object.freeze([
  "parent_if_step_id",
  "inverse_of_step_id",
  "source_reference_id",
  "right_source_reference_id",
]);

export const stepId = (ref) => `step::${ref}`;
const sourceId = (ref) => `source::${ref}`;

/** The source a step's params name, for the audit step's `source`. */
const stepSource = (params) =>
  params.source_file ||
  params.left_source ||
  params.union_left_source ||
  params.source_alias ||
  "";

const stepField = (params) =>
  params.field_name || params.column_name || params.output_column || "";

/**
 * { audit, stepSpans } for a TranslationResult. Steps keep the result's
 * order; parentRef and branch give the tree. A step_type_needed placeholder
 * stays in the audit (as a disabled step) so its notes can be shown, but
 * isn't exported.
 */
export function resultToAudit(result, { name = "Imported code" } = {}) {
  const types = stepTypeDefinitions();
  const sources = (result.sources || []).map((source) => ({
    id: sourceId(source.ref),
    name: source.origin?.name || source.codeName,
    alias: source.codeName,
    sourceKey: source.origin?.name || source.codeName,
    sourceFile: source.origin?.name || source.codeName,
  }));
  const fields = (result.sources || []).flatMap((source, s) =>
    (source.fields || []).map((field, i) => ({
      id: `field::${source.ref}::${i + 1}`,
      name: field,
      rawFieldName: field,
      sourceKey: sources[s].sourceKey,
      sourceFile: sources[s].sourceFile,
      sourceAlias: sources[s].alias,
    })),
  );
  const stepSpans = {};
  const refs = new Set((result.steps || []).map((step) => step.ref));
  const steps = (result.steps || []).map((step, index) => {
    const params = { ...(step.params || {}) };
    for (const key of STEP_REF_PARAMS)
      if (refs.has(params[key])) params[key] = stepId(params[key]);
    if (
      step.conditions_json !== undefined &&
      params.conditions_json === undefined
    )
      params.conditions_json =
        typeof step.conditions_json === "string"
          ? step.conditions_json
          : JSON.stringify(step.conditions_json);
    const placeholder = step.step_type === STEP_TYPE_NEEDED;
    const id = stepId(step.ref);
    stepSpans[id] = (step.spans || []).map((span) => ({ ...span }));
    return {
      id,
      enabled: !placeholder,
      parentId: step.parentRef ? stepId(step.parentRef) : null,
      branchType: step.branch || "root",
      sortOrder: index + 1,
      title: step.title || "",
      type: placeholder ? "transform" : types.get(step.step_type)?.legacyType,
      step_type: step.step_type,
      source: stepSource(params),
      field: stepField(params),
      params,
      ...(params.inverse_of_step_id
        ? { inverseOfStepId: params.inverse_of_step_id }
        : {}),
      metadata: {
        codeImport: {
          confidence: step.confidence ?? null,
          note: step.note || "",
        },
      },
    };
  });
  return {
    audit: {
      schemaVersion: 1,
      id: "code-import-preview",
      name,
      sources,
      fields,
      steps,
      metadata: {},
    },
    stepSpans,
  };
}
