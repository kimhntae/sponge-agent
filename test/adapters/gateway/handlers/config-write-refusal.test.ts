import { describe, expect, it } from "vitest";
import { rewordingConfigRefusal } from "../../../../src/adapters/gateway/handlers/config-write-refusal.js";
import {
  ConfigCorruptError,
  ConfigNewerError,
  describeConfigWriteRefusal,
} from "../../../../src/platform/config/config-file.js";

describe("T-1637 rewordingConfigRefusal", () => {
  const refusals = [
    ["newer", new ConfigNewerError("/tmp/x/sponge.config.json", 2, 1)],
    ["corrupt", new ConfigCorruptError("/tmp/x/sponge.config.json", { kind: "not-object" })],
  ] as const;

  it("T-1637 C10 성공한 쓰기의 반환값을 그대로 돌려준다", async () => {
    const value = { ok: true };
    for (const locale of ["ko", "en"] as const) {
      await expect(rewordingConfigRefusal(locale, async () => value)).resolves.toBe(value);
    }
  });

  it.each(refusals)("T-1637 C10 %s 거부는 설정 언어 문장으로 다시 던지고 원 오류를 cause 로 둔다", async (_name, refusal) => {
    for (const locale of ["ko", "en"] as const) {
      const thrown = await rewordingConfigRefusal(locale, () => Promise.reject(refusal)).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(describeConfigWriteRefusal(refusal, locale));
      expect((thrown as Error).cause).toBe(refusal);
    }
  });

  it("T-1637 C10 거부가 아닌 오류는 같은 객체를 다시 던진다", async () => {
    const boom = new Error("boom");
    for (const locale of ["ko", "en"] as const) {
      await expect(rewordingConfigRefusal(locale, () => Promise.reject(boom))).rejects.toBe(boom);
    }
  });
});
