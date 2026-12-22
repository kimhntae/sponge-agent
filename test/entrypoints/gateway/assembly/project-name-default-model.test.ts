/** T-2167 — 빈 토픽의 이름 읽기는 부를 때의 기본 모델로 돈다. */
import { describe, expect, it, vi } from "vitest";
import { buildProjectNameExtractor } from "../../../../src/entrypoints/gateway/assembly/telegram.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";

const build = (execute: ReturnType<typeof vi.fn>, resolveDefaultModel: (() => Promise<{ provider: string; model: string } | undefined>) | undefined) =>
  buildProjectNameExtractor({ prompts: realPrompts(), router: { execute } as never, resolveDefaultModel, logger: new InMemoryStructuredLogger() });

describe("buildProjectNameExtractor — 기본 모델 (T-2167)", () => {
  it("N1 부를 때마다 그때의 업체·모델로 도구 없이 부른다", async () => {
    const execute = vi.fn().mockResolvedValue({ assistantText: '{"name":"blog"}' });
    let current = { provider: "google", model: "gemini-3.8-flash" };
    const extractor = build(execute, async () => current)!;
    expect(await extractor.extract("make a blog")).toEqual({ kind: "named", name: "blog" });
    current = { provider: "anthropic", model: "claude-b" };
    await extractor.extract("make a blog");
    expect(execute.mock.calls.map(([c]) => [c.provider, c.model, c.toolsDisabled])).toEqual([
      ["google", "gemini-3.8-flash", true],
      ["anthropic", "claude-b", true],
    ]);
  });

  it("N2 풀지 못하면 부르지 않고 failed, 쓸 모델이 없는 기동이면 추출기가 없다", async () => {
    const execute = vi.fn();
    expect(await build(execute, async () => undefined)!.extract("make a blog")).toEqual({ kind: "failed", reason: "error" });
    expect(build(execute, undefined)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });
});
