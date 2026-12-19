/**
 * 옛 서비스 정의 경고 (T-1286) — 설치된 정의가 지금 install 이 쓸 정의와 다르면 `sponge gateway status` 가 ⚠ 한 줄.
 * 판정 자체는 core `definition-freshness.test.ts`·platform `service-manager.test.ts` 가, 여기는 출력 위치·조건만 본다.
 */
import { describe, expect, it } from "vitest";
import { handleGatewayCommand } from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { DefinitionFreshness } from "../../../src/platform/daemon/service-manager.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { DEFINITION, harness, okQuery, type World } from "./gateway-world.js";

const KO = spongeText("ko").gateway;
const EN = spongeText("en").gateway;

async function status(
  world: Partial<World>,
  freshness: DefinitionFreshness,
  locale: "ko" | "en" = "ko",
): Promise<{ code: number; lines: string[]; err: string; reads: number }> {
  let reads = 0;
  const h = harness(world, { text: spongeText(locale) }, {
    definitionFreshness: () => {
      reads += 1;
      return freshness;
    },
  });
  const code = await handleGatewayCommand(["status"], h.deps);
  return { code, lines: h.out.join("").split("\n"), err: h.err.join(""), reads };
}

const staleLine = KO.status.definitionStale(DEFINITION);
const definitionLine = KO.status.definition(DEFINITION);
const running: Partial<World> = { installed: true, pid: 99, query: okQuery([{ kind: "service" }]) };

describe("sponge gateway status — 옛 서비스 정의 경고 (T-1286)", () => {
  it("G1 서비스 모드 + stale + 응답 — 정의 경로를 담은 한 줄이 정의 줄 바로 앞에", async () => {
    const { lines } = await status(running, "stale");
    expect(lines.filter((l) => l === staleLine)).toHaveLength(1);
    expect(staleLine).toContain(DEFINITION);
    expect(lines[lines.indexOf(staleLine) + 1]).toBe(definitionLine);
  });

  it("G2 Gateway 가 떠 있지 않거나 응답이 없어도 같은 줄이 나온다", async () => {
    const off = await status({ installed: true, pid: undefined }, "stale");
    expect(off.lines).toContain(staleLine);
    const silent = await status({ installed: true, pid: 99, silent: true }, "stale");
    expect(silent.lines).toContain(staleLine);
  });

  it("G3·G4 current·unknown 이면 경고 줄이 없다", async () => {
    for (const freshness of ["current", "unknown"] as const) {
      const { lines } = await status(running, freshness);
      expect(lines, freshness).not.toContain(staleLine);
      expect(lines, freshness).toContain(definitionLine);
    }
  });

  it("G5 세션 모드(미설치)면 경고 줄이 없고 정의를 읽지도 않는다", async () => {
    const { lines, reads } = await status({ installed: false, pid: 99 }, "stale");
    expect(lines).not.toContain(staleLine);
    expect(reads).toBe(0);
  });

  it("G6 줄 모양은 T-1250 경고 줄과 같다 — `  ⚠ … — …: <path>`", () => {
    const shape = /^ {2}⚠ .+ — .+: (.+)$/;
    for (const line of [staleLine, EN.status.definitionStale(DEFINITION)]) {
      expect(line).toMatch(shape);
      expect(shape.exec(line)?.[1]).toBe(DEFINITION);
    }
    expect(KO.status.pollingFailed("telegram", "/x.log")).toMatch(shape);
  });

  it("G7 stale 이어도 종료 코드는 current 와 같고 stderr 는 비어 있다", async () => {
    const stale = await status(running, "stale");
    const current = await status(running, "current");
    expect(stale.code).toBe(current.code);
    expect(stale.err).toBe("");
  });

  it("G8 stale 줄을 빼면 출력은 current 와 같다 (다른 줄 불변)", async () => {
    const stale = await status(running, "stale");
    const current = await status(running, "current");
    expect(stale.lines.filter((l) => l !== staleLine)).toEqual(current.lines);
  });

  it("L1 ko·en 모두 줄이 나오고 재설치 명령을 담는다, en 에는 한글이 없다", async () => {
    const ko = await status(running, "stale", "ko");
    const en = await status(running, "stale", "en");
    const enLine = EN.status.definitionStale(DEFINITION);
    expect(ko.lines).toContain(staleLine);
    expect(en.lines).toContain(enLine);
    for (const line of [staleLine, enLine]) expect(line).toContain("sponge gateway install");
    expect(enLine).not.toMatch(/[가-힣]/);
  });
});
