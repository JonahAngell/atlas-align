import express from "express";
import { aiConfig, aiFeatureEnabled } from "../ai/config.js";
import { auditAccessForUser } from "../audit-authorization.js";
import { CodeInputError, ingestCode } from "../ai/code/ingest.js";
import { JobBusyError, createJobStore } from "../ai/code/jobs.js";
import { CODE_PROMPT_VERSION } from "../ai/code/prompt.js";
import {
  TranslateError,
  scanSummary,
  translateCode,
} from "../ai/code/translate.js";

export const AI_PROMPT_VERSION = "atlas-ai-1";

/** A code translation counts as this many requests against the daily limit. */
export const CODE_IMPORT_WEIGHT = 5;

const ANSWER_LIMIT = 50;
const LIBRARY_LIMIT = 2000;

const unavailable = (res, detail) =>
  res.status(503).json({ status: "unavailable", detail });

/** answers: [{ id, text, answer }] and library: [name], checked and capped. */
function translateOptions(body) {
  const answers = Array.isArray(body?.answers)
    ? body.answers
        .slice(0, ANSWER_LIMIT)
        .filter((a) => a && typeof a.answer === "string" && a.answer.trim())
        .map((a) => ({
          id: String(a.id || "").slice(0, 20),
          text: String(a.text || "").slice(0, 300),
          answer: a.answer.trim().slice(0, 200),
        }))
    : [];
  const library = Array.isArray(body?.library)
    ? body.library
        .filter((name) => typeof name === "string" && name.trim())
        .slice(0, LIBRARY_LIMIT)
        .map((name) => name.trim().slice(0, 200))
    : [];
  return { answers, library };
}

/**
 * /api/ai/*. Every route needs a signed-in user. Nothing here returns URLs,
 * tokens or keys, and no route stores or logs code (decision C3).
 */
export function createAiRouter({
  requireCurrentUser,
  aiClient,
  aiLimits,
  jobs = createJobStore(),
  env = process.env,
  log = (entry) => console.log(JSON.stringify(entry)),
}) {
  const router = express.Router();
  if (aiLimits) router.use("/api/ai", aiLimits.minute, aiLimits.day);

  /** Code import is on, configured, and the user may create audits. */
  function codeImportGate(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (!aiFeatureEnabled(aiConfig(env), "code-import"))
      return unavailable(
        res,
        "Code to Logic isn't turned on for this environment.",
      );
    if (!auditAccessForUser(req.studioshareUser).canCreate)
      return res.status(403).json({
        status: "forbidden",
        detail:
          "Translating code creates a new audit, so it needs permission to create audits. Ask an ATLAS admin for access.",
      });
    return next();
  }

  /** ingestCode, with its input errors as 400s. */
  function ingest(req, res) {
    try {
      return ingestCode(req.body?.files);
    } catch (error) {
      if (error instanceof CodeInputError) {
        res.status(400).json({ status: "rejected", detail: error.message });
        return null;
      }
      throw error;
    }
  }

  // Ingest, scan and facts only. No AI call and no code in the reply.
  router.post(
    "/api/ai/code-scan",
    requireCurrentUser,
    codeImportGate,
    (req, res) => {
      const ingested = ingest(req, res);
      if (!ingested) return;
      res.json({ status: "ok", ...scanSummary(ingested) });
    },
  );

  router.post(
    "/api/ai/code-import",
    requireCurrentUser,
    codeImportGate,
    async (req, res, next) => {
      try {
        if (!aiClient.configured())
          return unavailable(
            res,
            "AI is turned on, but the AI service isn't configured for this environment.",
          );
        const ingested = ingest(req, res);
        if (!ingested) return;
        const summary = scanSummary(ingested);
        if (summary.blocked.length)
          return res
            .status(422)
            .json({ status: "blocked", detail: summary.blockedMessage });
        if (summary.tooLarge)
          return res
            .status(413)
            .json({ status: "rejected", detail: summary.tooLargeMessage });
        if (
          aiLimits?.charge &&
          !(await aiLimits.charge(req, CODE_IMPORT_WEIGHT - 1))
        )
          return res.status(429).json({
            status: "rate_limited",
            detail: aiLimits.dailyLimitDetail,
          });
        const options = translateOptions(req.body);
        const userId = String(req.studioshareUser.id);
        let jobId;
        try {
          jobId = jobs.start(userId, (signal, setStage) =>
            translateCode({
              client: aiClient,
              ingested,
              ...options,
              env,
              signal,
              onStage: setStage,
            }).then((outcome) => {
              log({
                message: "ai code import",
                status: outcome.status === "ok" ? "info" : "warning",
                outcome: outcome.status,
                promptVersion: CODE_PROMPT_VERSION,
                model: outcome.model,
                attempts: outcome.attempts,
                latencyMs: outcome.latencyMs,
                promptTokens: outcome.usage?.prompt_tokens,
                completionTokens: outcome.usage?.completion_tokens,
                files: ingested.files.length,
                chars: summary.chars,
                steps: outcome.result?.steps?.length ?? 0,
                held: Object.keys(outcome.held || {}).length,
                untranslated: outcome.result?.untranslated?.length ?? 0,
                questions: outcome.result?.questions?.length ?? 0,
                roundTripMatched: outcome.roundTrip?.matched,
                roundTripTotal: outcome.roundTrip?.total,
              });
              return outcome;
            }),
          );
        } catch (error) {
          if (error instanceof JobBusyError)
            return res
              .status(409)
              .json({ status: "busy", detail: error.message });
          throw error;
        }
        res.status(202).json({ status: "ok", jobId });
      } catch (error) {
        next(error);
      }
    },
  );

  const DETAILS = {
    unavailable:
      "The AI service didn't answer. Try again in a few minutes, or build the steps by hand.",
    rate_limited:
      "The AI service is busy right now. Wait a minute and try again.",
    invalid:
      "The AI service's answer couldn't be read, so nothing was translated. Try again; if it keeps happening, translate a smaller part of the code.",
  };

  router.get("/api/ai/code-import/:jobId", requireCurrentUser, (req, res) => {
    res.set("Cache-Control", "no-store");
    const job = jobs.get(req.params.jobId, String(req.studioshareUser.id));
    if (!job)
      return res.status(404).json({
        status: "not_found",
        detail:
          "This translation isn't available. Finished translations are kept for 30 minutes. Translate the code again.",
      });
    const body = { status: job.status, stage: job.stage };
    if (job.status === "failed") {
      const known = job.error instanceof TranslateError;
      if (!known)
        log({
          message: "ai code import failed",
          status: "error",
          error: String(job.error?.name || "Error"),
        });
      body.detail = known
        ? job.error.message
        : "The translation stopped because of an error in ATLAS. Try again; if it keeps happening, tell the ATLAS team.";
    }
    if (job.status === "done") {
      const outcome = job.result;
      body.outcome = outcome.status;
      body.promptVersion = CODE_PROMPT_VERSION;
      if (outcome.status === "ok") {
        body.result = outcome.result;
        body.held = outcome.held;
        body.english = outcome.english;
        body.roundTrip = outcome.roundTrip;
        body.model = outcome.model;
      } else body.detail = DETAILS[outcome.status] || DETAILS.unavailable;
    }
    res.json(body);
  });

  router.delete(
    "/api/ai/code-import/:jobId",
    requireCurrentUser,
    (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!jobs.cancel(req.params.jobId, String(req.studioshareUser.id)))
        return res.status(404).json({
          status: "not_found",
          detail: "There's no translation with this id to cancel.",
        });
      res.json({ status: "cancelled" });
    },
  );

  router.get("/api/ai/status", requireCurrentUser, async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const config = aiConfig(env);
    if (!config.enabled)
      return res.json({
        enabled: false,
        features: [],
        providers: [],
        promptVersion: AI_PROMPT_VERSION,
      });
    const configured = aiClient.configured();
    const listed = configured ? await aiClient.listModels() : null;
    const wanted = [...new Set([...config.models, ...config.codeModels])];
    const models = wanted.map((id) => ({
      id,
      // null when the gateway's list couldn't be read
      available: listed ? listed.includes(id) : null,
    }));
    const usable = configured && models.some((m) => m.available !== false);
    log({
      message: "ai status",
      status: usable ? "info" : "warning",
      configured,
      modelsListed: Array.isArray(listed),
      missingModels: models.filter((m) => m.available === false).length,
    });
    res.json({
      enabled: usable,
      features: usable ? config.features : [],
      providers: [{ name: "gateway", configured, models }],
      promptVersion: AI_PROMPT_VERSION,
      ...(usable
        ? {}
        : {
            detail: configured
              ? "The AI service doesn't list any of the configured models. An owner needs to grant ATLAS Use permission on the model's provider in the AI console."
              : "AI is turned on, but the AI service isn't configured for this environment.",
          }),
    });
  });
  return router;
}
