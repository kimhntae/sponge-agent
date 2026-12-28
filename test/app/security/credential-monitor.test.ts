import { describe, it, expect } from "vitest";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";
import { CredentialDetectedError } from "../../../src/contracts/security/monitor.js";
import { makeLogger } from "../../helpers/logger.js";

describe("자격증명 모니터", () => {
  it("scan()은 깨끗한 텍스트에서 void 반환", () => {
    const monitor = new CredentialMonitor();
    expect(() => monitor.scan("hello, no secrets")).not.toThrow();
  });

  it("자격증명 감지 시 scan()이 CredentialDetectedError throw", () => {
    const monitor = new CredentialMonitor();
    expect(() => monitor.scan("key: sk-ant-api03-abcdefghijklmnopqrstu")).toThrow(CredentialDetectedError);
  });

  it("error.name === CredentialDetectedError", () => {
    expect.assertions(1); // the assertion lives in `catch`, so no throw must fail the case
    const monitor = new CredentialMonitor();
    try {
      monitor.scan("key: sk-ant-api03-abcdefghijklmnopqrstu");
    } catch (err) {
      expect((err as Error).name).toBe("CredentialDetectedError");
    }
  });

  it("error.patternName === anthropic_api_key", () => {
    expect.assertions(1); // the assertion lives in `catch`, so no throw must fail the case
    const monitor = new CredentialMonitor();
    try {
      monitor.scan("key: sk-ant-api03-abcdefghijklmnopqrstu");
    } catch (err) {
      expect((err as CredentialDetectedError).patternName).toBe("anthropic_api_key");
    }
  });

  it("scan()이 logger.warn('credential.detected', { patternName }) 호출", () => {
    const logger = makeLogger();
    const monitor = new CredentialMonitor(logger);
    try {
      monitor.scan("key: sk-ant-api03-abcdefghijklmnopqrstu");
    } catch {
      // expected
    }
    expect(logger.warn).toHaveBeenCalledWith("credential.detected", { patternName: "anthropic_api_key" });
  });

  it("logger 없이 scan() 동작 (logger 호출에서 throw 없음)", () => {
    const monitor = new CredentialMonitor(); // no logger
    expect(() => monitor.scan("clean text")).not.toThrow();
  });

  it("CredentialDetectedError.message에 패턴 이름 포함", () => {
    const err = new CredentialDetectedError("openai_api_key");
    expect(err.message).toContain("openai_api_key");
  });
});

describe("CredentialDetectedError", () => {
  it("name 속성이 CredentialDetectedError", () => {
    const err = new CredentialDetectedError("bearer_token");
    expect(err.name).toBe("CredentialDetectedError");
  });

  it("patternName 접근 가능", () => {
    const err = new CredentialDetectedError("aws_access_key");
    expect(err.patternName).toBe("aws_access_key");
  });

  it("M1 평범한 파일 이름은 실행을 끊지 않고, 새 형식의 openai 키는 끊는다", () => {
    const sk = "sk" + "-"; // 지어낸 키. 조각을 이어 만든다
    const monitor = new CredentialMonitor();
    expect(() => monitor.scan(`ta${sk}admin-dashboard-settings-page.tsx`)).not.toThrow();
    expect(() => monitor.scan(`${sk}proj-${"aB3-x_9Z".repeat(6)}`)).toThrow(
      expect.objectContaining({ name: "CredentialDetectedError", patternName: "openai_api_key" }),
    );
  });
});

describe("자격증명 모니터 — 봇 토큰 (T-2264)", () => {
  it("TG-7 Telegram 봇 토큰을 감지하면 그 이름으로 던진다", () => {
    const token = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
    let thrown: unknown;
    try {
      new CredentialMonitor().scan(token);
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CredentialDetectedError);
    expect(thrown).toMatchObject({ patternName: "telegram_bot_token" });
  });
});
