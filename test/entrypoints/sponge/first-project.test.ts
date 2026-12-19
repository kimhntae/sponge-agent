import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { GATEWAY_UNOBSERVABLE } from "../../../src/entrypoints/sponge/commands/project.js";
import { FIRST_PROJECT_BLOCKED, FIRST_PROJECT_CANCELLED, askFirstProjectChoice, runFirstProjectChoice } from "../../../src/entrypoints/sponge/commands/first-project.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import type { ProjectNamesResult } from "../../../src/contracts/projects/registry.js";

const KO = spongeText("ko").entry;
const EN = spongeText("en").entry;

function run(answers: readonly (string | null)[], text = KO) {
  const queue = [...answers];
  const ask = vi.fn(async (_question: string) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("ask called more than answers");
    return next;
  });
  const warn = vi.fn();
  return { ask, warn, result: askFirstProjectChoice({ ask, warn, text }) };
}

describe("askFirstProjectChoice — 첫 프로젝트 질문의 답", () => {
  it.each([[""], ["   "], ["1"], [" 1 "]])("빈 입력·1(%j) 은 가볍게", async (answer) => {
    const t = run([answer]);
    expect(await t.result).toBe("light");
    expect(t.warn).not.toHaveBeenCalled();
  });

  it.each([["2"], ["  2\t"]])("2(%j) 는 제대로", async (answer) => {
    const t = run([answer]);
    expect(await t.result).toBe("proper");
    expect(t.warn).not.toHaveBeenCalled();
  });

  it("T-286 미리 친 /help 는 답이 아니다 — 안내 후 다시 묻는다", async () => {
    const t = run(["/help", ""]);
    expect(await t.result).toBe("light");
    expect(t.warn).toHaveBeenCalledTimes(1);
    expect(t.warn).toHaveBeenCalledWith(KO.firstProjectInvalid);
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it("여러 번 틀려도 매번 안내하고 유효한 답에서 끝난다", async () => {
    const t = run(["/help", "3", "y", "2"]);
    expect(await t.result).toBe("proper");
    expect(t.warn).toHaveBeenCalledTimes(3);
    expect(t.ask).toHaveBeenCalledTimes(4);
  });

  it.each([["12"], ["2."], ["two"], ["１"]])("비슷하지만 아닌 답(%j) 은 받지 않는다", async (answer) => {
    const t = run([answer, "1"]);
    expect(await t.result).toBe("light");
    expect(t.warn).toHaveBeenCalledTimes(1);
  });

  it("재질문도 처음과 같은 질문이다", async () => {
    const t = run(["x", "1"], EN);
    await t.result;
    expect(t.ask.mock.calls.map((c) => c[0])).toEqual([EN.firstProjectChoice, EN.firstProjectChoice]);
    expect(t.warn).toHaveBeenCalledWith(EN.firstProjectInvalid);
  });

  it("ask 가 reject 하면 그대로 reject 한다", async () => {
    const warn = vi.fn();
    const ask = vi.fn().mockRejectedValue(new Error("closed"));
    await expect(askFirstProjectChoice({ ask, warn, text: KO })).rejects.toThrow("closed");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ask 가 끝나지 않으면 warn 도 재질문도 없다", async () => {
    const ask = vi.fn(() => new Promise<string>(() => undefined));
    const warn = vi.fn();
    void askFirstProjectChoice({ ask, warn, text: KO });
    await new Promise((r) => setTimeout(r, 10));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("안내 문구는 두 언어에 다 있고 영어에는 한글이 없다", () => {
    expect(KO.firstProjectInvalid.trim()).not.toBe("");
    expect(EN.firstProjectInvalid.trim()).not.toBe("");
    expect(EN.firstProjectInvalid).not.toMatch(/[가-힣]/);
  });

  // "first-project.ts has no Hangul" reads the source as text: test/tooling/entrypoints/sponge/first-project.test.ts.
});

/** `runFirstProjectChoice` 를 가짜 deps 로 돌린다 — 호출 순서를 `events` 한 줄로 기록한다. */
function flow(opts: { interactive?: boolean; hasProjects?: boolean; names?: ProjectNamesResult; answers?: readonly (string | null)[]; create?: (name: string) => Promise<string | undefined | typeof GATEWAY_UNOBSERVABLE> }) {
  const events: string[] = [];
  const queue = [...(opts.answers ?? [])];
  const deps = {
    interactive: opts.interactive ?? true,
    projectNames: (): ProjectNamesResult => opts.names ?? { ok: true, value: opts.hasProjects === true ? ["a"] : [] },
    registryFile: "/x/state/projects.json",
    openPrompt: async () => {
      events.push("open");
      return {
        question: async (q: string) => {
          events.push(`ask:${q}`);
          const next = queue.shift();
          if (next === undefined) throw new Error("ask called more than answers");
          return next;
        },
        close: () => {
          events.push("close");
        },
      };
    },
    out: (text: string) => {
      events.push(`out:${text}`);
    },
    err: (text: string) => {
      events.push(`err:${text}`);
    },
    createProject: async (name: string) => {
      events.push(`create:${name}`);
      return opts.create ? opts.create(name) : name;
    },
    text: KO,
  };
  return { events, result: runFirstProjectChoice(deps) };
}

describe("T-556 runFirstProjectChoice — 첫 프로젝트 흐름 (K14)", () => {
  it("T-1968 Gateway 를 볼 수 없다는 안내가 이미 나갔으면 BLOCKED — 생성 알림 없이 끝나 chat 이 같은 안내를 또 내지 않는다", async () => {
    const t = flow({ answers: ["2", "work"], create: async () => GATEWAY_UNOBSERVABLE });
    await expect(t.result).resolves.toBe(FIRST_PROJECT_BLOCKED);
    expect(t.events.filter((e) => e.startsWith("out:") && e.includes("work"))).toEqual([]);
    expect(t.events.filter((e) => e.startsWith("err:"))).toEqual([]);
  });

  it("C-FP1 터미널이 아니면 묻지도 만들지도 않는다", async () => {
    const t = flow({ interactive: false });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual([]);
  });

  it("C-FP2 프로젝트가 이미 있으면 묻지도 만들지도 않는다", async () => {
    const t = flow({ hasProjects: true });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual([]);
  });

  it.each([[""], ["1"]])("C-FP3 가볍게(%j) 는 여기서 만들지 않는다 — daily 는 session.init 이 만든다", async (answer) => {
    const t = flow({ answers: [answer] });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual(["open", `out:${KO.firstProject}`, `ask:${KO.firstProjectChoice}`, "close"]);
  });

  it("C-FP4 제대로 + 올바른 이름은 질문을 닫은 뒤 그 이름으로 한 번 만들고 생성을 알린다", async () => {
    const t = flow({ answers: ["2", " work "], create: async () => "work" });
    await expect(t.result).resolves.toBe("work");
    expect(t.events).toEqual([
      "open",
      `out:${KO.firstProject}`,
      `ask:${KO.firstProjectChoice}`,
      `ask:${KO.firstProjectName}`,
      "close",
      "create:work",
      `out:${KO.projectCreated("work")}`,
    ]);
  });

  it("C-FP5 제대로 + 잘못된 이름은 안내하고 만들지 않는다(가볍게 시작)", async () => {
    const t = flow({ answers: ["2", "Bad Name"] });
    await expect(t.result).resolves.toBeNull();
    expect(t.events.filter((e) => e.startsWith("create:"))).toEqual([]);
    expect(t.events).toContain(`err:${KO.firstProjectBadName}`);
    expect(t.events.filter((e) => e === "close")).toHaveLength(1);
  });

  it("C-FP6 생성이 실패하면 stderr 에 알리고 reject 하지 않는다", async () => {
    const t = flow({
      answers: ["2", "work"],
      create: async () => {
        throw new Error("boom");
      },
    });
    await expect(t.result).resolves.toBeNull();
    expect(t.events.filter((e) => e === "err:[sponge] boom\n")).toHaveLength(1);
    expect(t.events.some((e) => e === `out:${KO.projectCreated("work")}`)).toBe(false);
    expect(t.events.indexOf("close")).toBeLessThan(t.events.indexOf("create:work"));
  });

  it("T-1524 FP1 생성이 실패를 이미 알렸으면(undefined) 성공 줄 없이 null — 더 알리지 않는다", async () => {
    const t = flow({ answers: ["2", "work"], create: async () => undefined });
    await expect(t.result).resolves.toBeNull();
    expect(t.events.some((e) => e === `out:${KO.projectCreated("work")}`)).toBe(false);
    expect(t.events.filter((e) => e.startsWith("err:"))).toEqual([]);
    expect(t.events.at(-1)).toBe("create:work");
  });

  it("잘못된 선택은 안내 후 다시 묻는다(askFirstProjectChoice 그대로)", async () => {
    const t = flow({ answers: ["/help", ""] });
    await t.result;
    expect(t.events).toContain(`err:${KO.firstProjectInvalid}`);
    expect(t.events.filter((e) => e === `ask:${KO.firstProjectChoice}`)).toHaveLength(2);
  });
});

describe("T-1617 첫 실행 — 프로젝트 목록을 못 읽으면 첫 프로젝트 질문을 내지 않는다", () => {
  const unreadable: ProjectNamesResult = { ok: false, reason: "projects.json: Unexpected end of JSON input" };

  it("T-1617 B9-F1 터미널에서 못 읽으면 묻지도 만들지도 않고 경로를 담은 안내 한 줄만 쓴다", async () => {
    const t = flow({ names: unreadable });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual([`err:${KO.firstProjectUnreadable("/x/state/projects.json")}`]);
    expect(KO.firstProjectUnreadable("/x/state/projects.json")).toContain("/x/state/projects.json");
  });

  it("T-1617 B9-F2 0개(읽힘)이면 지금처럼 첫 프로젝트 질문을 한 번 묻는다", async () => {
    const t = flow({ names: { ok: true, value: [] }, answers: [""] });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual(["open", `out:${KO.firstProject}`, `ask:${KO.firstProjectChoice}`, "close"]);
  });

  it("T-1617 B9-F3 프로젝트가 있으면 묻지도 만들지도 않는다", async () => {
    const t = flow({ names: { ok: true, value: ["a"] } });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual([]);
  });

  it("T-1617 B9-F4 터미널이 아니면 못 읽어도 아무것도 하지 않는다", async () => {
    const t = flow({ interactive: false, names: unreadable });
    await expect(t.result).resolves.toBeNull();
    expect(t.events).toEqual([]);
  });

  it("T-1617 B9-F5 안내 문구는 두 언어 모두 경로를 담고 en 에 한글이 없다", () => {
    for (const entry of [KO, EN]) expect(entry.firstProjectUnreadable("/p/projects.json")).toContain("/p/projects.json");
    expect(EN.firstProjectUnreadable("/p")).not.toMatch(/[가-힣]/);
    expect(KO.firstProjectUnreadable("/p")).toContain("sponge doctor");
  });
});

// Ending the input (Ctrl+C·Ctrl+D) at a question: the line reader answers null (src/entrypoints/sponge/line-prompt.ts).
describe("T-1903 첫 프로젝트 질문에서 입력을 끝내면(Ctrl+C·Ctrl+D) 조용히 취소한다", () => {
  it("T-1903 U1 선택 질문에서 null 이면 cancelled — 안내도 재질문도 없다", async () => {
    const t = run([null]);
    expect(await t.result).toBe("cancelled");
    expect(t.ask).toHaveBeenCalledTimes(1);
    expect(t.warn).not.toHaveBeenCalled();
  });

  it("T-1903 U1b 틀린 답으로 다시 묻는 중에 null 이면 안내 한 번 뒤 cancelled", async () => {
    const t = run(["/help", null]);
    expect(await t.result).toBe("cancelled");
    expect(t.warn).toHaveBeenCalledTimes(1);
  });

  it("T-1903 U2·U3 선택 질문에서 끝내면 닫고 줄바꿈 하나, 만들지 않고 취소 값을 낸다", async () => {
    const t = flow({ answers: [null] });
    await expect(t.result).resolves.toBe(FIRST_PROJECT_CANCELLED);
    expect(t.events).toEqual(["open", `out:${KO.firstProject}`, `ask:${KO.firstProjectChoice}`, "close", "out:\n"]);
  });

  it("T-1903 U2 이름 질문에서 끝내면 만들지 않고 취소 값 — 잘못된 이름 안내도 없다", async () => {
    const t = flow({ answers: ["2", null] });
    await expect(t.result).resolves.toBe(FIRST_PROJECT_CANCELLED);
    expect(t.events).toEqual([
      "open",
      `out:${KO.firstProject}`,
      `ask:${KO.firstProjectChoice}`,
      `ask:${KO.firstProjectName}`,
      "close",
      "out:\n",
    ]);
  });

  it("T-1903 U5 취소 값은 symbol — 프로젝트 id·null 과 겹치지 않는다", () => {
    expect(typeof FIRST_PROJECT_CANCELLED).toBe("symbol");
    expect(FIRST_PROJECT_CANCELLED).not.toBeNull();
    // T1: the cancel value cannot flow on where a project id (or null) is expected — the caller must branch on it.
    expectTypeOf<typeof FIRST_PROJECT_CANCELLED>().not.toMatchTypeOf<string | null>();
  });
});
