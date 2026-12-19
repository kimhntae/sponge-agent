/**
 * T-1228 — `createSessionInitApply`: entrypoint 에서 옮긴 session.init 답 적용. 화면의 키는 확정된 답으로만 받고,
 * 작업 폴더는 첫 값을 배너에·바뀔 때만 한 줄로 알린다(재연결로 같은 값이 다시 와도 반복하지 않는다).
 */
import { describe, expect, it, vi } from "vitest";
import { createSessionInitApply } from "../../../../src/adapters/channels/cli/session-init-apply.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const HOME = "/home/u";
const TEXT = cliText("ko");

function setup(options: { banner?: boolean } = {}) {
  const calls: string[] = [];
  const renderer = {
    setSessionKey: (key: string) => calls.push(`key:${key}`),
    setBypass: (on: boolean) => calls.push(`bypass:${on}`),
    setSessionTrust: () => calls.push("trust"),
    setTelegramBinding: () => calls.push("telegram"),
    showSystemMessage: (text: string) => calls.push(`line:${text}`),
    ...(options.banner === false ? {} : { setWorkspaceDir: (label: string) => calls.push(`banner:${label}`) }),
  };
  const refreshSkillCatalog = vi.fn();
  const warn = vi.fn();
  const apply = createSessionInitApply({ renderer, text: TEXT, homeDir: HOME, refreshSkillCatalog, warn });
  return { apply, calls, refreshSkillCatalog, warn };
}

describe("createSessionInitApply (T-1228)", () => {
  it("C-4b 확정된 답의 키를 화면에 한 번 넘긴다", () => {
    const t = setup();
    t.apply({ sessionKey: "project:b:cli:main", bypass: false });
    expect(t.calls.filter((c) => c.startsWith("key:"))).toEqual(["key:project:b:cli:main"]);
  });

  it("C-11 첫 작업 폴더는 배너에만 — 홈 아래면 ~ 로 줄여서", () => {
    const t = setup();
    t.apply({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/proj` });
    expect(t.calls).toContain("banner:~/proj");
    expect(t.calls.some((c) => c.startsWith("line:") && c.includes("~/proj"))).toBe(false);
  });

  it("C-11 배너가 없는 렌더러는 첫 값도 한 줄로 알린다", () => {
    const t = setup({ banner: false });
    t.apply({ sessionKey: "k", bypass: false, workspaceDir: "/srv/proj" });
    expect(t.calls).toContain(`line:${TEXT.workspaceDir("/srv/proj")}`);
  });

  it("C-12 같은 폴더가 다시 오면 알리지 않고, 다른 폴더로 바뀔 때 한 줄", () => {
    const t = setup();
    t.apply({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/a` });
    t.apply({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/a` });
    t.apply({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/a` });
    expect(t.calls.filter((c) => c.startsWith("line:"))).toEqual([]);
    expect(t.calls.filter((c) => c.startsWith("banner:"))).toEqual(["banner:~/a"]);
    t.apply({ sessionKey: "k2", bypass: false, workspaceDir: `${HOME}/b` });
    t.apply({ sessionKey: "k2", bypass: false, workspaceDir: `${HOME}/b` });
    expect(t.calls.filter((c) => c.startsWith("line:"))).toEqual([`line:${TEXT.workspaceDir("~/b")}`]);
    expect(t.calls.filter((c) => c.startsWith("banner:"))).toEqual(["banner:~/a", "banner:~/b"]);
  });

  it("C-12 답마다 스킬 목록을 새로 받고, bypass 를 못 읽으면 경고·안내 한 번", () => {
    const t = setup();
    t.apply({ sessionKey: "k" });
    expect(t.refreshSkillCatalog).toHaveBeenCalledTimes(1);
    expect(t.warn).toHaveBeenCalledWith("cli.session.init.bypass_unreadable", { sessionKey: "k" });
    expect(t.calls).toContain(`line:${TEXT.bypassUnreadable}`);
    expect(t.calls.some((c) => c.startsWith("bypass:"))).toBe(false);
  });
});
