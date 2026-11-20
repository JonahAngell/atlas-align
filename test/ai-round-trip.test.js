import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exportAuditCode } from "../src/ai/code/export-sandbox.js";
import {
  exportedStepSpans,
  factsFor,
  roundTrip,
} from "../src/ai/code/round-trip.js";
import {
  CATEGORIES,
  codeSignature,
  compareSignatures,
} from "../src/ai/code/signature.js";
import { sqlFacts } from "../src/ai/code/facts/sql.js";
import { pythonFacts } from "../src/ai/code/facts/python.js";

const G1 = new URL("fixtures/code-import/g1/", import.meta.url);
const read = (file) => readFileSync(new URL(file, G1), "utf8");
const manifest = JSON.parse(read("manifest.json"));
const TODAY = manifest.exportDate;

function original(entry, language) {
  const code = read(language === "sql" ? entry.sql : entry.python);
  const audit = JSON.parse(read(entry.expected));
  const { stepNumbers } = exportAuditCode(audit, { today: TODAY });
  return {
    audit,
    original: { language, facts: factsFor(language, code), file: "f1" },
    stepSpans: exportedStepSpans(code, stepNumbers, "f1"),
  };
}

test("every G1 script round-trips through its own audit with no notes", () => {
  for (const entry of manifest.scripts)
    for (const language of ["sql", "python"]) {
      const { audit, original: code, stepSpans } = original(entry, language);
      const result = roundTrip({
        original: code,
        audit,
        stepSpans,
        today: TODAY,
      });
      assert.deepEqual(result.notes, {}, `${entry.id} ${language}`);
      assert.deepEqual(result.general, [], `${entry.id} ${language}`);
      assert.equal(result.matched, result.total);
      assert.match(result.headline, /^Structural match: (\d+) of \1 steps\.$/);
    }
});

test("T-SQL and pandas exports of one audit share a signature", () => {
  // Sources are left out: the SQL header names a few files that aren't in
  // the audit's source list. One column ATLAS names differently per dialect
  // is allowed for.
  for (const entry of manifest.scripts) {
    const { sources } = JSON.parse(read(entry.expected));
    const a = codeSignature(sqlFacts(read(entry.sql)), { sources });
    const b = codeSignature(pythonFacts(read(entry.python)), { sources });
    const diff = compareSignatures(a, b);
    for (const category of CATEGORIES.filter((c) => c !== "sources")) {
      const off = diff[category].missing.length + diff[category].extra.length;
      assert.ok(off <= 2, `${entry.id} ${category}: ${off} differences`);
    }
  }
});

test("a changed filter value and join type become notes on those steps", () => {
  const entry = manifest.scripts.find((s) => s.id === "dcl-it210");
  for (const language of ["sql", "python"]) {
    const { audit, original: code, stepSpans } = original(entry, language);
    const changed = structuredClone(audit);
    const filter = changed.steps.find((s) => s.params?.compare_value === "Y");
    filter.params.compare_value = "N";
    filter.params.conditions_json = filter.params.conditions_json.replace(
      /"compareValue":"Y"/,
      '"compareValue":"N"',
    );
    const join = changed.steps.find((s) => s.step_type === "join");
    join.params.join_type = "INNER JOIN";

    const result = roundTrip({
      original: code,
      audit: changed,
      stepSpans,
      today: TODAY,
    });
    assert.ok(result.notes[filter.id]?.length >= 2, `${language} filter`);
    assert.ok(
      result.notes[filter.id].some((n) =>
        /"tax exemption indicator != y"/i.test(n),
      ),
      language,
    );
    assert.ok(
      result.notes[join.id]?.some((n) => /inner join/.test(n)),
      language,
    );
    assert.equal(result.total - result.matched, 2, language);
    assert.deepEqual(result.general, [], language);
  }
});

test("blank tests read the same in T-SQL and pandas", () => {
  const sql = codeSignature(
    sqlFacts(
      "SELECT * FROM t WHERE NOT (NULLIF(LTRIM(RTRIM([a])), '') IS NULL)",
    ),
  );
  const py = codeSignature(
    pythonFacts(
      'mask = df["a"].fillna("").astype(str).str.strip().eq("")\ndf = df[~mask]',
    ),
  );
  assert.deepEqual(
    sql.filters.map((f) => f.key),
    py.filters.map((f) => f.key),
  );
});
