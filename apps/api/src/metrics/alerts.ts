import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";

const adminPage = (path: string) => `https://admin.renai.im/${path}`;
const conversations = adminPage("conversations");
const firstContacts = adminPage("first-contacts");
const waitlist = adminPage("waitlist");

/** How one kind of Alert reads in Admin. */
type AlertKind = {
  readonly detail: string;
  readonly url: string;
};

/** Keys ending in ":" cover every Alert raised for one record, such as `greeting:<registration>`. */
const alertKinds = new Map<string, AlertKind>([
  [
    "executor-unavailable",
    {
      detail: "대화 실행 서버(api-msg) 상태 확인에 실패했습니다.",
      url: conversations,
    },
  ],
  [
    "messaging-unavailable",
    {
      detail: "iMessage 연결 상태를 확인해 주세요.",
      url: conversations,
    },
  ],
  [
    "screen-locked",
    {
      detail: "메시징 화면이 잠겨 있습니다.",
      url: conversations,
    },
  ],
  [
    "disk-nearly-full",
    {
      detail: "실행 서버의 디스크 여유 공간이 부족합니다.",
      url: conversations,
    },
  ],
  [
    "provider-failing",
    {
      detail: "모델 제공자 오류로 대화 응답이 10분 넘게 실패하고 있습니다.",
      url: conversations,
    },
  ],
  [
    "go-cap",
    {
      detail: "사용 한도에 도달해 대화 응답을 보류했습니다. 15분마다 다시 확인합니다.",
      url: conversations,
    },
  ],
  [
    "conversation-turn-failing:",
    {
      detail: "한 대화의 응답이 반복해서 실패했거나, 메시지를 보낸 뒤 실패해 확인이 필요합니다.",
      url: conversations,
    },
  ],
  [
    "unexpected-tool",
    {
      detail: "OpenCode가 페르소나에게 허용되지 않은 도구를 제공했습니다.",
      url: conversations,
    },
  ],
  [
    "greeting:",
    {
      detail: "첫 인사에 실패했거나 전송 결과가 불확실합니다.",
      url: firstContacts,
    },
  ],
  [
    "joins-failing",
    {
      detail: "최근 한 시간 동안 시스템 원인으로 등록이 3회 이상 실패했습니다.",
      url: waitlist,
    },
  ],
  [
    "notification-cap",
    {
      detail: "시간당 30건 한도로 등록 안내를 생략했습니다.",
      url: waitlist,
    },
  ],
]);
const unlisted: AlertKind = {
  detail: "대화 실행에 문제가 발생했습니다. 관리 화면에서 확인해 주세요.",
  url: conversations,
};
const describe = (name: string) =>
  alertKinds.get(name) ?? alertKinds.get(name.replace(/:.*/, ":")) ?? unlisted;

/** The caller owns the transaction so the state change commits atomically. */
export const changeAlert = (name: string, raised: boolean) =>
  Effect.gen(function* () {
    if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(name)) return;
    const sql = yield* SqlClient.SqlClient;
    if (raised) {
      const { detail, url } = describe(name);
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT OR IGNORE INTO application_alert(name, raised_at, detail, url) VALUES (${name}, ${now}, ${detail}, ${url})`;
      return;
    }
    yield* sql`DELETE FROM application_alert WHERE name = ${name}`;
  });
