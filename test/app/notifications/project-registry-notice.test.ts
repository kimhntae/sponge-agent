/**
 * T-1520 — 프로젝트 목록(projects.json)을 못 읽었다는 보고를 소유자 알림으로 바꾸는 객체.
 * 한 번 규칙은 store 의 전이가 맡고, 이 객체는 연결 전 보고를 보류했다가 연결 때 보낸다. 전송 실패는 로그만.
 */
import { describe, expect, it } from "vitest";
import { ProjectRegistryNotice } from "../../../src/app/notifications/project-registry-notice.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";

const FILE = "/data/state/projects.json";

function make() {
  const logger = new InMemoryStructuredLogger();
  const notice = new ProjectRegistryNotice({ text: gatewayText("ko").projectRegistryUnreadable(FILE), logger });
  const sent: string[] = [];
  return { notice, logger, sent, send: (text: string) => void sent.push(text) };
}

const failures = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((e) => e.event === "projects.registry.notice_failed");

describe("ProjectRegistryNotice (T-1520)", () => {
  it("N1 연결 전 보고는 보류됐다가 connect 때 한 번 나가고, 문구에 파일 경로가 있다", () => {
    const { notice, sent, send } = make();
    notice.report();
    expect(sent).toEqual([]);
    notice.connect(send);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(FILE);
    notice.connect(send);
    expect(sent).toHaveLength(1);
  });

  it("N2 연결 뒤 보고는 바로 나간다", () => {
    const { notice, sent, send } = make();
    notice.connect(send);
    notice.report();
    expect(sent).toHaveLength(1);
  });

  it("N3 전송이 reject 해도 보고는 던지지 않고 실패 로그 1건", async () => {
    const { notice, logger } = make();
    notice.connect(() => Promise.reject(new Error("telegram down")));
    expect(() => notice.report()).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(failures(logger)).toHaveLength(1);
  });

  it("N3 전송이 동기로 던져도 보고·연결이 던지지 않고 실패 로그 1건", () => {
    const { notice, logger } = make();
    notice.report();
    expect(() =>
      notice.connect(() => {
        throw new Error("boom");
      }),
    ).not.toThrow();
    expect(failures(logger)).toHaveLength(1);
  });
});
