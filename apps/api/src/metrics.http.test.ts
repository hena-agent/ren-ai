import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test, vi } from "vitest";
import { MetricTotal, discoveryNotice } from "@ren-ai/onboarding";
import { captureDiagnostics } from "../test/diagnostics.test-helper.ts";
import {
  metricsFixture as fixture,
  activityRequest as request,
  visitActivity as report,
  visitSource as source,
} from "../test/metrics-http.test-helper.ts";
import { waitlistNotifications } from "./discovery/notifications.ts";
import { fakeMessages } from "@ren-ai/imsg/testing";

afterEach(() => vi.restoreAllMocks());

test("activity intake, registration attribution and range reads reject invalid inputs without leaking private data", async () => {
  const f = await fixture();
  const diagnostics = captureDiagnostics();
  try {
    expect((await f.call(`/management/metrics?from=${f.day}&to=${f.day}`)).status).toBe(401);
    expect(
      (
        await f.call("/management/metrics", {
          method: "POST",
          headers: { Authorization: "Bearer test" },
        })
      ).status,
    ).toBe(405);
    const invalid = await f.call("/management/metrics?from=private-name&to=2026-01-01", {
      headers: { Authorization: "Bearer test" },
    });
    expect(invalid.status).toBe(400);
    expect((await f.browser(request("x".repeat(2049)))).status).toBe(413);
    expect((await f.browser(request({ ...report, handle: "private-handle" }))).status).toBe(400);
    const visit = await f.browser(request(report));
    expect(visit.status).toBe(204);
    expect(visit.headers.get("X-Visit-Country")).toBe("KR");
    expect(
      (
        await f.browser(
          request({ ...report, step: "like", persona: "sora", visitCountry: "KR" }, "US"),
        )
      ).status,
    ).toBe(204);
    expect((await f.register("+821012345678", { source, visitCountry: "KR" })).status).toBe(200);
    expect((await f.register("+821012345678", { source })).status).toBe(200);
    const country = await f.read("country");
    expect(country.totals.filter((row) => row.dimension === "country")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: "visit", value: "KR", count: 1 }),
        expect.objectContaining({ step: "join", value: "KR", count: 1 }),
        expect.objectContaining({ step: "like", value: "KR", count: 1 }),
      ]),
    );
    const personas = await f.read("persona");
    expect(personas.personas).toEqual(
      expect.arrayContaining([expect.objectContaining({ step: "join", value: "sora", count: 1 })]),
    );
    expect((await f.read()).totals.filter((row) => row.step === "join")).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    const log = diagnostics.logs.join("\n");
    expect(log).toContain(invalid.headers.get("X-Request-ID"));
    expect(log).toContain("range.validate");
    expect(log).toContain("activity.validate");
    expect(log).not.toMatch(/private-name|private-handle|821012345678/);
  } finally {
    diagnostics.restore();
    await f.close();
  }
});

test("Metrics read failures remain correlated", async () => {
  const f = await fixture();
  const diagnostics = captureDiagnostics();
  try {
    f.activity.mockResolvedValue(new Response(null, { status: 503 }));
    const failed = await f.call(`/management/metrics?from=${f.day}&to=${f.day}`, {
      headers: { Authorization: "Bearer test" },
    });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ requestId: failed.headers.get("X-Request-ID") });
    f.activity.mockImplementation(f.browser);
    expect((await f.read()).totals).toEqual([]);
    const logs = diagnostics.logs.join("\n");
    expect(logs).toContain(failed.headers.get("X-Request-ID")!);
  } finally {
    diagnostics.restore();
    await f.close();
  }
});

test("activity cardinality is bounded across arbitrary steps without sacrificing totals", async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 258; index++)
      expect(
        (
          await f.browser(
            request({
              ...report,
              step: "like",
              source: { ...source, campaign: String(index) },
              persona: `p${index}`,
            }),
          )
        ).status,
      ).toBe(204);
    const response = await f.browser(
      new Request(`https://activity.test/?from=${f.day}&to=${f.day}&breakdown=source`),
    );
    const rows = Schema.decodeUnknownSync(Schema.Array(MetricTotal))(await response.json());
    expect(rows).toHaveLength(257);
    expect(rows.find((row) => row.value === "other")?.count).toBe(2);
    expect((await f.read()).totals).toEqual([
      expect.objectContaining({ step: "like", count: 258 }),
    ]);
  } finally {
    await f.close();
  }
});

test("system join failures raise a safe Alert even for test handles and clear after an hour without a failure", async () => {
  const f = await fixture();
  const diagnostics = captureDiagnostics();
  try {
    expect((await f.mark(true)).status).toBe(200);
    f.catalog.mockRejectedValue(new Error("private-name private-upstream"));
    for (let index = 0; index < 3; index++)
      expect((await f.register("+821012345678")).status).toBe(503);
    const raised = await f.read();
    expect(raised.totals).toEqual([]);
    expect(raised.alerts).toEqual([
      expect.objectContaining({ name: "joins-failing", url: "https://admin.renai.im/waitlist" }),
    ]);
    await f.store.metricsTick("join-alert-delivery");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3_600_001);
    await f.store.metricsTick("join-alert-clear");
    expect((await f.read()).alerts).toEqual([]);
    expect(diagnostics.logs.join("\n")).not.toMatch(/821012345678|private-name|private-upstream/);
  } finally {
    diagnostics.restore();
    await f.close();
  }
});

test("marking removes cost history, unmarking counts only new entries, and removal retains that cost", async () => {
  const f = await fixture();
  try {
    expect((await f.register("+821012345678", { source })).status).toBe(200);
    await f.store.run(
      f.directory.create({
        handle: "+821012345678",
        locale: "ko",
        consentVersion: discoveryNotice.version,
        consentLanguage: "ko",
        personaID: "sora",
        sessionID: "ses_cost",
      }),
    );
    const now = Date.now();
    const usage = (id: string, at: number, cost: number) =>
      f.store.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO usage_entry(id, session_id, source, started_at, outcome, cost) VALUES (${id}, 'ses_cost', 'message', ${at}, 'succeeded', ${cost})`;
        }),
      );
    await usage("before", now, 1);
    expect((await f.read()).cost).toEqual([expect.objectContaining({ cost: 1, conversations: 1 })]);
    expect((await f.mark(true)).status).toBe(200);
    await usage("test", now + 1, 2);
    expect((await f.read()).cost).toEqual([]);
    const unmarked = Date.now();
    expect((await f.mark(false)).status).toBe(200);
    await usage("late", now, 3);
    await usage("after", unmarked + 1000, 4);
    expect((await f.read()).cost).toEqual([expect.objectContaining({ cost: 4, conversations: 1 })]);
    const removed = await f.call("/operator/remove", {
      method: "POST",
      headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "+821012345678" }),
    });
    expect(removed.status).toBe(200);
    expect((await f.read()).cost).toEqual([expect.objectContaining({ cost: 4, conversations: 1 })]);
  } finally {
    await f.close();
  }
});

test("Notification cap Alerts raise on a skipped delivery and clear when the hour has room", async () => {
  const f = await fixture();
  const fake = fakeMessages();
  try {
    for (let index = 0; index < 31; index++)
      expect((await f.register(`+8210${10000000 + index}`)).status).toBe(200);
    const notifications = await f.store.run(
      waitlistNotifications({
        notify: fake.messages.notify,
        notificationStatus: fake.messages.notificationStatus,
        availability: (handle) =>
          fake.messages
            .availability(handle)
            .pipe(Effect.map((result) => ({ ...result, requestId: crypto.randomUUID() }))),
      }),
    );
    await f.store.run(notifications.tick);
    await f.store.run(notifications.tick);
    expect((await f.read()).alerts).toEqual([
      expect.objectContaining({ name: "notification-cap" }),
    ]);
    await f.store.metricsTick("notification-cap");
    expect((await f.read()).alerts).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3_600_001);
    await f.store.metricsTick("notification-cap-clear");
    expect((await f.read()).alerts).toEqual([]);
  } finally {
    await f.close();
  }
});
