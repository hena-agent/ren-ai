import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, test } from "vitest";
import { alertRequests, applicationAlerts } from "./alerts.ts";
import { migrate } from "./database.ts";
import type { ApplicationStore } from "./application-store.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.scoped(migrate.pipe(Effect.andThen(effect))).pipe(
      Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
    ),
  );

test("alerts are durable, deduplicated and never store private detail", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const alerts = yield* applicationAlerts;
      yield* alerts.raise("bad name", "private prompt");
      yield* alerts.raise("provider-failing", "private prompt");
      yield* alerts.raise("provider-failing");
      yield* alerts.clear("missing");
      expect(yield* sql`SELECT name, raised_at, detail, url FROM application_alert`).toEqual([
        {
          name: "provider-failing",
          raised_at: 0,
          detail: "모델 제공자 오류로 대화 응답이 10분 넘게 실패하고 있습니다.",
          url: "https://admin.renai.im/conversations",
        },
      ]);
      const restarted = yield* applicationAlerts;
      yield* restarted.raise("provider-failing");
      yield* restarted.clear("provider-failing");
      yield* restarted.clear("provider-failing");
      expect(yield* sql`SELECT name FROM application_alert`).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test.each([
  ["executor-unavailable", "대화 실행 서버(api-msg) 상태 확인에 실패했습니다.", "conversations"],
  ["messaging-unavailable", "iMessage 연결 상태를 확인해 주세요.", "conversations"],
  ["screen-locked", "메시징 화면이 잠겨 있습니다.", "conversations"],
  ["disk-nearly-full", "실행 서버의 디스크 여유 공간이 부족합니다.", "conversations"],
  [
    "provider-failing",
    "모델 제공자 오류로 대화 응답이 10분 넘게 실패하고 있습니다.",
    "conversations",
  ],
  [
    "go-cap",
    "사용 한도에 도달해 대화 응답을 보류했습니다. 15분마다 다시 확인합니다.",
    "conversations",
  ],
  [
    "conversation-turn-failing:ses_1",
    "한 대화의 응답이 반복해서 실패했거나, 메시지를 보낸 뒤 실패해 확인이 필요합니다.",
    "conversations",
  ],
  [
    "unexpected-tool",
    "OpenCode가 페르소나에게 허용되지 않은 도구를 제공했습니다.",
    "conversations",
  ],
  ["greeting:registration-1", "첫 인사에 실패했거나 전송 결과가 불확실합니다.", "first-contacts"],
  ["joins-failing", "최근 한 시간 동안 시스템 원인으로 등록이 3회 이상 실패했습니다.", "waitlist"],
  ["notification-cap", "시간당 30건 한도로 등록 안내를 생략했습니다.", "waitlist"],
  ["constructor", "대화 실행에 문제가 발생했습니다. 관리 화면에서 확인해 주세요.", "conversations"],
])("the %s Alert stores its safe detail and Admin link", async (name, detail, path) => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const alerts = yield* applicationAlerts;
      yield* alerts.raise(name);
      expect(yield* sql`SELECT detail, url FROM application_alert`).toEqual([
        { detail, url: `https://admin.renai.im/${path}` },
      ]);
      yield* alerts.clear(name);
      expect(yield* sql`SELECT name FROM application_alert`).toEqual([]);
    }),
  );
});

const changes = (alerts: readonly { name: string; raised: boolean }[]) =>
  JSON.stringify({ alerts });

test("monitor reports authenticate, reject malformed changes and commit every change together", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const context = yield* Effect.context<SqlClient.SqlClient>();
      const store = fromPartial<ApplicationStore>({
        run: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          Effect.runPromise(Effect.provide(effect, context)),
      });
      const handler = alertRequests(store, "management-secret");
      const report = (body: string, authorization = "Bearer management-secret", method = "POST") =>
        Effect.promise(() =>
          handler(
            new Request("https://app/management/alerts", {
              method,
              headers: { authorization },
              ...(method === "POST" && { body }),
            }),
          ),
        );
      expect((yield* report(changes([]), "Bearer wrong")).status).toBe(401);
      const rejected = yield* report("", "Bearer management-secret", "GET");
      expect(rejected.status).toBe(405);
      expect(rejected.headers.get("Allow")).toBe("POST");
      for (const malformed of ["{", JSON.stringify({ alerts: [{ name: "x", raised: "yes" }] })])
        expect((yield* report(malformed)).status).toBe(400);
      const raised = [
        { name: "executor-unavailable", raised: true },
        { name: "disk-nearly-full", raised: true },
      ];
      expect((yield* report(changes(raised))).status).toBe(204);
      expect((yield* report(changes(raised))).status).toBe(204);
      expect(yield* sql`SELECT name FROM application_alert ORDER BY name`).toEqual([
        { name: "disk-nearly-full" },
        { name: "executor-unavailable" },
      ]);
      expect(
        (yield* report(changes([{ name: "executor-unavailable", raised: false }]))).status,
      ).toBe(204);
      expect(yield* sql`SELECT name FROM application_alert`).toEqual([
        { name: "disk-nearly-full" },
      ]);
    }),
  );
});
