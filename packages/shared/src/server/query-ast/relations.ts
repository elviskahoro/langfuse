import {
  AliasNode,
  IdentifierNode,
  TableNode,
  type JoinNode,
  type JoinType,
  type OperationNode,
  type SelectQueryNode,
} from "kysely";

import { FinalTableNode, unwrapFinalTable } from "./nodes";

/**
 * One FROM item or JOIN table of a select, as every pass and the compiler
 * read it:
 *
 *     scores as s final  →  { source: scores, table: scores, alias: "s" }
 *     (select …) as sub  →  { source: (select …), alias: "sub" }
 *
 * FINAL wraps the aliased item, so one FINAL and then one alias are peeled.
 * Any other nesting (an alias around FINAL, FINAL around FINAL) stays in
 * `source`, which is then neither a table nor a subquery, and the tenancy
 * pass rejects it.
 */
export type Relation = {
  /** The item as the select holds it: `scores as s final`. */
  node: OperationNode;
  /** What the item reads: a table, a subquery, raw SQL or a table function. */
  source: OperationNode;
  /** `source` when it is a table reference, schema-qualified or not. */
  table?: TableNode;
  /** The alias, when it is a plain name. */
  alias?: string;
};

/** The FROM items of `node`, then its JOIN tables. */
export function selectRelations(node: SelectQueryNode): Relation[] {
  return [
    ...(node.from?.froms ?? []),
    ...(node.joins ?? []).map((join) => join.table),
  ].map(describeRelation);
}

/** `the select from "s"`, by its first named relation, else `a select`. */
export function selectLabel(node: SelectQueryNode): string {
  const from = selectRelations(node)
    .map(({ alias, table }) => alias ?? table?.table.identifier.name)
    .find(Boolean);
  return from ? `the select from "${from}"` : "a select";
}

/** A select-list item aliased by a plain name: `<expr> as x`. */
export function isPlainAlias(
  selection: OperationNode,
): selection is AliasNode & { alias: IdentifierNode } {
  return AliasNode.is(selection) && IdentifierNode.is(selection.alias);
}

/**
 * Join types that never null-extend the chain on their left, so a condition on
 * the joined item in their ON filters that item: an INNER join drops both
 * sides' non-matching rows, a LEFT join null-extends the joined item's. A
 * project condition there scopes the item, and a conjunct narrows its dedup
 * seek.
 */
export const ON_SCOPABLE_JOINS: ReadonlySet<JoinType> = new Set([
  "InnerJoin",
  "LeftJoin",
]);

/**
 * Join types whose ON clause drops non-matching rows of the chain on their
 * left: an INNER join drops both sides', a RIGHT join only the left side's.
 * Neither null-extends its own item.
 */
const LEFT_FILTERING_JOINS: ReadonlySet<JoinType> = new Set([
  "InnerJoin",
  "RightJoin",
]);

/**
 * Whether a join of the select can null-extend one of its items: return a row
 * where the item has no match, its columns filled with defaults (`''` for a
 * String, since `join_use_nulls` is off). In `a join b join c`, which reads
 * `((a join b) join c)`:
 * - a LEFT or FULL join null-extends its own item (`b` for `join b`);
 * - a RIGHT or FULL join null-extends every item before it (`a`, `b` for
 *   `join c`);
 * - any other join type counts as null-extending, so callers fail closed.
 *
 * @param joinsAfter the joins that follow the item in the chain: for `a` in
 *   `a join b join c`, `[join b, join c]`; for `b`, `[join c]`
 * @param join the item's own join; absent for the FROM item
 */
export function canNullExtend(
  joinsAfter: ReadonlyArray<JoinNode>,
  join?: JoinNode,
): boolean {
  const keptByOwnJoin =
    join === undefined || LEFT_FILTERING_JOINS.has(join.joinType);
  const keptByJoinsAfter = joinsAfter.every(({ joinType }) =>
    ON_SCOPABLE_JOINS.has(joinType),
  );
  return !(keptByOwnJoin && keptByJoinsAfter);
}

/**
 * The clause where a condition on one item of a select's join chain filters
 * that item, while the rows a join null-extends it in stay. An ON condition
 * filters only the side its join can null-extend, so:
 * - an INNER or LEFT join's item: its own ON;
 * - the FROM item, or a RIGHT join's item, that no join null-extends: WHERE;
 * - the FROM item, or a RIGHT join's item, that a later join null-extends:
 *   the ON of the first later INNER or RIGHT join, which has the item on its
 *   left side. A LEFT join in between keeps the item's rows and is skipped;
 * - none: a FULL join's item, or an item a FULL join null-extends before any
 *   INNER or RIGHT join, since a FULL join's ON filters neither side. Any
 *   other join type has none too, so callers fail closed.
 *
 * In `a right join b left join c right join d`: `a` → the ON of `join b`,
 * `b` → the ON of `join d`, `c` → its own ON, `d` → WHERE.
 *
 * @param joins the select's joins, in order
 * @param item the item's position: 0 for the FROM item, `i` for the table of
 *   `joins[i - 1]`
 * @returns `"where"`, the index into `joins` of the join whose ON filters the
 *   item, or `undefined` when no clause does
 */
export function filteringClause(
  joins: ReadonlyArray<JoinNode>,
  item: number,
): "where" | number | undefined {
  const own = item === 0 ? undefined : joins[item - 1];
  if (own !== undefined && ON_SCOPABLE_JOINS.has(own.joinType)) {
    return item - 1;
  }
  if (own !== undefined && own.joinType !== "RightJoin") return undefined;
  const joinsAfter = joins.slice(item);
  if (!canNullExtend(joinsAfter, own)) return "where";
  // A later join is neither INNER nor LEFT, so `first` is at least 0.
  const first = joinsAfter.findIndex(({ joinType }) => joinType !== "LeftJoin");
  return LEFT_FILTERING_JOINS.has(joinsAfter[first].joinType)
    ? item + first
    : undefined;
}

export function describeRelation(node: OperationNode): Relation {
  const withoutFinal = FinalTableNode.is(node) ? unwrapFinalTable(node) : node;
  const aliased = AliasNode.is(withoutFinal) ? withoutFinal : undefined;
  const source = aliased ? aliased.node : withoutFinal;
  return {
    node,
    source,
    table: TableNode.is(source) ? source : undefined,
    alias:
      aliased && IdentifierNode.is(aliased.alias)
        ? aliased.alias.name
        : undefined,
  };
}
