import { describe, expect, it } from "vitest";
import { rewriteForHotdata as r } from "./rewrites";

describe("rewriteForHotdata", () => {
  it("rewrites bitAnd, including nested and inside other calls", () => {
    expect(r("SELECT 1 WHERE bitAnd(Flags, 1) = 0")).toBe(
      "SELECT 1 WHERE ((Flags) & (1)) = 0",
    );
    expect(r("x AND bitAnd(f(a, b), bitAnd(c, 2)) > 0")).toBe(
      "x AND ((f(a, b)) & (((c) & (2)))) > 0",
    );
  });
  it("leaves string literals alone", () => {
    expect(r("SELECT 'bitAnd(a, b)' , bitOr(a, b)")).toBe(
      "SELECT 'bitAnd(a, b)' , ((a) | (b))",
    );
  });
  it("rewrites mapContains", () => {
    expect(r("WHERE mapContains(LogAttributes, 'k')")).toBe(
      "WHERE (LogAttributes['k'] IS NOT NULL)",
    );
  });
  it("quotes LIMIT BY identifiers", () => {
    expect(
      r(
        "SELECT a FROM t ORDER BY b LIMIT 1 BY ServiceName, SpanId SETTINGS x = 1",
      ),
    ).toBe(
      'SELECT a FROM t ORDER BY b LIMIT 1 BY "ServiceName", "SpanId" SETTINGS x = 1',
    );
    expect(r("SELECT a FROM t LIMIT 5")).toBe("SELECT a FROM t LIMIT 5");
  });

  it("rewrites array predicates and functional operators", () => {
    expect(r("WHERE hasAny(a, array('x', 'y'))")).toBe(
      "WHERE arrays_overlap(a, array('x', 'y'))",
    );
    expect(r("WHERE hasAll(a, b)")).toBe("WHERE array_has_all(a, b)");
    expect(r("SELECT divide(sum(a), count(b))")).toBe(
      "SELECT ((sum(a)) / (count(b)))",
    );
    expect(r("SELECT negate(plus(a, 1))")).toBe("SELECT (-(((a) + (1))))");
  });

  it("turns indexHint into true, including subquery arguments", () => {
    expect(
      r(
        "WHERE x = 1 AND indexHint((_part, _part_offset) IN (SELECT tuple(_part, _part_offset) FROM t))",
      ),
    ).toBe("WHERE x = 1 AND true");
  });
});
