/**
 * Code to Logic translation (plan §3.4–3.6): prompt → gateway → shape check
 * (one retry) → validation → coverage retry (one) → round trip.
 *
 * Source code is never stored or logged (decision C3). The result keeps only
 * file ids and line spans. Callers pass code in and drop it when this returns.
 */
import { AI_STATUS } from "../client.js";
import { aiConfig } from "../config.js";
import { parseJsonObject } from "../json.js";
import { codeFacts } from "./facts/index.js";
import { findSecrets, maskCode, secretMessage } from "./scan.js";
import { fixMessage, translateMessages } from "./prompt.js";
import { roundTrip, factsFor } from "./round-trip.js";
import { renderAuditSteps } from "./export-sandbox.js";
import { resultToAudit, stepId } from "./translation.js";
import { addUncovered, checkShape, validateTranslation } from "./validate.js";

export const TRANSLATE_LIMITS = Object.freeze({
  /** Characters of code one call can take (plan §3.4). */
  perCall: 60000,
  maxTokens: 16000,
  timeoutMs: 120000,
});

export const TRANSLATE_STAGES = Object.freeze([
  "translating",
  "checking",
  "round_trip",
]);

export class TranslateError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "TranslateError";
    this.status = status;
  }
}

const codeChars = (ingested) =>
  ingested.files.reduce(
    (sum, file) =>
      sum +
      file.cells
        .filter((cell) => cell.kind === "code")
        .reduce((n, cell) => n + cell.lines.join("\n").length, 0),
    0,
  );

/**
 * The pre-send summary (plan §3.2): no AI call, no code text in the reply.
 * Takes ingestCode output.
 */
export function scanSummary(ingested) {
  const secrets = findSecrets(ingested);
  const { counts } = maskCode(ingested);
  const facts = codeFacts(ingested);
  const chars = codeChars(ingested);
  return {
    files: ingested.files.map((file, i) => ({
      id: file.id,
      name: file.name,
      language: file.language,
      lines: file.cells
        .filter((cell) => cell.kind === "code")
        .reduce((n, cell) => n + cell.lines.length, 0),
      statements: facts.files[i].facts.statements.length,
      possiblyUnsupported: (facts.files[i].facts.flags || []).length,
    })),
    blocked: secrets.map(({ fileName, cell, line, label }) => ({
      fileName,
      cell,
      line,
      label,
    })),
    blockedMessage: secrets.length ? secretMessage(secrets) : "",
    masked: counts,
    chars,
    tooLarge: chars > TRANSLATE_LIMITS.perCall,
    tooLargeMessage:
      chars > TRANSLATE_LIMITS.perCall
        ? `The code has ${chars.toLocaleString("en-US")} characters, and ATLAS translates up to ${TRANSLATE_LIMITS.perCall.toLocaleString("en-US")} at a time. Split it into smaller files and translate them one at a time.`
        : "",
  };
}

/** Problems a shape error list or uncovered lines turn into for the model. */
const shapeProblems = (errors) => errors.map((e) => `${e.path}: ${e.message}`);
const coverageProblems = (uncovered, names) =>
  uncovered.map(
    (u) =>
      `${names.get(u.file) || u.file} cell ${u.cell} line ${u.line} (${u.kind}) is not covered by a step or an "untranslated" entry.`,
  );

/**
 * Translates ingested code.
 *
 * - client: createAiClient()
 * - ingested: ingestCode output (not masked; masking happens here)
 * - answers: answers to an earlier run's questions
 * - library: names from selected library sources
 * - onStage(stage): progress, one of TRANSLATE_STAGES
 * - signal: AbortSignal to cancel
 *
 * Returns { status, result, held, english, roundTrip, model, usage,
 * attempts, latencyMs }. status is an AI_STATUS. Throws TranslateError for input it
 * refuses (secrets, too large).
 */
export async function translateCode({
  client,
  ingested,
  answers = [],
  library = [],
  env = process.env,
  onStage = () => {},
  signal,
  today = null,
}) {
  const secrets = findSecrets(ingested);
  if (secrets.length) throw new TranslateError(422, secretMessage(secrets));
  const chars = codeChars(ingested);
  if (chars > TRANSLATE_LIMITS.perCall)
    throw new TranslateError(413, scanSummary(ingested).tooLargeMessage);

  const masked = maskCode(ingested);
  const facts = codeFacts(masked.ingested);
  const names = new Map(ingested.files.map((f) => [f.id, f.name]));
  const request = {
    messages: translateMessages({
      ingested: masked.ingested,
      facts,
      answers,
    }),
    models: aiConfig(env).codeModels,
    maxTokens: TRANSLATE_LIMITS.maxTokens,
    timeoutMs: TRANSLATE_LIMITS.timeoutMs,
    signal,
  };
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  let attempts = 0;
  let model = null;
  let latencyMs = 0;
  const call = async (messages) => {
    if (signal?.aborted) return { status: "cancelled" };
    attempts += 1;
    const reply = await client.complete({ ...request, messages });
    latencyMs += reply.latencyMs || 0;
    if (reply.usage) {
      usage.prompt_tokens += reply.usage.prompt_tokens || 0;
      usage.completion_tokens += reply.usage.completion_tokens || 0;
    }
    if (reply.model) model = reply.model;
    return reply;
  };
  const done = (status, extra = {}) => ({
    status,
    result: null,
    held: {},
    roundTrip: null,
    model,
    usage,
    attempts,
    latencyMs,
    ...extra,
  });

  // 1. Translate, with one retry for a reply that isn't the right shape.
  onStage("translating");
  let messages = request.messages;
  let reply = await call(messages);
  if (reply.status !== AI_STATUS.ok) return done(reply.status);
  let result = parseJsonObject(reply.text);
  let problems = result
    ? shapeProblems(checkShape(result))
    : ["The reply was not one JSON object."];
  if (problems.length) {
    messages = [
      ...messages,
      { role: "assistant", content: reply.text },
      fixMessage(problems),
    ];
    reply = await call(messages);
    if (reply.status !== AI_STATUS.ok) return done(reply.status);
    result = parseJsonObject(reply.text);
    if (!result || checkShape(result).length) return done(AI_STATUS.invalid);
  }

  // 2. Validate on the masked code, with one retry for uncovered statements.
  onStage("checking");
  const context = { ingested: masked.ingested, facts, library };
  let checked = validateTranslation(result, context);
  if (checked.uncovered.length) {
    const retry = await call([
      ...messages,
      { role: "assistant", content: reply.text },
      fixMessage(coverageProblems(checked.uncovered, names)),
    ]);
    const better =
      retry.status === AI_STATUS.ok ? parseJsonObject(retry.text) : null;
    if (better && !checkShape(better).length) {
      const again = validateTranslation(better, context);
      if (again.uncovered.length < checked.uncovered.length) {
        result = better;
        checked = again;
      }
    }
  }
  const final = validateTranslation(result, {
    ...context,
    masks: masked.values,
  });
  const translated = addUncovered(final.result, final.uncovered);

  // 3. Round trip, against the real (unmasked) code. It compares line
  // numbers, so it runs on one file with one code cell. Notebooks and
  // several files get theirs in Phase 2.
  onStage("round_trip");
  const codeCells = ingested.files.flatMap((f) =>
    f.cells.filter((c) => c.kind === "code").map((c) => ({ file: f, cell: c })),
  );
  let trip = null;
  if (codeCells.length === 1) {
    const { file, cell } = codeCells[0];
    const code = cell.lines.join("\n");
    const { audit, stepSpans } = resultToAudit(translated);
    try {
      trip = roundTrip({
        original: {
          language: file.language,
          facts: factsFor(file.language, code),
          file: file.id,
        },
        audit,
        stepSpans,
        today,
      });
      trip = {
        matched: trip.matched,
        total: trip.total,
        headline: trip.headline,
        notes: trip.notes,
        general: trip.general,
      };
    } catch (_error) {
      trip = null;
    }
  }

  // English for each step, so the review can show it without an open audit.
  const english = {};
  try {
    const rendered = renderAuditSteps(resultToAudit(translated).audit);
    for (const step of translated.steps)
      english[step.ref] = rendered[stepId(step.ref)]?.english || "";
  } catch (_error) {
    // The review falls back to each step's title.
  }

  return done(AI_STATUS.ok, {
    result: translated,
    english,
    held: final.held,
    droppedSpans: final.droppedSpans,
    roundTrip: trip,
  });
}
