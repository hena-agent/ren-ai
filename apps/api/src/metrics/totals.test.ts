import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { migrate } from "../database.ts";
import { readTotals } from "./totals.ts";

test("reading totals defaults to the total dimension or the requested breakdown", async () => {
  const rows = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* migrate;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO metric_total(day, step, dimension, value, count) VALUES
          ('2026-01-01', 'visit', 'total', '', 3),
          ('2026-01-01', 'visit', 'source', 'friends', 2)`;
        const query = { from: "2026-01-01", to: "2026-01-01" };
        return {
          total: yield* readTotals(query),
          source: yield* readTotals({ ...query, breakdown: "source" }),
        };
      }),
    ).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
  expect(rows.total).toEqual([
    { day: "2026-01-01", step: "visit", dimension: "total", value: "", count: 3 },
  ]);
  expect(rows.source).toEqual([
    { day: "2026-01-01", step: "visit", dimension: "source", value: "friends", count: 2 },
  ]);
});
