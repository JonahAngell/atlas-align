/**
 * The real translator for the eval harness: the whole server pipeline
 * (ingest, mask, prompt, gateway, validate) on one gold script. It scores
 * what a user would see, after validation.
 *
 * Calls the AI Gateway, so it is for tools/ai-eval.mjs only, never tests.
 */
import { ingestCode } from "../ingest.js";
import { translateCode } from "../translate.js";

export class EvalSkip extends Error {
  constructor(message) {
    super(message);
    this.name = "EvalSkip";
  }
}

export function modelTranslator({ client, env = process.env, onOutcome }) {
  return async ({ code, language, today }) => {
    const ingested = ingestCode([
      {
        name: language === "sql" ? "script.sql" : "script.py",
        text: code,
        language,
      },
    ]);
    let outcome;
    try {
      outcome = await translateCode({ client, ingested, env, today });
    } catch (error) {
      if (error?.name === "TranslateError") throw new EvalSkip(error.message);
      throw error;
    }
    onOutcome?.(outcome);
    if (outcome.status !== "ok")
      throw new Error(`The model translation ended with "${outcome.status}".`);
    return outcome.result;
  };
}
