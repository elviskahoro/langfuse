# Hotdata gaps found by running Langfuse's query corpus

Corpus: 166 SQL templates extracted from `packages/shared`, `web`, `worker` (`extract.py`; `${...}` interpolations replaced by `1`, so ~47 are fragments and ignored). Tables created from `schema.py` (one typed sample row each, so all timestamps load as Utf8). Run: `run.ts` -> `results.json`. Before rewrites 45/166 pass (21/46 interpolation-free); with the `IN`-array and `OrNull` rewrites 64/166 (32/46). Remaining failures are mostly fragments, `1` placeholders in boolean positions and sample-data type artifacts.

Tracked upstream: hotdata-dev/cli#408 (IN array), #409 (combinators), #410 (SEMI/ANTI/ASOF), #411 (CAST Array(Tuple)); fork issues #1-#4.

Real gaps, by frequency (rewrite or upstream issue each):

- 16: `col IN ({ids: Array(String)})` fails with "compare Utf8View with List(Utf8View)". The Langfuse idiom for every id-list filter.
- Combinators unsupported: `maxOrNull`, `minOrNull`, `sumMap`, `groupUniqArrayArrayIf`.
- `CAST(x AS Array(...))` and `CAST(` in other positions; `FINAL` before `ARRAY JOIN`.
- `LIMIT n BY ... LIMIT m`; SEMI/ANTI/ASOF joins.
- Array params must be sent as ClickHouse literal text (`encodeParams` in client.ts).

Likely sample-data artifacts (not gaps): timestamp arithmetic on Utf8 columns, `SELECT *` + GROUP BY wildcard errors.
