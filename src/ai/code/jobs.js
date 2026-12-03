/**
 * Code to Logic translation jobs, in memory (plan §3.4). Each user has at most
 * one running job; finished jobs are kept 30 minutes for the browser to read.
 * State is per process, like the AI rate limits.
 *
 * A job never keeps code: the work function holds it while it runs, and the
 * job keeps only its stage and the result.
 */
import { randomUUID } from "node:crypto";

export const JOB_TTL_MS = 30 * 60 * 1000;

export class JobBusyError extends Error {
  constructor() {
    super(
      "A translation is already running for you. Wait for it to finish or cancel it, then try again.",
    );
    this.name = "JobBusyError";
    this.status = 409;
  }
}

export function createJobStore({ now = () => Date.now() } = {}) {
  const jobs = new Map();

  function sweep() {
    for (const [id, job] of jobs)
      if (job.finishedAt !== null && now() - job.finishedAt > JOB_TTL_MS)
        jobs.delete(id);
  }

  const running = (job) => job.status === "running";

  /**
   * Starts work(signal, setStage) for userId. Returns the job id. The work's
   * resolved value becomes job.result; a thrown error marks the job failed.
   */
  function start(userId, work) {
    sweep();
    for (const job of jobs.values())
      if (job.userId === userId && running(job)) throw new JobBusyError();
    const id = randomUUID();
    const controller = new AbortController();
    const job = {
      id,
      userId,
      stage: "queued",
      status: "running",
      createdAt: now(),
      finishedAt: null,
      result: null,
      error: null,
      controller,
    };
    jobs.set(id, job);
    job.promise = Promise.resolve()
      .then(() =>
        work(controller.signal, (stage) => {
          if (running(job)) job.stage = stage;
        }),
      )
      .then(
        (result) => {
          if (!running(job)) return;
          job.result = result;
          job.status = "done";
          job.stage = "done";
          job.finishedAt = now();
        },
        (error) => {
          if (!running(job)) return;
          job.error = error;
          job.status = "failed";
          job.stage = "failed";
          job.finishedAt = now();
        },
      );
    return id;
  }

  /** The job when userId owns it, else null (a missing job looks the same). */
  function get(id, userId) {
    sweep();
    const job = jobs.get(id);
    return job && job.userId === userId ? job : null;
  }

  /** Cancels a running job. Returns false when there's no such job. */
  function cancel(id, userId) {
    const job = get(id, userId);
    if (!job) return false;
    if (running(job)) {
      job.controller.abort();
      job.status = "cancelled";
      job.stage = "cancelled";
      job.finishedAt = now();
    }
    return true;
  }

  return {
    start,
    get,
    cancel,
    get size() {
      return jobs.size;
    },
  };
}
