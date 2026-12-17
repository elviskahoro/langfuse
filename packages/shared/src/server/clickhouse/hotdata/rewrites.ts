/**
 * Interim SQL rewrites for gaps in Hotdata's clickhouse dialect. Each one maps
 * to an upstream issue (hotdata-dev/hotdata-cli) and a tracking issue in this
 * repo; delete the rewrite when the upstream issue closes.
 */

const splitQuoted = (sql: string): { text: string; quoted: boolean }[] => {
  const out: { text: string; quoted: boolean }[] = [];
  let i = 0;
  let buf = "";
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") {
      if (buf) out.push({ text: buf, quoted: false });
      buf = "";
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "\\") j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      out.push({ text: sql.slice(i, j + 1), quoted: true });
      i = j + 1;
    } else {
      buf += c;
      i++;
    }
  }
  if (buf) out.push({ text: buf, quoted: false });
  return out;
};

/** Split the top-level comma-separated args starting just after `(` at `start`. */
const parseArgs = (
  s: string,
  start: number,
): { args: string[]; end: number } | undefined => {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") {
      if (depth === 0) {
        args.push(cur.trim());
        return { args, end: i };
      }
      depth--;
    }
    if (c === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  return undefined;
};

/** Replace calls `name(a, b)` using `fn`, innermost-safe by recursing on args. */
const rewriteCall = (
  s: string,
  name: string,
  arity: number,
  fn: (args: string[]) => string,
): string => {
  const re = new RegExp(`\\b${name}\\s*\\(`, "i");
  let out = "";
  let rest = s;
  for (;;) {
    const m = re.exec(rest);
    if (!m) return out + rest;
    const open = m.index + m[0].length;
    const parsed = parseArgs(rest, open);
    if (!parsed || parsed.args.length !== arity) {
      out += rest.slice(0, open);
      rest = rest.slice(open);
      continue;
    }
    const args = parsed.args.map((a) => rewriteCall(a, name, arity, fn));
    out += rest.slice(0, m.index) + fn(args);
    rest = rest.slice(parsed.end + 1);
  }
};

const BARE_IDENT = /^[A-Za-z_][\w]*$/;

export function rewriteForHotdata(sql: string): string {
  // Hide string literals behind placeholders so rewrites never touch them and
  // call arguments containing literals stay contiguous.
  const lits: string[] = [];
  let t = splitQuoted(sql)
    .map(({ text, quoted }) => {
      if (!quoted) return text;
      lits.push(text);
      return `\u0000${lits.length - 1}\u0000`;
    })
    .join("");
  // hotdata-cli#388: bitAnd/bitOr/bitXor are not mapped.
  t = rewriteCall(t, "bitAnd", 2, ([a, b]) => `((${a}) & (${b}))`);
  t = rewriteCall(t, "bitOr", 2, ([a, b]) => `((${a}) | (${b}))`);
  t = rewriteCall(t, "bitXor", 2, ([a, b]) => `((${a}) # (${b}))`);
  // hotdata-cli#387: mapContains is not defined.
  t = rewriteCall(t, "mapContains", 2, ([m, k]) => `(${m}[${k}] IS NOT NULL)`);
  // hotdata-cli#391: array set predicates and functional operators.
  t = rewriteCall(t, "hasAny", 2, ([a, b]) => `arrays_overlap(${a}, ${b})`);
  t = rewriteCall(t, "hasAll", 2, ([a, b]) => `array_has_all(${a}, ${b})`);
  t = rewriteCall(t, "divide", 2, ([a, b]) => `((${a}) / (${b}))`);
  t = rewriteCall(t, "plus", 2, ([a, b]) => `((${a}) + (${b}))`);
  t = rewriteCall(t, "minus", 2, ([a, b]) => `((${a}) - (${b}))`);
  t = rewriteCall(t, "multiply", 2, ([a, b]) => `((${a}) * (${b}))`);
  t = rewriteCall(t, "negate", 1, ([a]) => `(-(${a}))`);
  // hotdata-cli#408: `x IN ({p: Array(T)})` and `x IN {p: Array(T)}` fail type
  // coercion; has(array, x) is equivalent for a single array parameter.
  t = t.replace(
    /([\w."]+)\s+(NOT\s+)?IN\s*\(?\s*(\{\s*\w+\s*:\s*Array\([^}]*\})\s*\)?/gi,
    (_m, x: string, not: string | undefined, p: string) =>
      `${not ? "NOT " : ""}has(${p}, ${x})`,
  );
  // hotdata-cli#409: OrNull only differs from the plain aggregate in
  // ClickHouse on empty input, where SQL aggregates already return NULL.
  t = rewriteCall(t, "maxOrNull", 1, ([a]) => `max(${a})`);
  t = rewriteCall(t, "minOrNull", 1, ([a]) => `min(${a})`);
  // hotdata-cli#394: indexHint only steers MergeTree index use; it never
  // changes results, so it is always true here.
  t = rewriteCall(t, "indexHint", 1, () => "true");
  // hotdata-cli#386: LIMIT n BY loses identifier case; quote bare names.
  t = t.replace(
    /\bLIMIT\s+(\d+)(\s+OFFSET\s+\d+)?\s+BY\s+([\w\s,."]+?)(?=\s+(?:SETTINGS|FORMAT|UNION|LIMIT|OFFSET)\b|\s*\)|\s*$|;)/gi,
    (_m, n, off, cols: string) =>
      `LIMIT ${n}${off ?? ""} BY ${cols
        .split(",")
        .map((c) => (BARE_IDENT.test(c.trim()) ? `"${c.trim()}"` : c.trim()))
        .join(", ")}`,
  );
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i) => lits[Number(i)]);
}
