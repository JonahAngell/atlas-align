/*
 * Code to Logic review workspace (plan §4): My Audits → Import from code.
 *
 * Add code → pre-send summary → translating (polls the server job) → review:
 * the code with a status per line beside the proposed steps, filter tabs,
 * questions that re-run the translation, and an Include box per step.
 *
 * The code lives only in this window's memory (decision C3): never in
 * storage, the audit or the server's logs. Closing the workspace drops it.
 */

const ATLAS_CODE_IMPORT_STAGES = [
  { id: "reading", label: "Reading code" },
  { id: "translating", label: "Translating" },
  { id: "checking", label: "Checking" },
  { id: "round_trip", label: "Comparing" },
];
const ATLAS_CODE_IMPORT_POLL_MS = 2000;
const ATLAS_CODE_IMPORT_ACCEPT = ".sql,.py,.ipynb,.txt";

let atlasCodeImport = null;
let atlasCodeImportAi = { status: "unknown", enabled: false, features: [] };

// ---- Pure helpers (tested in node) ---------------------------------------------

/** Code split into the server's addresses: files → cells → lines. */
function atlasCodeImportCells(name, text) {
  const lines = (value) =>
    String(value ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n");
  if (/\.ipynb$/i.test(name || "")) {
    let notebook = null;
    try {
      notebook = JSON.parse(text);
    } catch (_error) {
      notebook = null;
    }
    const cells = [];
    (notebook?.cells || []).forEach((cell, index) => {
      if (cell?.cell_type !== "code" && cell?.cell_type !== "markdown") return;
      const source = Array.isArray(cell.source)
        ? cell.source.join("")
        : String(cell.source ?? "");
      cells.push({
        index: index + 1,
        kind: cell.cell_type,
        lines: lines(source),
      });
    });
    return cells;
  }
  return [{ index: 1, kind: "code", lines: lines(text) }];
}

/** The files as the viewer shows them, with the server's file ids. */
function atlasCodeImportViewFiles(files) {
  return (files || []).map((file, i) => ({
    id: `f${i + 1}`,
    name: file.name || `Pasted code ${i + 1}`,
    cells: atlasCodeImportCells(file.name, file.text),
  }));
}

const atlasCodeImportLineKey = (file, cell, line) =>
  `${file}:${cell ?? 1}:${line}`;

/** Each line key a span covers. A span without a file means the only file. */
function atlasCodeImportSpanKeys(span, onlyFile) {
  const file = span?.file || onlyFile;
  const from = Number(span?.from);
  const to = Number(span?.to ?? span?.from);
  if (!file || !Number.isInteger(from) || !Number.isInteger(to)) return [];
  const keys = [];
  for (let line = from; line <= to && keys.length < 5000; line += 1)
    keys.push(atlasCodeImportLineKey(file, span.cell ?? 1, line));
  return keys;
}

/**
 * Line key → { status, steps: [ref] }. Status is "translated",
 * "untranslated" or "differs" (a comment disagrees); differs wins, then
 * untranslated.
 */
function atlasCodeImportLineMap(result, viewFiles) {
  const only = viewFiles?.length === 1 ? viewFiles[0].id : null;
  const map = new Map();
  const entry = (key) => {
    if (!map.has(key)) map.set(key, { status: null, steps: [] });
    return map.get(key);
  };
  const rank = { translated: 1, untranslated: 2, differs: 3 };
  const mark = (key, status) => {
    const item = entry(key);
    if ((rank[status] || 0) > (rank[item.status] || 0)) item.status = status;
  };
  for (const step of result?.steps || [])
    for (const span of step.spans || [])
      for (const key of atlasCodeImportSpanKeys(span, only)) {
        mark(key, "translated");
        const item = entry(key);
        if (!item.steps.includes(step.ref)) item.steps.push(step.ref);
      }
  for (const item of result?.untranslated || [])
    for (const span of item.spans || [])
      for (const key of atlasCodeImportSpanKeys(span, only))
        mark(key, "untranslated");
  for (const item of result?.discrepancies || [])
    for (const span of item.spans || [])
      for (const key of atlasCodeImportSpanKeys(span, only))
        mark(key, "differs");
  return map;
}

/** Round-trip notes keyed by step ref (the server keys them by step id). */
function atlasCodeImportNotes(roundTrip) {
  const notes = {};
  for (const [id, list] of Object.entries(roundTrip?.notes || {}))
    notes[String(id).replace(/^step::/, "")] = list;
  return notes;
}

/** Held, low confidence, or round-trip notes. */
function atlasCodeImportNeedsAttention(step, outcome) {
  return Boolean(
    outcome?.held?.[step.ref]?.length ||
    step.confidence === "low" ||
    atlasCodeImportNotes(outcome?.roundTrip)[step.ref]?.length,
  );
}

/** Counts for the filter tabs. */
function atlasCodeImportTabCounts(outcome) {
  const steps = outcome?.result?.steps || [];
  return {
    all: steps.length,
    attention: steps.filter((s) => atlasCodeImportNeedsAttention(s, outcome))
      .length,
    untranslated: (outcome?.result?.untranslated || []).length,
    questions: (outcome?.result?.questions || []).length,
  };
}

/** Steps start included, except held ones. */
function atlasCodeImportDefaultIncluded(outcome) {
  return new Set(
    (outcome?.result?.steps || [])
      .filter((step) => !outcome?.held?.[step.ref]?.length)
      .map((step) => step.ref),
  );
}

/** The answers to send back: [{ id, text, answer }] for answered questions. */
function atlasCodeImportAnswers(questions, answers) {
  return (questions || [])
    .map((q) => ({
      id: q.id,
      text: q.text,
      answer: String(answers?.[q.id] ?? q.suggestedAnswer ?? "").trim(),
    }))
    .filter((a) => a.answer);
}

/** "f1 cell 2, lines 3–9" for a span, using file names. */
function atlasCodeImportSpanLabel(span, viewFiles) {
  const file =
    viewFiles?.find((f) => f.id === span?.file) ||
    (viewFiles?.length === 1 ? viewFiles[0] : null);
  const cells = file?.cells?.length > 1 ? `, cell ${span.cell ?? 1}` : "";
  const to = span?.to ?? span?.from;
  const lines =
    to && to !== span.from ? `lines ${span.from}–${to}` : `line ${span?.from}`;
  return `${file?.name || span?.file || "Code"}${cells}, ${lines}`;
}

/** Messages for each AI outcome other than ok (plan §4.4). */
function atlasCodeImportOutcomeMessage(outcome) {
  return (
    outcome?.detail ||
    {
      unavailable:
        "The AI service didn't answer. Your code is still here: try again in a few minutes.",
      rate_limited:
        "The AI service is busy right now. Your code is still here: wait a minute and try again.",
      invalid:
        "The AI service's answer couldn't be read. Your code is still here: try again, or translate a smaller part.",
    }[outcome?.outcome] ||
    "The translation didn't finish. Your code is still here: try again."
  );
}

// ---- Building the audit (tested in node) ---------------------------------------

/** Params that name another step; the translation holds that step's ref. */
const ATLAS_CODE_IMPORT_STEP_REF_PARAMS = [
  "parent_if_step_id",
  "inverse_of_step_id",
  "source_reference_id",
  "right_source_reference_id",
];

/**
 * Refs of the steps that will be saved: included, every ancestor saved, and
 * an ELSE step's IF / THEN step saved.
 */
function atlasCodeImportSavedRefs(steps, include) {
  const byRef = new Map((steps || []).map((step) => [step.ref, step]));
  const saved = new Set();
  for (const { step } of atlasCodeImportStepTree(steps)) {
    if (!include.has(step.ref)) continue;
    if (
      step.parentRef &&
      byRef.has(step.parentRef) &&
      !saved.has(step.parentRef)
    )
      continue;
    const ifRef = step.params?.parent_if_step_id;
    if (step.step_type === "else" && byRef.has(ifRef) && !saved.has(ifRef))
      continue;
    saved.add(step.ref);
  }
  return saved;
}

/** The audit name to suggest: the first file's name, else a plain default. */
function atlasCodeImportDefaultName(files) {
  const named = (files || []).find((file) => String(file.name || "").trim());
  return named
    ? String(named.name)
        .replace(/\.[A-Za-z0-9]+$/, "")
        .replace(/[_-]+/g, " ")
        .trim()
        .slice(0, 120) || "Audit from code"
    : "Audit from code";
}

/** Spans grouped by file: [{ fileName, fileSha256, spans: [{ cell, from, to }] }]. */
function atlasCodeImportOrigins(spans, viewFiles, hashes) {
  const only = viewFiles?.length === 1 ? viewFiles[0].id : null;
  const byFile = new Map();
  for (const span of spans || []) {
    const id = span?.file || only;
    const file = viewFiles?.find((f) => f.id === id);
    if (!file) continue;
    if (!byFile.has(id))
      byFile.set(id, {
        fileName: file.name,
        fileSha256: hashes?.[id] || "",
        spans: [],
      });
    byFile.get(id).spans.push({
      cell: span.cell ?? 1,
      from: span.from,
      to: span.to ?? span.from,
    });
  }
  return [...byFile.values()];
}

/**
 * A new draft audit from the reviewed translation. Holds no code (C3): each
 * step keeps metadata.codeOrigin with file names, SHA-256 hashes and line
 * spans. The audit keeps what the review flagged, for the code-import issue
 * rules: untranslated items, comment mismatches and round-trip notes.
 *
 * options: { name, hashes: { f1: sha }, newId(prefix), now, legacyType(stepType) }
 */
function atlasCodeImportBuildAudit(outcome, include, viewFiles, options = {}) {
  const newId = options.newId || ((prefix) => `${prefix}_${Math.random()}`);
  const result = outcome?.result || {};
  const steps = result.steps || [];
  const saved = atlasCodeImportSavedRefs(steps, include);
  const notes = atlasCodeImportNotes(outcome?.roundTrip);
  const ids = new Map();
  for (const step of steps)
    if (saved.has(step.ref)) ids.set(step.ref, newId("step"));

  const sources = [];
  const fields = [];
  for (const source of result.sources || []) {
    if (source.origin?.kind === "cte") continue;
    const name = String(source.origin?.name || source.codeName || "").trim();
    if (!name) continue;
    const alias = String(source.codeName || name).trim();
    sources.push({
      id: newId("source"),
      name,
      sourceFile: name,
      alias,
      description: "",
    });
    for (const field of source.fields || [])
      fields.push({
        id: newId("field"),
        name: field,
        rawFieldName: field,
        sourceFile: name,
        sourceAlias: alias,
      });
  }

  const auditSteps = [];
  for (const { step } of atlasCodeImportStepTree(steps)) {
    if (!saved.has(step.ref)) continue;
    const params = { ...(step.params || {}) };
    for (const key of ATLAS_CODE_IMPORT_STEP_REF_PARAMS)
      if (
        typeof params[key] === "string" &&
        steps.some((s) => s.ref === params[key])
      )
        params[key] = ids.get(params[key]) || "";
    const parentId = step.parentRef ? ids.get(step.parentRef) || null : null;
    const held = outcome?.held?.[step.ref] || [];
    auditSteps.push({
      id: ids.get(step.ref),
      enabled: true,
      parentId,
      branchType: parentId
        ? step.branch === "else"
          ? "else"
          : "then"
        : "root",
      sortOrder: auditSteps.length + 1,
      title: step.title || "",
      type: options.legacyType?.(step.step_type) || step.step_type,
      step_type: step.step_type,
      source:
        params.source_file ||
        params.left_source ||
        params.union_left_source ||
        "",
      field:
        params.field_name || params.column_name || params.output_column || "",
      action: outcome?.english?.[step.ref] || "",
      notes: "",
      conditions: [],
      params,
      ...(params.inverse_of_step_id
        ? { inverseOfStepId: params.inverse_of_step_id }
        : {}),
      metadata: {
        codeOrigin: {
          files: atlasCodeImportOrigins(step.spans, viewFiles, options.hashes),
          confidence: step.confidence || null,
          ...(held.length ? { held: [...held] } : {}),
          ...(notes[step.ref]?.length
            ? { roundTripNotes: [...notes[step.ref]] }
            : {}),
        },
      },
    });
  }

  const files = (viewFiles || []).map((file) => ({
    fileName: file.name,
    fileSha256: options.hashes?.[file.id] || "",
  }));
  return {
    id: newId("audit"),
    name:
      String(options.name || "").trim() ||
      atlasCodeImportDefaultName(viewFiles),
    purpose: "",
    status: "Draft",
    sources,
    fields,
    displayFields: [],
    steps: auditSteps,
    metadata: {
      codeImport: {
        importedAt: options.now || new Date().toISOString(),
        promptVersion: outcome?.promptVersion || "",
        model: outcome?.model || "",
        summary: result.summary || "",
        files,
        untranslated: (result.untranslated || []).map((item) => ({
          kind: item.kind,
          reason: item.reason || "",
          suggestion: item.suggestion || "",
          files: atlasCodeImportOrigins(item.spans, viewFiles, options.hashes),
        })),
        // Lines only: the model's wording of a comment or code can quote it.
        discrepancies: (result.discrepancies || []).map((item) => ({
          files: atlasCodeImportOrigins(item.spans, viewFiles, options.hashes),
        })),
        roundTrip: outcome?.roundTrip
          ? {
              headline: outcome.roundTrip.headline || "",
              general: [...(outcome.roundTrip.general || [])],
            }
          : null,
        notSaved: steps.length - saved.size,
      },
    },
  };
}

/** "From q.sql, lines 3–9" for a saved step, or "" when it has no origin. */
function atlasCodeOriginLabel(step) {
  const file = step?.metadata?.codeOrigin?.files?.[0];
  const span = file?.spans?.[0];
  if (!file || !span) return "";
  const cell = file.spans.some((s) => (s.cell ?? 1) !== 1)
    ? `, cell ${span.cell}`
    : "";
  const lines =
    span.to && span.to !== span.from
      ? `lines ${span.from}–${span.to}`
      : `line ${span.from}`;
  const more =
    file.spans.length - 1 + (step.metadata.codeOrigin.files.length - 1);
  return `From ${file.fileName}${cell}, ${lines}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The Logic Builder chip for a step imported from code. */
function atlasCodeOriginChip(step) {
  const label = atlasCodeOriginLabel(step);
  return label
    ? `<span class="code-origin-chip" title="Translated from code. ATLAS keeps the file name and lines, not the code.">${atlasCodeImportIcon("file-code")}<span>${atlasCodeImportEsc(label)}</span></span>`
    : "";
}

/** SHA-256 of each file's text, by file id. */
async function atlasCodeImportHashes(files) {
  const hashes = {};
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return hashes;
  for (let i = 0; i < files.length; i += 1) {
    const digest = await subtle.digest(
      "SHA-256",
      new TextEncoder().encode(files[i].text),
    );
    hashes[`f${i + 1}`] = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return hashes;
}

// ---- Availability ----------------------------------------------------------------

/** Reads /api/ai/status once. Code import shows only when it's on. */
async function atlasLoadCodeImportStatus() {
  if (typeof fetch !== "function") return;
  try {
    const response = await fetch("/api/ai/status", { cache: "no-store" });
    const body = response.ok ? await response.json() : null;
    atlasCodeImportAi = {
      status: "ready",
      enabled: body?.enabled === true,
      features: Array.isArray(body?.features) ? body.features : [],
    };
  } catch (_error) {
    atlasCodeImportAi = { status: "failed", enabled: false, features: [] };
  }
  atlasSyncCodeImportButton();
}

function atlasCodeImportAvailable() {
  const canCreate = Boolean(
    typeof state !== "undefined" &&
    state.currentUserStatus === "ready" &&
    state.currentUser?.access?.canCreate,
  );
  return (
    canCreate &&
    atlasCodeImportAi.enabled &&
    atlasCodeImportAi.features.includes("code-import")
  );
}

function atlasSyncCodeImportButton() {
  const button = document.getElementById("importFromCodeBtn");
  if (!button) return;
  const available = atlasCodeImportAvailable();
  button.hidden = !available;
  button.disabled = !available;
}

// ---- Workspace -------------------------------------------------------------------

function atlasCodeImportEsc(value) {
  if (typeof esc === "function") return esc(value);
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function atlasCodeImportIcon(name) {
  return typeof atlasIcon === "function" ? atlasIcon(name) : "";
}

function atlasCodeImportRoot() {
  return document.querySelector("[data-code-import-root]");
}

function atlasOpenCodeImport() {
  if (!atlasCodeImportAvailable()) return;
  atlasCodeImportRoot()?.remove();
  atlasCodeImport = {
    phase: "add",
    files: [],
    pasted: "",
    language: "",
    summary: null,
    error: "",
    jobId: null,
    stage: "reading",
    startedAt: 0,
    pollTimer: null,
    outcome: null,
    rerunning: false,
    tab: "all",
    selected: null,
    include: new Set(),
    answers: {},
    confirmLeave: false,
    auditName: "",
    saving: false,
  };
  const root = document.createElement("div");
  root.className = "code-import-backdrop";
  root.dataset.codeImportRoot = "true";
  root.innerHTML = `<div class="code-import-dialog" role="dialog" aria-modal="true" aria-labelledby="codeImportTitle"><div class="code-import-header"><h2 id="codeImportTitle">Import from code</h2><button type="button" class="code-import-close" data-code-import-close aria-label="Close Import from code">${atlasCodeImportIcon("close") || "×"}</button></div><div class="code-import-body" data-code-import-body></div></div>`;
  document.body.append(root);
  window.addEventListener("beforeunload", atlasCodeImportBeforeUnload);
  atlasRenderCodeImport();
  document.getElementById("codeImportPaste")?.focus();
}

function atlasCodeImportHasCode() {
  return Boolean(
    atlasCodeImport &&
    (atlasCodeImport.files.length || atlasCodeImport.pasted.trim()),
  );
}

function atlasCodeImportBeforeUnload(event) {
  if (!atlasCodeImportHasCode()) return;
  event.preventDefault();
  event.returnValue = "";
}

/** Close, asking first when there is code to lose. */
function atlasRequestCloseCodeImport() {
  if (!atlasCodeImport) return;
  if (atlasCodeImportHasCode() && !atlasCodeImport.confirmLeave) {
    atlasCodeImport.confirmLeave = true;
    atlasRenderCodeImport();
    document.querySelector("[data-code-import-stay]")?.focus();
    return;
  }
  atlasCloseCodeImport();
}

function atlasCloseCodeImport() {
  if (atlasCodeImport?.pollTimer) clearTimeout(atlasCodeImport.pollTimer);
  const jobId = atlasCodeImport?.jobId;
  if (jobId && atlasCodeImport.phase === "running")
    fetch(`/api/ai/code-import/${encodeURIComponent(jobId)}`, {
      method: "DELETE",
    }).catch(() => {});
  atlasCodeImportRoot()?.remove();
  window.removeEventListener("beforeunload", atlasCodeImportBeforeUnload);
  atlasCodeImport = null;
  document.getElementById("importFromCodeBtn")?.focus();
}

/** The files to send: uploaded files, plus pasted code as one more. */
function atlasCodeImportPayloadFiles() {
  const files = atlasCodeImport.files.map((file) => ({
    name: file.name,
    text: file.text,
  }));
  if (atlasCodeImport.pasted.trim())
    files.push({
      name: "",
      text: atlasCodeImport.pasted,
      ...(atlasCodeImport.language
        ? { language: atlasCodeImport.language }
        : {}),
    });
  return files;
}

async function atlasCodeImportPost(path, body) {
  const response = await fetch(path, {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch (_error) {
    payload = null;
  }
  return { ok: response.ok, status: response.status, body: payload || {} };
}

async function atlasCodeImportCheck() {
  const files = atlasCodeImportPayloadFiles();
  if (!files.length) {
    atlasCodeImport.error =
      "Paste code or choose a .sql, .py or .ipynb file first.";
    return atlasRenderCodeImport();
  }
  atlasCodeImport.error = "";
  atlasCodeImport.busy = true;
  atlasRenderCodeImport();
  try {
    const reply = await atlasCodeImportPost("/api/ai/code-scan", { files });
    if (!atlasCodeImport) return;
    if (!reply.ok) {
      atlasCodeImport.error =
        reply.body.detail ||
        "ATLAS couldn't read the code. Check the files and try again.";
    } else {
      atlasCodeImport.summary = reply.body;
      atlasCodeImport.phase = "summary";
    }
  } catch (_error) {
    if (atlasCodeImport)
      atlasCodeImport.error =
        "ATLAS couldn't reach the server. Check your connection and try again.";
  }
  if (!atlasCodeImport) return;
  atlasCodeImport.busy = false;
  atlasRenderCodeImport();
}

/** Starts a translation job. With answers, the old result stays until it's done. */
async function atlasCodeImportTranslate(answers = []) {
  const rerun = Boolean(answers.length && atlasCodeImport.outcome);
  atlasCodeImport.error = "";
  atlasCodeImport.rerunning = rerun;
  if (!rerun) atlasCodeImport.phase = "running";
  atlasCodeImport.stage = "reading";
  atlasCodeImport.startedAt = Date.now();
  atlasRenderCodeImport();
  setTimeout(() => {
    if (atlasCodeImport?.jobId || atlasCodeImport?.phase === "running")
      atlasRenderCodeImport();
  }, 3050);
  let reply;
  try {
    reply = await atlasCodeImportPost("/api/ai/code-import", {
      files: atlasCodeImportPayloadFiles(),
      answers,
    });
  } catch (_error) {
    reply = {
      ok: false,
      body: {
        detail:
          "ATLAS couldn't reach the server. Your code is still here: check your connection and try again.",
      },
    };
  }
  if (!atlasCodeImport) return;
  if (!reply.ok) {
    atlasCodeImport.error =
      reply.body.detail || atlasCodeImportOutcomeMessage();
    atlasCodeImport.rerunning = false;
    if (!rerun) atlasCodeImport.phase = "summary";
    return atlasRenderCodeImport();
  }
  atlasCodeImport.jobId = reply.body.jobId;
  atlasCodeImportPoll();
}

async function atlasCodeImportPoll() {
  if (!atlasCodeImport?.jobId) return;
  let body = null;
  try {
    const response = await fetch(
      `/api/ai/code-import/${encodeURIComponent(atlasCodeImport.jobId)}`,
      { cache: "no-store" },
    );
    body = await response.json();
  } catch (_error) {
    body = null;
  }
  if (!atlasCodeImport) return;
  if (!body || body.status === "running") {
    if (body?.stage && body.stage !== "queued")
      atlasCodeImport.stage = body.stage;
    atlasRenderCodeImport();
    atlasCodeImport.pollTimer = setTimeout(
      atlasCodeImportPoll,
      ATLAS_CODE_IMPORT_POLL_MS,
    );
    return;
  }
  atlasCodeImport.jobId = null;
  const rerun = atlasCodeImport.rerunning;
  atlasCodeImport.rerunning = false;
  if (body.status === "done" && body.outcome === "ok") {
    atlasCodeImport.outcome = body;
    atlasCodeImport.include = atlasCodeImportDefaultIncluded(body);
    atlasCodeImport.answers = {};
    atlasCodeImport.selected = null;
    atlasCodeImport.tab = "all";
    atlasCodeImport.phase = "review";
    atlasCodeImport.viewFiles = atlasCodeImportViewFiles(
      atlasCodeImportPayloadFiles(),
    );
    if (!atlasCodeImport.auditName)
      atlasCodeImport.auditName = atlasCodeImportDefaultName(
        atlasCodeImport.viewFiles.filter((_f, i) => atlasCodeImport.files[i]),
      );
  } else if (body.status !== "cancelled") {
    atlasCodeImport.error = atlasCodeImportOutcomeMessage(body);
    if (!rerun) atlasCodeImport.phase = "summary";
  } else if (!rerun) atlasCodeImport.phase = "summary";
  atlasRenderCodeImport();
  document.querySelector("[data-code-import-focus]")?.focus();
}

function atlasCodeImportCancelJob() {
  const jobId = atlasCodeImport?.jobId;
  if (!jobId) return;
  if (atlasCodeImport.pollTimer) clearTimeout(atlasCodeImport.pollTimer);
  fetch(`/api/ai/code-import/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  }).catch(() => {});
  atlasCodeImport.jobId = null;
  const rerun = atlasCodeImport.rerunning;
  atlasCodeImport.rerunning = false;
  if (!rerun) atlasCodeImport.phase = "summary";
  atlasRenderCodeImport();
}

/** Connect sources, create the draft audit, then open it. */
async function atlasCodeImportSave() {
  const s = atlasCodeImport;
  if (!s?.outcome || s.saving) return;
  const name = String(s.auditName || "").trim();
  if (!name) {
    s.error = "Enter a name for the audit.";
    atlasRenderCodeImport();
    return document.getElementById("codeImportAuditName")?.focus();
  }
  s.saving = true;
  s.error = "";
  atlasRenderCodeImport();
  const root = atlasCodeImportRoot();
  try {
    const payload = atlasCodeImportPayloadFiles();
    const audit = atlasCodeImportBuildAudit(s.outcome, s.include, s.viewFiles, {
      name,
      hashes: await atlasCodeImportHashes(payload),
      newId: typeof uid === "function" ? uid : undefined,
      legacyType: (stepType) =>
        (typeof ATLASStepTypeRuntime !== "undefined" &&
          ATLASStepTypeRuntime.definitionFor?.({ step_type: stepType })
            ?.legacyType) ||
        stepType,
    });
    const label =
      s.viewFiles.map((file) => file.name).join(", ") || "pasted code";
    // The source review opens its own dialog, under this one.
    if (root) root.hidden = true;
    const documents = await atlasReviewImportSources({}, [audit], label);
    if (!atlasCodeImport) return;
    if (!documents) {
      if (root) root.hidden = false;
      s.saving = false;
      s.error =
        "Source review was cancelled, so nothing was saved. Your review is still here.";
      atlasRenderCodeImport();
      atlasCodeImportFocusSave();
      return;
    }
    const result = await atlasImportAuditDocuments(
      documents,
      `Imported from code: ${label}`,
    );
    const created =
      result.imported?.[0]?.auditId ||
      result.imported?.[0]?.audit?.id ||
      documents[0].id;
    if (result.failed?.length && !result.imported?.length)
      throw new Error(
        result.failed[0]?.error || "The server didn't accept the audit.",
      );
    const steps = documents[0].steps.length;
    atlasCloseCodeImport();
    await atlasLoadDatabaseAudit(created);
    showSection("steps");
    status(
      `Created draft audit "${name}" with ${steps} step${steps === 1 ? "" : "s"} from code. Check its sources and steps next.`,
      "ok",
    );
  } catch (error) {
    if (!atlasCodeImport) return;
    if (root) root.hidden = false;
    s.saving = false;
    s.error = `The audit wasn't created: ${error.message} Your review is still here, so you can try again.`;
    atlasRenderCodeImport();
    atlasCodeImportFocusSave();
  }
}

/** Focus goes back to the save button when the workspace comes back. */
function atlasCodeImportFocusSave() {
  atlasCodeImportRoot()?.querySelector("[data-code-import-save]")?.focus();
}

async function atlasCodeImportAddFiles(fileList) {
  const added = [];
  for (const file of [...(fileList || [])]) {
    try {
      added.push({ name: file.name, text: await file.text() });
    } catch (_error) {
      atlasCodeImport.error = `${file.name} couldn't be read. Choose it again.`;
    }
  }
  if (!atlasCodeImport) return;
  atlasCodeImport.files.push(...added);
  atlasRenderCodeImport();
}

// ---- Rendering -------------------------------------------------------------------

function atlasRenderCodeImport() {
  const body = document.querySelector("[data-code-import-body]");
  if (!body || !atlasCodeImport) return;
  const s = atlasCodeImport;
  const leave = s.confirmLeave
    ? `<div class="code-import-leave" role="alertdialog" aria-labelledby="codeImportLeaveTitle" aria-describedby="codeImportLeaveBody"><p id="codeImportLeaveTitle" class="code-import-leave-title">Leave the code review?</p><p id="codeImportLeaveBody">The code isn't saved. You'll need to add it again to translate it.</p><div class="code-import-actions"><button type="button" class="btn secondary" data-code-import-stay>Keep reviewing</button><button type="button" class="btn danger" data-code-import-leave>Leave without saving</button></div></div>`
    : "";
  const error = s.error
    ? `<div class="code-import-error" role="alert">${atlasCodeImportIcon("warning")}<span>${atlasCodeImportEsc(s.error)}</span></div>`
    : "";
  const view =
    s.phase === "add"
      ? atlasCodeImportAddView()
      : s.phase === "summary"
        ? atlasCodeImportSummaryView()
        : s.phase === "running"
          ? atlasCodeImportRunningView()
          : atlasCodeImportReviewView();
  const keep = [".code-import-code", ".code-import-panel"].map((selector) => [
    selector,
    body.querySelector(selector)?.scrollTop || 0,
  ]);
  const samePhase = body.dataset.phase === s.phase;
  body.dataset.phase = s.phase;
  body.innerHTML = `${leave}${error}${view}`;
  if (samePhase)
    for (const [selector, top] of keep) {
      const pane = body.querySelector(selector);
      if (pane) pane.scrollTop = top;
    }
  if (s.phase === "review") atlasCodeImportScrollSelection();
}

function atlasCodeImportAddView() {
  const s = atlasCodeImport;
  const files = s.files.length
    ? `<ul class="code-import-files">${s.files
        .map(
          (file, i) =>
            `<li>${atlasCodeImportIcon("file-code")}<span>${atlasCodeImportEsc(file.name)}</span><button type="button" class="btn secondary small" data-code-import-remove="${i}" aria-label="Remove ${atlasCodeImportEsc(file.name)}">Remove</button></li>`,
        )
        .join("")}</ul>`
    : "";
  const language = (value, label) =>
    `<option value="${value}"${s.language === value ? " selected" : ""}>${label}</option>`;
  return `<p class="code-import-lead">Translate SQL Server or pandas code into logic steps. The code stays in this window: ATLAS doesn't save it.</p>
<div class="code-import-field"><label for="codeImportPaste">Paste code</label><textarea id="codeImportPaste" class="code-import-paste" rows="10" spellcheck="false" data-code-import-paste>${atlasCodeImportEsc(s.pasted)}</textarea></div>
<div class="code-import-row"><div class="code-import-field"><label for="codeImportLanguage">Pasted code language</label><select id="codeImportLanguage" data-code-import-language>${language("", "Detect automatically")}${language("sql", "SQL Server (T-SQL)")}${language("python", "Python (pandas)")}</select></div>
<div class="code-import-field"><span class="code-import-label" id="codeImportFilesLabel">Or upload files</span><label class="btn secondary import-label">${atlasCodeImportIcon("upload")}Choose files<input type="file" multiple accept="${ATLAS_CODE_IMPORT_ACCEPT}" data-code-import-files aria-describedby="codeImportFilesHint" /></label><span class="code-import-hint" id="codeImportFilesHint">.sql, .py, .ipynb or .txt. Up to 5 files.</span></div></div>
${files}
<div class="code-import-actions"><button type="button" class="btn secondary" data-code-import-close>Cancel</button><button type="button" class="btn primary" data-code-import-check${s.busy ? ' disabled aria-busy="true"' : ""}>${s.busy ? "Checking code…" : "Check code"}</button></div>`;
}

function atlasCodeImportSummaryView() {
  const summary = atlasCodeImport.summary || {};
  const masked = Object.entries(summary.masked || {})
    .filter(([, n]) => n)
    .map(
      ([kind, n]) =>
        `${n} ${{ number: "long number", email: "email", phone: "phone number", path: "home folder path" }[kind] || kind}${n === 1 ? "" : "s"}`,
    );
  const rows = (summary.files || [])
    .map(
      (file) =>
        `<tr><th scope="row">${atlasCodeImportEsc(file.name)}</th><td>${file.language === "sql" ? "SQL Server" : "pandas"}</td><td>${file.lines}</td><td>${file.statements}</td><td>${file.possiblyUnsupported || "None"}</td></tr>`,
    )
    .join("");
  const statements = (summary.files || []).reduce(
    (n, f) => n + (f.statements || 0),
    0,
  );
  const blocked = summary.blocked?.length
    ? `<div class="code-import-error" role="alert">${atlasCodeImportIcon("warning")}<span>${atlasCodeImportEsc(summary.blockedMessage)}</span></div>`
    : "";
  const tooLarge = summary.tooLarge
    ? `<div class="code-import-error" role="alert">${atlasCodeImportIcon("warning")}<span>${atlasCodeImportEsc(summary.tooLargeMessage)}</span></div>`
    : "";
  const nothing =
    !blocked && !tooLarge && !statements
      ? `<div class="code-import-notice" role="status">${atlasCodeImportIcon("warning")}<span>ATLAS couldn't find data steps in this code. It looks for SQL queries or pandas dataframes. Check the file is the audit's logic, not a helper module.</span></div>`
      : "";
  const canTranslate = !blocked && !tooLarge;
  return `${blocked}${tooLarge}${nothing}<h3 class="code-import-subhead">Before sending</h3>
<table class="code-import-table"><thead><tr><th scope="col">File</th><th scope="col">Language</th><th scope="col">Lines</th><th scope="col">Statements</th><th scope="col">Possibly unsupported</th></tr></thead><tbody>${rows}</tbody></table>
<p class="code-import-lead">${
    masked.length
      ? `${atlasCodeImportEsc(masked.join(", "))} will be hidden from the AI service and put back in the steps.`
      : "No personal values were found to hide."
  } Comments and notebook text are sent as context. Notebook outputs are never sent.</p>
<div class="code-import-actions"><button type="button" class="btn secondary" data-code-import-back>Change code</button><button type="button" class="btn primary" data-code-import-translate${canTranslate ? "" : ' disabled aria-describedby="codeImportBlockedReason"'}>Translate</button></div>${canTranslate ? "" : '<p class="code-import-hint" id="codeImportBlockedReason">Fix the code above and check it again to translate.</p>'}`;
}

function atlasCodeImportStageList() {
  const s = atlasCodeImport;
  const current = ATLAS_CODE_IMPORT_STAGES.findIndex((st) => st.id === s.stage);
  // The first 3 seconds show only the skeleton (plan §4.2).
  if (Date.now() - s.startedAt < 3000) return "";
  return `<ol class="code-import-stages">${ATLAS_CODE_IMPORT_STAGES.map(
    (stage, i) => {
      const state = i < current ? "done" : i === current ? "current" : "todo";
      const label = { done: "Done", current: "In progress", todo: "Waiting" }[
        state
      ];
      return `<li class="is-${state}"${state === "current" ? ' aria-current="step"' : ""}><span class="code-import-stage-name">${stage.label}</span><span class="code-import-stage-state">${label}</span></li>`;
    },
  ).join("")}</ol>`;
}

function atlasCodeImportRunningView() {
  return `<div class="code-import-running" aria-busy="true"><p class="code-import-lead" role="status" aria-live="polite">Translating your code. This can take a minute or two for long files.</p>${atlasCodeImportStageList()}<div class="code-import-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div><div class="code-import-actions"><button type="button" class="btn secondary" data-code-import-cancel data-code-import-focus>Cancel translation</button></div></div>`;
}

function atlasCodeImportStepCard(step, depth, outcome) {
  const s = atlasCodeImport;
  const held = outcome.held?.[step.ref] || [];
  const notes = atlasCodeImportNotes(outcome.roundTrip)[step.ref] || [];
  const english = outcome.english?.[step.ref] || "";
  const confidence =
    { high: "High", medium: "Medium", low: "Low" }[step.confidence] ||
    "Unknown";
  const selected = s.selected?.kind === "step" && s.selected.ref === step.ref;
  const lineHit =
    s.selected?.kind === "line" && s.selected.steps?.includes(step.ref);
  const included = s.include.has(step.ref);
  const orphan = included && !s.savedRefs?.has(step.ref);
  const spans = (step.spans || [])
    .map((span) => atlasCodeImportSpanLabel(span, s.viewFiles))
    .join("; ");
  const typeLabel =
    step.step_type === "step_type_needed"
      ? "Step type needed"
      : (typeof ATLASStepTypeRuntime !== "undefined" &&
          ATLASStepTypeRuntime.definitionFor?.(step)?.label) ||
        step.step_type;
  return `<li class="code-import-step${selected || lineHit ? " is-selected" : ""}${held.length ? " is-held" : ""}" style="--code-import-depth:${depth}" data-code-import-step="${atlasCodeImportEsc(step.ref)}" tabindex="${selected ? "0" : "-1"}" aria-selected="${selected ? "true" : "false"}" role="option">
<div class="code-import-step-head"><label class="code-import-include"><input type="checkbox" data-code-import-include="${atlasCodeImportEsc(step.ref)}"${included ? " checked" : ""} /><span>Include</span></label><span class="code-import-step-type">${atlasCodeImportEsc(step.branch === "else" ? `ELSE · ${typeLabel}` : typeLabel)}</span><span class="code-import-badge is-${step.confidence || "unknown"}">Confidence: ${confidence}</span></div>
<p class="code-import-step-title">${atlasCodeImportEsc(step.title || typeLabel)}</p>
${english ? `<p class="code-import-step-english">${atlasCodeImportEsc(english)}</p>` : ""}
${held.length ? `<div class="code-import-step-held">${atlasCodeImportIcon("warning")}<div><strong>Needs edit</strong><ul>${held.map((r) => `<li>${atlasCodeImportEsc(r)}</li>`).join("")}</ul></div></div>` : ""}
${notes.length ? `<div class="code-import-step-notes">${atlasCodeImportIcon("feedback")}<div><strong>Round trip</strong><ul>${notes.map((n) => `<li>${atlasCodeImportEsc(n)}</li>`).join("")}</ul></div></div>` : ""}
${step.note ? `<p class="code-import-step-why"><strong>Why:</strong> ${atlasCodeImportEsc(step.note)}</p>` : ""}
<p class="code-import-step-spans">${spans ? `From ${atlasCodeImportEsc(spans)}` : "No code lines linked"}</p>
${orphan ? `<p class="code-import-step-orphan">${atlasCodeImportIcon("warning")}<span>Won't be saved: ${step.step_type === "else" ? "its IF / THEN step" : "its parent step"} isn't included.</span></p>` : ""}</li>`;
}

/**
 * Steps in tree order with their depth: each step's THEN and ELSE steps right
 * after it, keeping the translation's order among siblings. A step whose
 * parent is missing sits at the top level.
 */
function atlasCodeImportStepTree(steps) {
  const list = steps || [];
  const refs = new Set(list.map((step) => step.ref));
  const children = new Map();
  for (const step of list) {
    const parent = refs.has(step.parentRef) ? step.parentRef : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(step);
  }
  const out = [];
  const seen = new Set();
  const walk = (parent, depth) => {
    for (const step of children.get(parent) || []) {
      if (seen.has(step.ref)) continue;
      seen.add(step.ref);
      out.push({ step, depth });
      walk(step.ref, depth + 1);
    }
  };
  walk(null, 0);
  for (const step of list)
    if (!seen.has(step.ref)) out.push({ step, depth: 0 });
  return out;
}

function atlasCodeImportRightPane(outcome) {
  const s = atlasCodeImport;
  const result = outcome.result;
  if (s.tab === "untranslated") {
    const items = result.untranslated || [];
    if (!items.length)
      return `<p class="code-import-empty">All the code was translated or explained.</p>`;
    return `<ul class="code-import-list">${items
      .map(
        (item) =>
          `<li class="code-import-untranslated"${item.spans?.[0] ? ` data-code-import-goto="${atlasCodeImportEsc(atlasCodeImportLineKey(item.spans[0].file || s.viewFiles[0]?.id, item.spans[0].cell ?? 1, item.spans[0].from))}"` : ""}>${atlasCodeImportIcon("warning")}<div><p><strong>${atlasCodeImportEsc(
            {
              io: "Reads or writes files",
              plot: "Chart",
              export: "Export",
              helper: "Helper code",
              dynamic_sql: "Dynamic SQL",
              unknown: "Not translated",
            }[item.kind] || "Not translated",
          )}</strong> · ${item.suggestion === "ignore" ? "Nothing to do" : "Add a step by hand"}</p><p>${atlasCodeImportEsc(item.reason)}</p>${item.spans?.length ? `<button type="button" class="btn secondary small code-import-goto">Show ${atlasCodeImportEsc(item.spans.map((span) => atlasCodeImportSpanLabel(span, s.viewFiles)).join("; "))}</button>` : ""}</div></li>`,
      )
      .join("")}</ul>`;
  }
  if (s.tab === "questions") {
    const questions = result.questions || [];
    if (!questions.length)
      return `<p class="code-import-empty">The translation has no questions for you.</p>`;
    return `<form class="code-import-questions" data-code-import-questions><p class="code-import-lead">Accept or change each suggested answer, then update the translation. The current steps stay until the new translation is ready.</p>${questions
      .map(
        (q) =>
          `<div class="code-import-field"><label for="codeImportQ-${atlasCodeImportEsc(q.id)}">${atlasCodeImportEsc(q.text)}</label><input id="codeImportQ-${atlasCodeImportEsc(q.id)}" type="text" maxlength="200" data-code-import-answer="${atlasCodeImportEsc(q.id)}" value="${atlasCodeImportEsc(s.answers[q.id] ?? q.suggestedAnswer ?? "")}" /></div>`,
      )
      .join(
        "",
      )}<div class="code-import-actions"><button type="submit" class="btn primary"${s.rerunning ? ' disabled aria-busy="true"' : ""}>${s.rerunning ? "Updating translation…" : "Update translation"}</button>${s.rerunning ? '<button type="button" class="btn secondary" data-code-import-cancel>Cancel update</button>' : ""}</div>${s.rerunning ? atlasCodeImportStageList() : ""}</form>`;
  }
  const tree = atlasCodeImportStepTree(result.steps).filter(
    ({ step }) =>
      s.tab !== "attention" || atlasCodeImportNeedsAttention(step, outcome),
  );
  if (!tree.length)
    return s.tab === "attention"
      ? `<p class="code-import-empty">No steps need attention.</p>`
      : `<p class="code-import-empty">No steps were translated. Check the Not translated tab, or answer the questions and update the translation.</p>`;
  return `<ul class="code-import-steps" role="listbox" aria-label="Proposed steps" data-code-import-steps>${tree
    .map(({ step, depth }) => atlasCodeImportStepCard(step, depth, outcome))
    .join("")}</ul>`;
}

function atlasCodeImportCodePane(outcome) {
  const s = atlasCodeImport;
  const lineMap = atlasCodeImportLineMap(outcome.result, s.viewFiles);
  const selectedLines = new Set();
  if (s.selected?.kind === "step") {
    const step = outcome.result.steps.find((x) => x.ref === s.selected.ref);
    const only = s.viewFiles.length === 1 ? s.viewFiles[0].id : null;
    for (const span of step?.spans || [])
      atlasCodeImportSpanKeys(span, only).forEach((key) =>
        selectedLines.add(key),
      );
  } else if (s.selected?.kind === "line") selectedLines.add(s.selected.key);
  const status = {
    translated: ["readiness-review", "Translated"],
    untranslated: ["warning", "Not translated"],
    differs: ["feedback", "Comment differs"],
  };
  return s.viewFiles
    .map((file) => {
      const cells = file.cells
        .map((cell) => {
          const heading =
            file.cells.length > 1
              ? `<p class="code-import-cell">Cell ${cell.index} · ${cell.kind === "code" ? "Code" : "Notes"}</p>`
              : "";
          const lines = cell.lines
            .map((text, i) => {
              const key = atlasCodeImportLineKey(file.id, cell.index, i + 1);
              const info = lineMap.get(key);
              const mark = info?.status ? status[info.status] : null;
              return `<li class="code-import-line${info?.status ? ` is-${info.status}` : ""}${selectedLines.has(key) ? " is-selected" : ""}" data-code-import-line="${key}" tabindex="-1"><span class="code-import-gutter">${mark ? `${atlasCodeImportIcon(mark[0])}<span>${mark[1]}</span>` : ""}</span><span class="code-import-lineno">${i + 1}</span><code>${atlasCodeImportEsc(text) || " "}</code></li>`;
            })
            .join("");
          return `${heading}<ol class="code-import-lines" aria-label="${atlasCodeImportEsc(file.name)}${file.cells.length > 1 ? ` cell ${cell.index}` : ""}">${lines}</ol>`;
        })
        .join("");
      return `<section class="code-import-file" aria-label="${atlasCodeImportEsc(file.name)}"><h3 class="code-import-file-name">${atlasCodeImportIcon("file-code")}${atlasCodeImportEsc(file.name)}</h3>${cells}</section>`;
    })
    .join("");
}

function atlasCodeImportReviewView() {
  const s = atlasCodeImport;
  const outcome = s.outcome;
  s.savedRefs = atlasCodeImportSavedRefs(outcome.result.steps, s.include);
  const saveCount = s.savedRefs.size;
  const counts = atlasCodeImportTabCounts(outcome);
  const steps = outcome.result.steps || [];
  const allHeld =
    steps.length && steps.every((step) => outcome.held?.[step.ref]?.length);
  const tabs = [
    ["all", "All", counts.all],
    ["attention", "Needs attention", counts.attention],
    ["untranslated", "Not translated", counts.untranslated],
    ["questions", "Questions", counts.questions],
  ]
    .map(
      ([id, label, n]) =>
        `<button type="button" role="tab" id="codeImportTab-${id}" aria-controls="codeImportPanel" aria-selected="${s.tab === id}" tabindex="${s.tab === id ? "0" : "-1"}" class="code-import-tab${s.tab === id ? " is-active" : ""}" data-code-import-tab="${id}">${label} <span class="code-import-count">${n}</span></button>`,
    )
    .join("");
  const banner = allHeld
    ? `<div class="code-import-notice" role="status">${atlasCodeImportIcon("warning")}<span>None of the steps could be checked. Answer the questions or fix them in the Logic Builder after import.</span></div>`
    : "";
  return `${banner}<div class="code-import-summary"><p>${atlasCodeImportEsc(outcome.result.summary || "")}</p><p class="code-import-hint">${atlasCodeImportEsc(outcome.roundTrip?.headline || "The round trip check runs on a single file with one code cell.")} <span role="status">${saveCount} of ${counts.all} steps will be saved.</span></p></div>
<div class="code-import-review">
<div class="code-import-code" role="region" aria-label="Code, with each line's translation status. Use the arrow keys to move and Enter to show a line's steps." tabindex="0" data-code-import-code>${atlasCodeImportCodePane(outcome)}</div>
<div class="code-import-side"><div class="code-import-tabs" role="tablist" aria-label="Filter the translation">${tabs}</div><div class="code-import-panel" id="codeImportPanel" role="tabpanel" aria-labelledby="codeImportTab-${s.tab}">${atlasCodeImportRightPane(outcome)}</div></div>
</div>
<div class="code-import-save"><div class="code-import-field"><label for="codeImportAuditName">Audit name</label><input id="codeImportAuditName" type="text" maxlength="120" data-code-import-name value="${atlasCodeImportEsc(s.auditName)}" aria-describedby="codeImportSaveHint" /></div><p class="code-import-hint" id="codeImportSaveHint">Creates a draft audit. You'll connect its sources next. The audit keeps a list of the code that wasn't translated, by line number, for follow-up.</p><div class="code-import-actions"><button type="button" class="btn secondary" data-code-import-close data-code-import-focus>Close</button><button type="button" class="btn primary" data-code-import-save${!saveCount || s.saving || s.rerunning ? ' disabled aria-describedby="codeImportSaveReason"' : ""}${s.saving ? ' aria-busy="true"' : ""}>${s.saving ? "Creating draft audit…" : `Create draft audit (${saveCount} step${saveCount === 1 ? "" : "s"})`}</button></div>${!saveCount ? '<p class="code-import-hint" id="codeImportSaveReason">Include at least one step to create an audit.</p>' : s.rerunning ? '<p class="code-import-hint" id="codeImportSaveReason">Wait for the updated translation to finish.</p>' : ""}</div>`;
}

function atlasCodeImportResetPanelScroll() {
  const panel = document.querySelector(".code-import-panel");
  if (panel) panel.scrollTop = 0;
}

/** Keeps the selection in view in both panes. */
function atlasCodeImportScrollSelection() {
  const sel = atlasCodeImport?.selected;
  if (!sel) return;
  const line = document.querySelector(".code-import-line.is-selected");
  line?.scrollIntoView?.({ block: "nearest" });
  const card = document.querySelector(".code-import-step.is-selected");
  card?.scrollIntoView?.({ block: "nearest" });
}

function atlasCodeImportSelectStep(ref, focus = true) {
  atlasCodeImport.selected = { kind: "step", ref };
  atlasRenderCodeImport();
  if (focus)
    document
      .querySelector(`[data-code-import-step="${CSS.escape(ref)}"]`)
      ?.focus();
}

function atlasCodeImportSelectLine(key, { keepTab = false } = {}) {
  const info = atlasCodeImportLineMap(
    atlasCodeImport.outcome.result,
    atlasCodeImport.viewFiles,
  ).get(key);
  atlasCodeImport.selected = { kind: "line", key, steps: info?.steps || [] };
  if (
    !keepTab &&
    info?.steps?.length &&
    !["all", "attention"].includes(atlasCodeImport.tab)
  ) {
    atlasCodeImport.tab = "all";
    atlasCodeImportResetPanelScroll();
  }
  atlasRenderCodeImport();
  document
    .querySelector(`[data-code-import-line="${CSS.escape(key)}"]`)
    ?.focus();
}

// ---- Events ----------------------------------------------------------------------

function atlasCodeImportOnClick(event) {
  if (!atlasCodeImport || !event.target.closest("[data-code-import-root]"))
    return;
  const t = event.target;
  if (t.closest("[data-code-import-close]"))
    return atlasRequestCloseCodeImport();
  if (t.closest("[data-code-import-stay]")) {
    atlasCodeImport.confirmLeave = false;
    return atlasRenderCodeImport();
  }
  if (t.closest("[data-code-import-leave]")) return atlasCloseCodeImport();
  if (t.closest("[data-code-import-check]")) return atlasCodeImportCheck();
  if (t.closest("[data-code-import-save]")) return atlasCodeImportSave();
  if (t.closest("[data-code-import-back]")) {
    atlasCodeImport.phase = "add";
    atlasCodeImport.error = "";
    return atlasRenderCodeImport();
  }
  if (t.closest("[data-code-import-translate]"))
    return atlasCodeImportTranslate();
  if (t.closest("[data-code-import-cancel]")) return atlasCodeImportCancelJob();
  const remove = t.closest("[data-code-import-remove]");
  if (remove) {
    atlasCodeImport.files.splice(Number(remove.dataset.codeImportRemove), 1);
    return atlasRenderCodeImport();
  }
  const tab = t.closest("[data-code-import-tab]");
  if (tab) {
    atlasCodeImport.tab = tab.dataset.codeImportTab;
    atlasCodeImportResetPanelScroll();
    atlasRenderCodeImport();
    return document
      .getElementById(`codeImportTab-${atlasCodeImport.tab}`)
      ?.focus();
  }
  if (t.closest("[data-code-import-include]")) return;
  const step = t.closest("[data-code-import-step]");
  if (step) return atlasCodeImportSelectStep(step.dataset.codeImportStep);
  const goto = t
    .closest(".code-import-goto")
    ?.closest("[data-code-import-goto]");
  if (goto)
    return atlasCodeImportSelectLine(goto.dataset.codeImportGoto, {
      keepTab: true,
    });
  const line = t.closest("[data-code-import-line]");
  if (line) return atlasCodeImportSelectLine(line.dataset.codeImportLine);
}

function atlasCodeImportOnChange(event) {
  if (!atlasCodeImport) return;
  const t = event.target;
  if (t.matches?.("[data-code-import-files]")) {
    atlasCodeImportAddFiles(t.files);
    t.value = "";
  } else if (t.matches?.("[data-code-import-language]"))
    atlasCodeImport.language = t.value;
  else if (t.matches?.("[data-code-import-include]")) {
    const ref = t.dataset.codeImportInclude;
    if (t.checked) atlasCodeImport.include.add(ref);
    else atlasCodeImport.include.delete(ref);
    atlasRenderCodeImport();
    document
      .querySelector(`[data-code-import-include="${CSS.escape(ref)}"]`)
      ?.focus();
  }
}

function atlasCodeImportOnInput(event) {
  if (!atlasCodeImport) return;
  const t = event.target;
  if (t.matches?.("[data-code-import-paste]")) atlasCodeImport.pasted = t.value;
  else if (t.matches?.("[data-code-import-name]"))
    atlasCodeImport.auditName = t.value;
  else if (t.matches?.("[data-code-import-answer]"))
    atlasCodeImport.answers[t.dataset.codeImportAnswer] = t.value;
}

function atlasCodeImportOnSubmit(event) {
  if (
    !atlasCodeImport ||
    !event.target.matches?.("[data-code-import-questions]")
  )
    return;
  event.preventDefault();
  if (atlasCodeImport.rerunning) return;
  const answers = atlasCodeImportAnswers(
    atlasCodeImport.outcome?.result?.questions,
    atlasCodeImport.answers,
  );
  atlasCodeImportTranslate(answers);
}

function atlasCodeImportOnKeydown(event) {
  if (!atlasCodeImport || !atlasCodeImportRoot()) return;
  const t = event.target;
  if (event.key === "Escape") {
    event.preventDefault();
    if (atlasCodeImport.confirmLeave) {
      atlasCodeImport.confirmLeave = false;
      return atlasRenderCodeImport();
    }
    return atlasRequestCloseCodeImport();
  }
  if (event.key === "Tab") return atlasCodeImportTrapFocus(event);
  const tab = t.closest?.("[data-code-import-tab]");
  if (tab && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
    const tabs = [...document.querySelectorAll("[data-code-import-tab]")];
    const next =
      tabs[
        (tabs.indexOf(tab) +
          (event.key === "ArrowRight" ? 1 : -1) +
          tabs.length) %
          tabs.length
      ];
    event.preventDefault();
    atlasCodeImport.tab = next.dataset.codeImportTab;
    atlasCodeImportResetPanelScroll();
    atlasRenderCodeImport();
    return document
      .getElementById(`codeImportTab-${atlasCodeImport.tab}`)
      ?.focus();
  }
  const step = t.closest?.("[data-code-import-step]");
  if (step && ["ArrowDown", "ArrowUp"].includes(event.key) && t === step) {
    const cards = [...document.querySelectorAll("[data-code-import-step]")];
    const next =
      cards[cards.indexOf(step) + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    if (next) atlasCodeImportSelectStep(next.dataset.codeImportStep);
    return;
  }
  const line = t.closest?.("[data-code-import-line]");
  if (line && t === line) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      return atlasCodeImportSelectLine(line.dataset.codeImportLine);
    }
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      const lines = [...document.querySelectorAll("[data-code-import-line]")];
      const next =
        lines[lines.indexOf(line) + (event.key === "ArrowDown" ? 1 : -1)];
      event.preventDefault();
      next?.focus();
    }
  }
}

/** Tab cycles inside the workspace. */
function atlasCodeImportTrapFocus(event) {
  const root = atlasCodeImportRoot();
  const focusable = [
    ...root.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select, textarea, [tabindex="0"]',
    ),
  ].filter((el) => el.getClientRects().length);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/** The code pane: the first line takes focus from Tab, arrows move inside. */
function atlasCodeImportOnFocusIn(event) {
  const pane = event.target.closest?.("[data-code-import-code]");
  if (!pane || event.target !== pane) return;
  const line =
    pane.querySelector(".code-import-line.is-selected") ||
    pane.querySelector("[data-code-import-line]");
  line?.focus();
}

if (typeof document !== "undefined" && document.addEventListener) {
  if (/^https?:$/.test(String(globalThis.location?.protocol || "")))
    atlasLoadCodeImportStatus();
  document.addEventListener("click", (event) => {
    if (event.target.closest?.("#importFromCodeBtn")) atlasOpenCodeImport();
    else atlasCodeImportOnClick(event);
  });
  document.addEventListener("change", atlasCodeImportOnChange);
  document.addEventListener("input", atlasCodeImportOnInput);
  document.addEventListener("submit", atlasCodeImportOnSubmit);
  document.addEventListener("keydown", atlasCodeImportOnKeydown);
  document.addEventListener("focusin", atlasCodeImportOnFocusIn);
}
