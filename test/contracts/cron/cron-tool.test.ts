import { describe, it, expect } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { CronCreateInputSchema, CronListInputSchema, CronUpdateInputSchema } from "../../../src/contracts/cron/cron-tool.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

const BASE = { when: "0 9 * * *", prompt: "아침 브리핑" };

describe("CronListInputSchema — 선택 id (T-307)", () => {
  it("T-307 IS1 입력 없음은 통과", () => {
    expect(Value.Check(CronListInputSchema, {})).toBe(true);
  });
  it("T-307 IS2 id 를 주면 통과", () => {
    expect(Value.Check(CronListInputSchema, { id: "cron:x" })).toBe(true);
  });
  it("T-307 IS3 빈 id·모르는 필드는 거절", () => {
    expect(Value.Check(CronListInputSchema, { id: "" })).toBe(false);
    expect(Value.Check(CronListInputSchema, { foo: 1 })).toBe(false);
  });
});

describe("CronCreateInputSchema — name (T-261)", () => {
  it("S1 이름 없는 기존 호출은 통과", () => {
    expect(Value.Check(CronCreateInputSchema, BASE)).toBe(true);
  });
  it("S2 name 을 붙여도 통과", () => {
    expect(Value.Check(CronCreateInputSchema, { ...BASE, name: "아침 뉴스" })).toBe(true);
  });
  it("S3 빈 name 은 거절", () => {
    expect(Value.Check(CronCreateInputSchema, { ...BASE, name: "" })).toBe(false);
  });
  it("S4 문자열이 아닌 name 은 거절", () => {
    expect(Value.Check(CronCreateInputSchema, { ...BASE, name: 3 })).toBe(false);
  });
  it("S5 모르는 필드는 여전히 거절", () => {
    expect(Value.Check(CronCreateInputSchema, { ...BASE, title: "x" })).toBe(false);
  });
  it("S6 name 은 선택이고 길이 상한이 없다", () => {
    expect(CronCreateInputSchema.properties.name.maxLength).toBeUndefined();
    expect(CronCreateInputSchema.required ?? []).not.toContain("name");
  });
});

describe("CronUpdateInputSchema (T-308)", () => {
  it("T-308 C1 id 가 필수다 — id 없는 호출은 거절", () => {
    expect(Value.Check(CronUpdateInputSchema, { when: "0 9 * * *" })).toBe(false);
    expect(Value.Check(CronUpdateInputSchema, {})).toBe(false);
    expect(Value.Check(CronUpdateInputSchema, { id: "" })).toBe(false);
  });
  it("T-308 C2 모르는 칸은 거절(additionalProperties:false) — model·timeoutSeconds 도 바꿀 수 없다", () => {
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", model: "x" })).toBe(false);
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", timeoutSeconds: 5 })).toBe(false);
  });
  it("T-308 C3 id + 한 칸이면 통과, 칸마다 선택", () => {
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", prompt: "새 지시문" })).toBe(true);
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x" })).toBe(true);
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", when: "0 9 * * *", recurring: false, prompt: "p", name: "n", watch: ["a/b"] })).toBe(true);
    // required 는 id 하나뿐
    expect(CronUpdateInputSchema.required).toEqual(["id"]);
  });
  it("T-308 C4 when·recurring·prompt·name·watch 칸 스키마(설명 빼고)가 cron_create 의 같은 칸과 같다", () => {
    // Optional 표지(심볼 키)는 직렬화에서 빠지고, 형·제약만 남는다. 설명은 CT-UPD-2 가 본다(T-1151).
    const plain = (schema: unknown): unknown => {
      const { description: _description, ...rest } = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
      return rest;
    };
    for (const field of ["when", "recurring", "prompt", "name", "watch"] as const) {
      expect(plain(CronUpdateInputSchema.properties[field]), field).toEqual(plain(CronCreateInputSchema.properties[field]));
    }
    // 빈 값은 create 처럼 거절
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", name: "" })).toBe(false);
    expect(Value.Check(CronUpdateInputSchema, { id: "cron:x", watch: [] })).toBe(false);
  });

  it("CT-UPD-1 cron_create 와 cron_update 가 같은 칸 값을 같게 판정한다", () => {
    const cases: Array<Record<string, unknown>> = [
      { when: "0 9 * * *" }, { when: "" }, { when: 3 },
      { recurring: true }, { recurring: "yes" },
      { prompt: "x" }, { prompt: "" },
      { name: "n" }, { name: "" },
      { watch: ["daily/out"] }, { watch: [] }, { watch: [""] },
    ];
    for (const fields of cases) {
      const create = Value.Check(CronCreateInputSchema, { when: "0 9 * * *", prompt: "p", ...fields });
      const update = Value.Check(CronUpdateInputSchema, { id: "cron:x", ...fields });
      expect(update, JSON.stringify(fields)).toBe(create);
    }
  });

  it("CT-UPD-2 cron_update 의 다섯 칸 설명은 cron_create 를 가리키는 한 줄이고 그 본문을 되풀이하지 않는다 (T-1151)", () => {
    for (const field of ["when", "recurring", "prompt", "name", "watch"] as const) {
      const description = (CronUpdateInputSchema.properties[field] as { description?: string }).description;
      expect(description, field).toBe(MODEL_COPY.fields.cron_update.sameAsCreate);
      expect(description, field).toContain("cron_create");
      expect(description, field).not.toBe((CronCreateInputSchema.properties[field] as { description?: string }).description);
    }
  });
});
