/**
 * T-1518 — 조립된 `holdUndelivered` 가 실제 보관함에 `notice` 한 건을 넣는다: 등록된 프로젝트만, 자르지 않고,
 * 이 빌드가 스키마대로 읽는 모양으로(모델 글 표시 `format` 은 T-2014). run 하나가 예약 결과를 한 건 넘게 밀어내지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUndeliveredKeeper } from "../../../../src/entrypoints/gateway/assembly/telegram.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { MISSED_INBOX_MAX_ITEMS } from "../../../../src/contracts/gateway/missed-notifications.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

let dataDir: string;
beforeEach(() => {
  dataDir = makeTempDir("sponge-undelivered-");
});
afterEach(() => {
  cleanupDir(dataDir);
});

function assemble() {
  const logger = new InMemoryStructuredLogger();
  const projectStore = new ProjectStore({ dataDir });
  projectStore.createProject({ name: "daily", tone: "concise and natural." });
  const inboxFor = () =>
    new MissedInbox({
      projectDir: (id) => projectStore.projectDir(id),
      inboxFile: (id) => projectStore.missedInboxFile(id),
      takenFile: (id) => projectStore.missedInboxTakenFile(id),
      logger,
    });
  const missedInbox = inboxFor();
  const keep = createUndeliveredKeeper({ projectStore, missedInbox, now: () => 42 });
  return { projectStore, missedInbox, inboxFor, keep };
}

const KEY = chatIdToSessionKey(9301, "daily");

describe("createUndeliveredKeeper (T-1518)", () => {
  it("T-1518 W1 T-2014 B7 등록된 프로젝트의 키면 notice 한 건을 자르지 않고 모델 글로 표시해 넣는다", () => {
    const { missedInbox, keep } = assemble();
    const text = `head\n${"가".repeat(9000)}`;
    expect(keep(KEY, text)).toBe(true);
    expect(missedInbox.take("daily")?.items).toEqual([{ kind: "notice", sessionKey: KEY, text, ts: 42, format: "markdown" }]);
  });

  it("T-1518 W2 등록 안 된 프로젝트의 키면 false 이고 아무것도 넣지 않는다", () => {
    const { missedInbox, keep } = assemble();
    const key = chatIdToSessionKey(9301, "nowhere");
    expect(keep(key, "text")).toBe(false);
    expect(missedInbox.take("nowhere")).toBeUndefined();
    expect(missedInbox.take("daily")).toBeUndefined();
  });

  it("T-1518 W3 넣은 보관함 파일은 새 인스턴스가 스키마대로 읽고 격리하지 않는다", () => {
    const { projectStore, inboxFor, keep } = assemble();
    keep(KEY, "rest of reply");
    const fresh = inboxFor().take("daily");
    expect(fresh?.items.map((i) => i.kind)).toEqual(["notice"]);
    const dir = path.dirname(projectStore.missedInboxFile("daily"));
    expect(fs.readdirSync(dir).some((f) => f.includes(".corrupt-"))).toBe(false);
  });

  it("T-1518 W5 예약 결과가 상한 직전까지 찼어도 run 하나는 한 건만 차지해 밀려나는 것이 없다", () => {
    const { missedInbox, keep } = assemble();
    for (let i = 0; i < MISSED_INBOX_MAX_ITEMS - 1; i += 1) {
      missedInbox.append("daily", { kind: "cronResult", sessionKey: KEY, text: `result ${i}`, ts: i });
    }
    keep(KEY, "rest of a three-segment reply");
    const taken = missedInbox.take("daily");
    expect(taken?.items).toHaveLength(MISSED_INBOX_MAX_ITEMS);
    expect(taken?.dropped).toBe(0);
  });
});
