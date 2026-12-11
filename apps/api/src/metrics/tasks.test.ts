import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test, vi } from "vitest";
import { migrate } from "../database.ts";
import { metricsTasks } from "./tasks.ts";

test("a failing metric task stays correlated, backs off durably and retries on the next alarm", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const requestId = crypto.randomUUID();
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* migrate;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE metric_join_failure`;
          yield* metricsTasks(requestId);
          const failed = yield* sql<
            { name: string; attempts: number }[]
          >`SELECT name, attempts FROM application_work WHERE name = 'metric-alerts'`;
          yield* metricsTasks(requestId);
          yield* sql`CREATE TABLE metric_join_failure(id INTEGER PRIMARY KEY, at INTEGER NOT NULL)`;
          yield* sql`UPDATE application_work SET due = 0 WHERE name = 'metric-alerts'`;
          yield* metricsTasks(requestId);
          const retried = yield* sql<
            { name: string; attempts: number }[]
          >`SELECT name, attempts FROM application_work WHERE name = 'metric-alerts'`;
          return { failed, retried };
        }),
      ).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    );
    expect(result.failed).toEqual([{ name: "metric-alerts", attempts: 1 }]);
    expect(result.retried).toEqual([]);
    const logs = stderr.mock.calls.map(([line]) => String(line)).join("");
    expect(logs).toContain(requestId);
    expect(logs).toContain('"operation":"metrics.task"');
    expect(logs).toContain('"stage":"metric-alerts"');
  } finally {
    stderr.mockRestore();
  }
});
