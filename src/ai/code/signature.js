/**
 * A structural signature of what code does, in the same terms for T-SQL and
 * pandas: sources, joins, filters, assigned columns, column rules (the tests
 * in CASE WHEN and np.where), dedupes, sorts and unions. The round trip (plan §3.6) compares two signatures.
 *
 * Every item keeps the { file, cell, line } it came from, so a difference can
 * be pinned to a step.
 */

export const CATEGORIES = Object.freeze([
  "sources",
  "joins",
  "filters",
  "assigned",
  "rules",
  "dedupes",
  "sorts",
  "unions",
]);

const OPS = {
  "=": "=",
  "==": "=",
  "<>": "!=",
  "!=": "!=",
  "<": "<",
  ">": ">",
  "<=": "<=",
  ">=": ">=",
  in: "in",
  "not in": "not in",
  "is null": "is null",
  "is not null": "is not null",
  like: "like",
  "not like": "not like",
  contains: "like",
  "starts with": "like",
  "ends with": "like",
  matches: "like",
  between: "between",
};
const INVERSE = {
  "=": "!=",
  "!=": "=",
  "<": ">=",
  ">=": "<",
  ">": "<=",
  "<=": ">",
  in: "not in",
  "not in": "in",
  "is null": "is not null",
  "is not null": "is null",
  like: "not like",
  "not like": "like",
};
const JOIN_TYPES = {
  inner: "inner",
  left: "left",
  right: "right",
  full: "outer",
  outer: "outer",
  cross: "cross",
};
const FILE_EXTENSION = /\.(xlsx|xlsm|xls|csv|txt|parquet|json)$/i;

export const normName = (value) =>
  String(value ?? "")
    .trim()
    .replace(FILE_EXTENSION, "")
    .replace(/^dbo\./i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

const normValue = (value) => {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(normValue).sort().join(",");
  return String(value).trim();
};

function normOp(op, negated) {
  const base = OPS[String(op || "").toLowerCase()] ?? null;
  if (!base) return null;
  return negated ? (INVERSE[base] ?? `not ${base}`) : base;
}

const where = (item) => ({
  file: item.file ?? null,
  cell: item.cell ?? 1,
  line: item.line ?? 0,
});

/**
 * Resolves source names. `sources` is the audit's source list; a code name
 * (codeName) wins, then the source name. Aliases resolve to the same name,
 * because ATLAS's export sometimes joins by alias.
 */
function sourceResolver(sources = []) {
  const map = new Map();
  for (const source of sources) {
    const canonical = normName(source.codeName || source.name || source.alias);
    for (const key of [source.name, source.alias, source.codeName, source.file])
      if (key) map.set(normName(key), canonical);
  }
  return (name) => map.get(normName(name)) ?? normName(name);
}

function filterItem(condition, at, column = normName) {
  let op = normOp(condition.op, condition.negated);
  // = '' after trimming is ATLAS's "is blank": the same test as IS NULL on
  // NULLIF(TRIM(x), '').
  if (
    (op === "=" || op === "!=") &&
    condition.value === "" &&
    !condition.compareColumn &&
    !condition.variable
  )
    op = op === "=" ? "is null" : "is not null";
  if (!condition.column || !op) return null;
  let value = condition.compareColumn
    ? `[${column(condition.compareColumn)}]`
    : condition.variable
      ? `@${condition.variable}`
      : normValue(condition.values ?? condition.value);
  // LIKE '%x%' and .str.contains("x") test the same thing.
  if (op === "like" || op === "not like") value = value.replace(/^%|%$/g, "");
  const name = column(condition.column);
  return { ...at, column: name, op, value, key: `${name} ${op} ${value}` };
}

/** Every table, alias and data set name, so "a.b.Pers.No." can lose "a.b.". */
function qualifiers(facts) {
  const names = new Set(facts.identifiers.tables.map(normName));
  for (const d of facts.datasets || []) if (d.name) names.add(normName(d.name));
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        if ((key === "alias" || key === "table") && typeof inner === "string")
          names.add(normName(inner));
        else walk(inner);
      }
  };
  walk(facts.statements);
  const sorted = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  return (column) => {
    const name = normName(column);
    const prefix = sorted.find((q) => name.startsWith(`${q}.`));
    return prefix ? name.slice(prefix.length + 1) : name;
  };
}

/**
 * After a join, ATLAS names the right side's copy of a column "col_alias"
 * (merge suffixes in pandas, [col] AS [col_alias] in T-SQL). Each export
 * refers to one or the other, so the suffix is dropped on both sides.
 */
function suffixStripper(suffixes) {
  const list = suffixes.filter(Boolean).map(normName);
  return (name) => {
    const plain = normName(name);
    const suffix = list.find(
      (s) => plain.endsWith(s) && plain.length > s.length,
    );
    return suffix ? plain.slice(0, -suffix.length) : plain;
  };
}

function sqlSignature(facts, resolve) {
  const sig = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  const at = (s) => where(s);
  const unqualify = qualifiers(facts);
  const column = suffixStripper(
    facts.statements.flatMap((unit) =>
      (unit.joins || []).map((join) => `_${join.alias || join.table}`),
    ),
  );
  for (const table of facts.identifiers.tables)
    sig.sources.push({ line: 0, name: resolve(table), key: resolve(table) });
  for (const unit of facts.statements) {
    for (const join of unit.joins || []) {
      const type = JOIN_TYPES[join.type];
      if (!type) continue;
      const keys = (join.on || [])
        .filter((pair) => pair.left && pair.right && pair.op === "=")
        .filter((pair) => !/^[@'⟨\d]/.test(pair.right))
        .map((pair) => [pair.left, pair.right].map(unqualify).sort().join("="))
        .sort();
      sig.joins.push({
        ...at({ ...unit, line: join.line ?? unit.line }),
        type,
        keys,
        key: `${type} ${keys.join(",")}`,
      });
    }
    const windows = new Set(
      (unit.windows || []).map((w) => normName(w.alias)).filter(Boolean),
    );
    const dedupeColumn = unit.dedupe
      ? (unit.where || []).find((c) => c.op === "=" && String(c.value) === "1")
          ?.column
      : null;
    for (const condition of [...(unit.where || []), ...(unit.having || [])]) {
      if (dedupeColumn && condition.column === dedupeColumn) continue;
      const item = filterItem(condition, at(unit), column);
      if (item) sig.filters.push(item);
    }
    for (const output of unit.outputs || []) {
      if (!output.name || !output.expression) continue;
      if (windows.has(normName(output.name))) continue;
      // [x] AS [x_suffix] after a join keeps both sides' columns; pandas
      // does the same with merge suffixes, so it isn't a new column.
      const plain = !output.case && !(output.functions || []).length;
      const first = normName(output.columns?.[0]);
      if (plain && first && normName(output.name).startsWith(`${first}_`))
        continue;
      sig.assigned.push({
        ...at(unit),
        column: normName(output.name),
        key: normName(output.name),
      });
      for (const condition of output.when || []) {
        const item = filterItem(condition, at(unit), column);
        if (item)
          sig.rules.push({
            ...item,
            target: normName(output.name),
            key: `${normName(output.name)} when ${item.key}`,
          });
      }
    }
    if (unit.dedupe) {
      const keys = unit.dedupe.partitionBy.map(normName).sort();
      const keep = unit.dedupe.keep === "none" ? "none" : "one";
      sig.dedupes.push({
        ...at(unit),
        keys,
        keep,
        key: `${keys.join(",")} ${keep}`,
      });
    } else if (unit.distinct) {
      sig.dedupes.push({ ...at(unit), keys: ["*"], keep: "one", key: "* one" });
    }
    if ((unit.orderBy || []).length) {
      const columns = unit.orderBy.map(
        (o) => `${normName(o.column)}${o.descending ? " desc" : ""}`,
      );
      sig.sorts.push({ ...at(unit), columns, key: columns.join(",") });
    }
    for (const op of unit.setOps || [])
      sig.unions.push({
        ...at(unit),
        key: op.startsWith("union") ? "union" : op,
      });
  }
  return sig;
}

function pythonSignature(facts, resolve) {
  const sig = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  const column = suffixStripper(
    facts.statements.flatMap((st) =>
      st.kind === "merge" ? st.merge.suffixes || [] : [],
    ),
  );
  for (const table of facts.identifiers.tables)
    sig.sources.push({ line: 0, name: resolve(table), key: resolve(table) });
  for (const st of facts.statements) {
    const at = where(st);
    if (st.kind === "merge") {
      const m = st.merge;
      const type = JOIN_TYPES[String(m.how || "").toLowerCase()];
      if (!type) continue;
      const pairs = m.on.length
        ? m.on.map((k) => [k, k])
        : m.leftOn.map((k, i) => [k, m.rightOn[i] ?? k]);
      const keys = pairs.map((p) => p.map(normName).sort().join("=")).sort();
      sig.joins.push({ ...at, type, keys, key: `${type} ${keys.join(",")}` });
    }
    if (st.kind === "filter" && !st.selects) {
      for (const condition of st.conditions || []) {
        const item = filterItem(condition, at, column);
        if (item) sig.filters.push(item);
      }
      for (const name of st.dropna || [])
        sig.filters.push({
          ...at,
          column: column(name),
          op: "is not null",
          value: "",
          key: `${column(name)} is not null `,
        });
    }
    // df["x"] = df.get("x", "") only makes sure the column exists.
    const ensures =
      st.kind === "assign_column" &&
      st.format?.includes("get") &&
      st.columns.length === 1 &&
      st.columns[0] === st.column;
    const assigned = ensures
      ? []
      : st.kind === "assign_column" || st.kind === "conditional_column"
        ? [st.column, ...(st.columnsWritten || [])]
        : st.kind === "rename"
          ? Object.values(st.renames || {})
          : [];
    if (st.kind === "conditional_column")
      for (const condition of st.conditions || []) {
        const item = filterItem(condition, at, column);
        if (item)
          sig.rules.push({
            ...item,
            target: normName(st.column),
            key: `${normName(st.column)} when ${item.key}`,
          });
      }
    for (const name of assigned.filter(Boolean))
      sig.assigned.push({ ...at, column: normName(name), key: normName(name) });
    if (st.kind === "dedupe") {
      const keys = (st.subset.length ? st.subset : ["*"]).map(normName).sort();
      const keep = st.keep === false ? "none" : "one";
      sig.dedupes.push({ ...at, keys, keep, key: `${keys.join(",")} ${keep}` });
    }
    if (st.kind === "sort") {
      const ascending = Array.isArray(st.ascending)
        ? st.ascending
        : st.by.map(() => st.ascending !== false);
      const columns = st.by.map(
        (c, i) => `${normName(c)}${ascending[i] === false ? " desc" : ""}`,
      );
      sig.sorts.push({ ...at, columns, key: columns.join(",") });
    }
    if (st.kind === "concat" && Number(st.axis) === 0)
      for (let i = 1; i < Math.max(2, st.inputs.length); i += 1)
        sig.unions.push({ ...at, key: "union" });
  }
  return sig;
}

/** The signature of one file's facts. */
export function codeSignature(facts, { sources = [] } = {}) {
  const resolve = sourceResolver(sources);
  const sig =
    facts.language === "sql"
      ? sqlSignature(facts, resolve)
      : pythonSignature(facts, resolve);
  const seen = new Set();
  sig.sources = sig.sources.filter((s) => !seen.has(s.key) && seen.add(s.key));
  return sig;
}

/**
 * Multiset difference per category: what `a` has that `b` lacks, and the
 * reverse. Returns { [category]: { missing: [...a only], extra: [...b only],
 * matched: n } }.
 */
export function compareSignatures(a, b) {
  const out = {};
  for (const category of CATEGORIES) {
    const left = [...a[category]];
    const right = [...b[category]];
    let matched = 0;
    const missing = [];
    for (const item of left) {
      const index = right.findIndex((other) => other.key === item.key);
      if (index < 0) missing.push(item);
      else {
        right.splice(index, 1);
        matched += 1;
      }
    }
    out[category] = { matched, missing, extra: right };
  }
  return out;
}
