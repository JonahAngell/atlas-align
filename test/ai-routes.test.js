import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createAiRouter } from "../src/routes/ai-routes.js";
import { aiRateLimits } from "../src/http-security.js";
import { createJobStore } from "../src/ai/code/jobs.js";

const signedIn = (req, _res, next) => {
  req.studioshareUser = { id: "u1" };
  next();
};
const signedOut = (_req, res) =>
  res.status(401).json({ error: "Authentication is required." });

async function withApp(options, run) {
  const app = express();
  const logs = [];
  app.use(
    createAiRouter({
      requireCurrentUser: signedIn,
      log: (entry) => logs.push(entry),
      ...options,
    }),
  );
  app.post("/api/ai/echo", (_req, res) => res.json({ status: "ok" }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base, logs);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const client = (listed, configured = true) => ({
  configured: () => configured,
  listModels: async () => listed,
});

const ENABLED = {
  ATLAS_AI_ENABLED: "true",
  STUDIOSHARE_AI_GATEWAY_URL: "https://secret-gateway.example.test",
  STUDIOSHARE_OIDC_TOKEN: "super-secret-token",
  STUDIOSHARE_AI_MODELS: "anthropic/model-a",
};

test("status needs a signed-in user", async () => {
  await withApp(
    { requireCurrentUser: signedOut, aiClient: client([]), env: ENABLED },
    async (base) => {
      assert.equal((await fetch(`${base}/api/ai/status`)).status, 401);
    },
  );
});

test("status is disabled unless the flag is the literal true", async () => {
  let listed = 0;
  const aiClient = {
    configured: () => true,
    listModels: async () => {
      listed += 1;
      return [];
    },
  };
  await withApp(
    { aiClient, env: { ...ENABLED, ATLAS_AI_ENABLED: "1" } },
    async (base) => {
      const body = await (await fetch(`${base}/api/ai/status`)).json();
      assert.equal(body.enabled, false);
      assert.deepEqual(body.features, []);
      assert.equal(listed, 0);
    },
  );
});

test("status lists the configured models and never exposes secrets", async () => {
  await withApp(
    { aiClient: client(["anthropic/model-a"]), env: ENABLED },
    async (base, logs) => {
      const response = await fetch(`${base}/api/ai/status`);
      const text = await response.text();
      const body = JSON.parse(text);
      assert.equal(body.enabled, true);
      assert.ok(body.features.includes("code-import"));
      assert.deepEqual(body.providers[0].models, [
        { id: "anthropic/model-a", available: true },
      ]);
      assert.equal(response.headers.get("cache-control"), "no-store");
      for (const secret of ["secret-gateway", "super-secret-token"]) {
        assert.ok(!text.includes(secret));
        assert.ok(!JSON.stringify(logs).includes(secret));
      }
    },
  );
});

test("a missing model turns AI off with a reason", async () => {
  await withApp(
    { aiClient: client(["other/model"]), env: ENABLED },
    async (base) => {
      const body = await (await fetch(`${base}/api/ai/status`)).json();
      assert.equal(body.enabled, false);
      assert.match(body.detail, /Use permission/);
      assert.equal(body.providers[0].models[0].available, false);
    },
  );
});

test("an unconfigured gateway turns AI off", async () => {
  await withApp(
    { aiClient: client(null, false), env: ENABLED },
    async (base) => {
      const body = await (await fetch(`${base}/api/ai/status`)).json();
      assert.equal(body.enabled, false);
      assert.equal(body.providers[0].configured, false);
    },
  );
});

test("the AI limiter answers with the envelope and skips status", async () => {
  await withApp(
    {
      aiClient: client(["anthropic/model-a"]),
      env: ENABLED,
      aiLimits: aiRateLimits({ perMinute: 2, perDay: 100 }),
    },
    async (base) => {
      const post = () => fetch(`${base}/api/ai/echo`, { method: "POST" });
      assert.equal((await post()).status, 200);
      assert.equal((await post()).status, 200);
      const limited = await post();
      assert.equal(limited.status, 429);
      const body = await limited.json();
      assert.equal(body.status, "rate_limited");
      assert.match(body.detail, /Wait a minute/);
      assert.equal((await fetch(`${base}/api/ai/status`)).status, 200);
    },
  );
});

// ---- Code to Logic -------------------------------------------------------------

const admin =
  (id = "u1") =>
  (req, _res, next) => {
    req.studioshareUser = {
      id,
      username: `user-${id}`,
      roles: ["atlas-admin-team"],
      roleResolutionStatus: "resolved",
    };
    next();
  };
const CODE_ENV = { ...ENABLED, ATLAS_AI_FEATURES: "code-import" };
const SQL = "SELECT *\nFROM [Workers] AS [wd]\nWHERE [Status] = 'A'";
const RESULT = {
  summary: "Active workers",
  sources: [
    {
      ref: "S1",
      codeName: "wd",
      origin: { kind: "table", name: "Workers" },
      fields: ["Status"],
      libraryHint: null,
    },
  ],
  steps: [
    {
      ref: "T1",
      parentRef: null,
      branch: null,
      step_type: "reference_source",
      title: "Reference Workers",
      params: { source_file: "Workers", source_alias: "wd" },
      spans: [{ file: "f1", cell: 1, from: 1, to: 3 }],
      confidence: "high",
      note: "",
    },
  ],
  untranslated: [],
  discrepancies: [],
  questions: [],
};
const codeClient = (reply = RESULT, gate) => ({
  configured: () => true,
  listModels: async () => ["anthropic/model-a"],
  calls: 0,
  async complete() {
    this.calls += 1;
    if (gate) await gate;
    return {
      status: "ok",
      text: JSON.stringify(reply),
      model: "anthropic/model-a",
      usage: null,
      latencyMs: 1,
    };
  },
});
const postJson = (url, body) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

async function withCodeApp(options, run) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const logs = [];
  app.use(
    createAiRouter({
      requireCurrentUser: admin(),
      env: CODE_ENV,
      log: (entry) => logs.push(entry),
      ...options,
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, logs);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function poll(base, jobId) {
  for (let i = 0; i < 200; i += 1) {
    const body = await (
      await fetch(`${base}/api/ai/code-import/${jobId}`)
    ).json();
    if (body.status !== "running") return body;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job didn't finish");
}

test("code scan summarises without AI or code in the reply", async () => {
  const aiClient = codeClient();
  await withCodeApp({ aiClient }, async (base) => {
    const response = await postJson(`${base}/api/ai/code-scan`, {
      files: [
        {
          name: "q.sql",
          text: `${SQL}\n-- owner pat.lee@example.com`,
        },
      ],
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.files[0].language, "sql");
    assert.equal(body.files[0].lines, 4);
    assert.equal(body.masked.email, 1);
    assert.deepEqual(body.blocked, []);
    const text = JSON.stringify(body);
    assert.ok(!text.includes("Workers") && !text.includes("pat.lee"));
    assert.equal(aiClient.calls, 0);
  });
});

test("code import needs the feature and audit-create permission", async () => {
  await withCodeApp(
    {
      aiClient: codeClient(),
      env: { ...ENABLED, ATLAS_AI_FEATURES: "chat-explain" },
    },
    async (base) => {
      const off = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      assert.equal(off.status, 503);
    },
  );
  await withCodeApp(
    { aiClient: codeClient(), requireCurrentUser: signedIn },
    async (base) => {
      const denied = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      assert.equal(denied.status, 403);
      assert.match((await denied.json()).detail, /create audits/);
    },
  );
});

test("code import runs a job the owner can poll, and logs counts only", async () => {
  const aiClient = codeClient();
  await withCodeApp({ aiClient }, async (base, logs) => {
    const started = await postJson(`${base}/api/ai/code-import`, {
      files: [{ name: "q.sql", text: SQL }],
      answers: [{ id: "Q1", text: "Keep inactive?", answer: "No" }],
    });
    assert.equal(started.status, 202);
    const { jobId } = await started.json();
    const body = await poll(base, jobId);
    assert.equal(body.status, "done");
    assert.equal(body.outcome, "ok");
    assert.equal(body.promptVersion, "atlas-code-1");
    assert.equal(body.result.steps[0].step_type, "reference_source");
    assert.match(body.roundTrip.headline, /Structural match/);
    assert.match(body.english.T1, /Workers/);
    const entry = logs.find((l) => l.message === "ai code import");
    assert.equal(entry.steps, 1);
    assert.ok(!JSON.stringify(logs).includes("Workers"));
  });
});

test("code import: busy, other users, cancel, secrets", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const jobs = createJobStore();
  await withCodeApp(
    { aiClient: codeClient(RESULT, gate), jobs },
    async (base) => {
      const first = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      const { jobId } = await first.json();
      const busy = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      assert.equal(busy.status, 409);
      assert.equal(jobs.get(jobId, "u2"), null);
      const cancelled = await fetch(`${base}/api/ai/code-import/${jobId}`, {
        method: "DELETE",
      });
      assert.equal(cancelled.status, 200);
      release();
      assert.equal((await poll(base, jobId)).status, "cancelled");
      const blocked = await postJson(`${base}/api/ai/code-import`, {
        files: [
          {
            name: "q.sql",
            text: "-- Server=db;User Id=sa;Password=Hunter2pass;\nSELECT 1",
          },
        ],
      });
      assert.equal(blocked.status, 422);
      assert.match((await blocked.json()).detail, /line 1/);
    },
  );
  await withCodeApp(
    { aiClient: codeClient(), requireCurrentUser: admin("u2"), jobs },
    async (base) => {
      const missing = await fetch(`${base}/api/ai/code-import/nope`);
      assert.equal(missing.status, 404);
    },
  );
});

test("a code import counts as five requests against the daily limit", async () => {
  await withCodeApp(
    {
      aiClient: codeClient(),
      aiLimits: aiRateLimits({ perMinute: 100, perDay: 7 }),
    },
    async (base) => {
      const first = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      assert.equal(first.status, 202);
      await poll(base, (await first.json()).jobId);
      const second = await postJson(`${base}/api/ai/code-import`, {
        files: [{ name: "q.sql", text: SQL }],
      });
      assert.equal(second.status, 429);
      assert.equal((await fetch(`${base}/api/ai/status`)).status, 200);
    },
  );
});
