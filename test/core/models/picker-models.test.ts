/** T-2164 P1~P10 — 모델 선택 화면은 Claude 계열마다 최신 2개 버전만 보여 준다. */
import { describe, expect, it } from "vitest";
import { recentModelsForPicker } from "../../../src/core/models/picker-models.js";
import { CLAUDE_13, SHOWN_6, claude13, idsOf, profileOf, shownWith } from "../../helpers/claude-models.js";

const none = new Set<string>();
const shown = (models: string[], configured: ReadonlySet<string> = none) =>
  idsOf(recentModelsForPicker(models.map((m) => profileOf(m)), configured));

describe("recentModelsForPicker (T-2164)", () => {
  it("P1 실사용 목록 13개는 6개가 된다", () => {
    const list = claude13().map((p) => ({ ...p, isDefault: p.model === "claude-sonnet-5-6" }));
    expect(idsOf(recentModelsForPicker(list, none))).toEqual(SHOWN_6);
  });

  it("P2 기본 모델이 옛 것이면 6개에 더해 보인다", () => {
    const list = claude13().map((p) => ({ ...p, isDefault: p.model === "claude-opus-4-8" }));
    const out = recentModelsForPicker(list, none);
    expect(idsOf(out)).toEqual(shownWith("claude-opus-4-8"));
    expect(out).toHaveLength(7);
    expect(idsOf(out.filter((p) => p.isDefault))).toEqual(["claude-opus-4-8"]);
  });

  it("P3 설정에 적은 옛 모델은 6개에 더해 보인다", () => {
    expect(shown([...CLAUDE_13], new Set(["claude-sonnet-4-6"]))).toEqual(shownWith("claude-sonnet-4-6"));
  });

  it("P4 5.10 은 5.9 보다 새 버전이다", () => {
    const list = ["claude-opus-5-8", "claude-opus-5-9", "claude-opus-5-10"];
    expect(shown(list)).toEqual(["claude-opus-5-9", "claude-opus-5-10"]);
    expect(shown([...list].reverse())).toEqual(["claude-opus-5-10", "claude-opus-5-9"]);
  });

  it("P5 날짜가 붙은 ID 와 안 붙은 ID 는 한 버전으로 세고 둘 다 보인다", () => {
    expect(shown(["claude-sonnet-5-6", "claude-sonnet-5-6-20261201", "claude-sonnet-5-5", "claude-sonnet-5"])).toEqual([
      "claude-sonnet-5-6",
      "claude-sonnet-5-6-20261201",
      "claude-sonnet-5-5",
    ]);
  });

  it("P6 날짜는 부 번호가 아니다", () => {
    expect(shown(["claude-opus-5-1", "claude-opus-5-20260101", "claude-opus-4-8"])).toEqual([
      "claude-opus-5-1",
      "claude-opus-5-20260101",
    ]);
  });

  it("P7 계열이나 버전을 읽을 수 없는 이름은 보인다", () => {
    const unread = ["claude-3-5-sonnet-20241022", "claude-opus-5-latest", "claude-nova-1"];
    expect(shown([...CLAUDE_13, ...unread])).toEqual([...SHOWN_6, ...unread]);
  });

  it("P8 다른 업체는 그대로 둔다", () => {
    const others = ["claudecode", "google", "openai", "ollama"].flatMap((provider) =>
      ["claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8"].map((m) => ({
        ...profileOf(m, provider),
        profileId: `${provider}:${m}`,
      })),
    );
    expect(idsOf(recentModelsForPicker([...others, ...claude13()], none))).toEqual([...idsOf(others), ...SHOWN_6]);
  });

  it("P9 받은 순서를 지키고 입력을 바꾸지 않는다", () => {
    const shuffled = [...CLAUDE_13].map((id, i) => ({ id, key: (i * 5) % 13 })).sort((a, b) => a.key - b.key).map((x) => x.id);
    const list = Object.freeze(shuffled.map((id) => Object.freeze(profileOf(id))));
    const before = structuredClone(list);
    expect(idsOf(recentModelsForPicker(list, none))).toEqual(shuffled.filter((id) => SHOWN_6.includes(id)));
    expect(list).toEqual(before);
  });

  it("P10 빈 목록은 빈 목록, 버전이 하나뿐인 계열은 그 하나", () => {
    expect(shown([])).toEqual([]);
    expect(shown(["claude-haiku-4-5"])).toEqual(["claude-haiku-4-5"]);
  });
});
