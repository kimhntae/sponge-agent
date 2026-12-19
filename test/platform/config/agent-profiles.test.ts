import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import { writeFile, readFile, stat } from "node:fs/promises";
import {
  listAgentProfiles,
  createAgentProfile,
  updateAgentProfile,
  deleteAgentProfile,
} from "../../../src/platform/config/agent-profiles.js";
import { ConfigCorruptError } from "../../../src/platform/config/config-file.js";
import { patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { resolveAgentIdentity } from "../../../src/core/agents/identity.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await makeTempDir("agent-profiles");
  configPath = path.join(dir, "sponge.config.json");
});
afterEach(async () => {
  await cleanupDir(dir);
});

describe("agent-profiles — CRUD (TC-1)", () => {
  it("생성한 프로필을 목록에서 읽는다", async () => {
    const created = await createAgentProfile(configPath, "writer", {
      identity: { name: "글쓰기", emoji: "✍️" },
    });

    expect(created).toMatchObject({ ok: true });
    expect(await listAgentProfiles(configPath)).toEqual([
      { id: "writer", identity: { name: "글쓰기", emoji: "✍️" } },
    ]);
  });

  it("중복 id 생성은 거부한다", async () => {
    await createAgentProfile(configPath, "writer", {});
    const again = await createAgentProfile(configPath, "writer", { identity: { name: "other" } });

    expect(again).toEqual({ ok: false, error: { kind: "duplicate", agentId: "writer" } });
    expect(await listAgentProfiles(configPath)).toHaveLength(1);
  });

  /** 전체 치환하면 이번에 안 보낸 필드가 조용히 사라진다. */
  it("수정은 항목 단위 병합이라 다른 필드가 유실되지 않는다", async () => {
    await createAgentProfile(configPath, "writer", {
      identity: { name: "글쓰기", emoji: "✍️" },
    });

    const updated = await updateAgentProfile(configPath, "writer", { identity: { name: "작가" } });

    expect(updated).toEqual({
      ok: true,
      value: {
        id: "writer",
        identity: { name: "작가" },
      },
    });
  });

  it("없는 id 수정·삭제는 명시적 실패", async () => {
    expect(await updateAgentProfile(configPath, "ghost", { identity: { name: "x" } })).toEqual({
      ok: false,
      error: { kind: "not_found", agentId: "ghost" },
    });
    expect(await deleteAgentProfile(configPath, "ghost")).toEqual({
      ok: false,
      error: { kind: "not_found", agentId: "ghost" },
    });
  });

  it("삭제하면 목록에서 사라진다", async () => {
    await createAgentProfile(configPath, "a", {});
    await createAgentProfile(configPath, "b", {});

    expect(await deleteAgentProfile(configPath, "a")).toMatchObject({ ok: true });
    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["b"]);
  });

  /** `agents` 아래 다른 키를 지우는 건 남의 설정을 지우는 일이다. */
  it("agents 아래 다른 키를 보존한다", async () => {
    await writeFile(configPath, JSON.stringify({ agents: { defaultId: "main", list: [] } }), "utf-8");

    await createAgentProfile(configPath, "writer", {});

    const raw = JSON.parse(await readFile(configPath, "utf-8")) as {
      agents: { defaultId?: string };
    };
    expect(raw.agents.defaultId).toBe("main");
  });

  /** 설정 파일은 사람이 손으로 고치는 외부 입력이다. */
  it("모양이 깨진 항목은 건너뛰고 나머지를 읽는다", async () => {
    await writeFile(
      configPath,
      JSON.stringify({ agents: { list: [{ id: "ok" }, { nope: true }, "문자열"] } }),
      "utf-8",
    );

    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["ok"]);
  });
});

describe("agent-profiles ↔ identity 같은 파일 (TC-2)", () => {
  /**
   * 회귀 고정: 2026-08-29 이전엔 identity가 `process.cwd()/sponge.config.json`을 읽고
   * CRUD는 `~/.sponge/sponge.config.json`에 써서, 쓴 값이 어디에도 반영되지 않았다.
   */
  it("CRUD로 쓴 identity를 identity 조회가 같은 경로에서 읽는다", async () => {
    await createAgentProfile(configPath, "writer", {
      identity: { name: "글쓰기", avatar: "W", emoji: "✍️" },
    });

    // 2026-09-06부터 identity 조회는 별도 추상화 없이 이 목록을 그대로 쓴다.
    const profile = (await listAgentProfiles(configPath)).find((e) => e.id === "writer");
    const identity = resolveAgentIdentity(profile, "writer");

    expect(identity).toEqual({ agentId: "writer", name: "글쓰기", avatar: "W", emoji: "✍️" });
  });

  it("process.cwd()에 의존하지 않는다", async () => {
    await createAgentProfile(configPath, "writer", { identity: { name: "글쓰기" } });

    // cwd에는 같은 이름의 파일이 없거나 달라도 결과가 같아야 한다.
    const profile = (await listAgentProfiles(configPath)).find((e) => e.id === "writer");
    expect(resolveAgentIdentity(profile, "writer").name).toBe("글쓰기");
    expect(configPath.startsWith(process.cwd())).toBe(false);
  });
});

describe("agent-profiles — 형태가 틀린 항목이 있으면 쓰기를 거절한다 (T-277)", () => {
  async function seed(config: unknown): Promise<string> {
    const raw = JSON.stringify(config);
    await writeFile(configPath, raw, "utf-8");
    return raw;
  }
  const fileNow = () => readFile(configPath, "utf-8");

  it("C1·C2 정상 목록이면 create·update·delete 가 그대로 된다", async () => {
    await seed({ agents: { list: [{ id: "a" }] } });
    expect((await createAgentProfile(configPath, "b", {})).ok).toBe(true);
    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["a", "b"]);
    expect((await updateAgentProfile(configPath, "a", { identity: { name: "m" } })).ok).toBe(true);
    expect((await deleteAgentProfile(configPath, "b")).ok).toBe(true);
    expect(await listAgentProfiles(configPath)).toEqual([{ id: "a", identity: { name: "m" } }]);
  });

  it("C3 모르는 키가 있는 항목 — 다른 id create 를 거절하고 파일은 그대로", async () => {
    const raw = await seed({ agents: { list: [{ id: "hand", nickname: "x" }] } });
    const result = await createAgentProfile(configPath, "new", {});
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries).toHaveLength(1);
    expect(result.error.entries[0]).toMatchObject({ location: "agents.list[0]", id: "hand" });
    expect(result.error.entries[0]!.problems.length).toBeGreaterThan(0);
    expect(await fileNow()).toBe(raw);
  });

  it("C4 빈 identity.name 항목 — 다른 항목 update 를 거절하고 이유에 name 경로가 있다", async () => {
    const raw = await seed({ agents: { list: [{ id: "a" }, { id: "b", identity: { name: "" } }] } });
    const result = await updateAgentProfile(configPath, "a", { identity: { name: "m" } });
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries[0]!.location).toBe("agents.list[1]");
    expect(result.error.entries[0]!.problems.join(" ")).toContain("/identity/name");
    expect(await fileNow()).toBe(raw);
  });

  it("C5 깨진 항목이 있으면 다른 항목 delete 도 거절하고 유효 항목이 남는다", async () => {
    const raw = await seed({ agents: { list: [{ id: "a" }, { id: "b", identity: { name: "" } }] } });
    expect(await deleteAgentProfile(configPath, "a")).toMatchObject({ ok: false, error: { kind: "invalid_entries" } });
    expect(await fileNow()).toBe(raw);
    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["a"]);
  });

  it("C6 깨진 항목 검사가 duplicate·not_found 보다 먼저다", async () => {
    await seed({ agents: { list: [{ id: "a" }, { bad: true }] } });
    expect(await createAgentProfile(configPath, "a", {})).toMatchObject({ ok: false, error: { kind: "invalid_entries" } });
    expect(await updateAgentProfile(configPath, "ghost", {})).toMatchObject({ ok: false, error: { kind: "invalid_entries" } });
    expect(await deleteAgentProfile(configPath, "ghost")).toMatchObject({ ok: false, error: { kind: "invalid_entries" } });
  });

  it("C7 읽기는 그대로 관대하다", async () => {
    await seed({ agents: { list: [{ id: "a" }, { bad: true }] } });
    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["a"]);
  });

  it("C8 설정 파일이 없으면 create 가 된다", async () => {
    expect((await createAgentProfile(configPath, "first", {})).ok).toBe(true);
    expect((await listAgentProfiles(configPath)).map((p) => p.id)).toEqual(["first"]);
  });

  it("C9 agents 에 list 가 없으면 create 가 되고 다른 키를 보존한다", async () => {
    await seed({ agents: { defaultId: "main" } });
    expect((await createAgentProfile(configPath, "x", {})).ok).toBe(true);
    const raw = JSON.parse(await fileNow()) as { agents: { defaultId: string; list: unknown[] } };
    expect(raw.agents.defaultId).toBe("main");
    expect(raw.agents.list).toEqual([{ id: "x" }]);
  });

  it.each([["문자열", "x"], ["배열", []], ["null", null]])("C10 agents 가 객체가 아니면(%s) 거절한다", async (_label, agents) => {
    const raw = await seed({ agents });
    const result = await createAgentProfile(configPath, "x", {});
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries).toEqual([{ location: "agents", problems: ["must be an object"] }]);
    expect(await fileNow()).toBe(raw);
  });

  it.each([["객체", {}], ["문자열", "x"]])("C11 agents.list 가 배열이 아니면(%s) 세 쓰기 모두 거절한다", async (_label, list) => {
    const raw = await seed({ agents: { list } });
    for (const result of [
      await createAgentProfile(configPath, "x", {}),
      await updateAgentProfile(configPath, "x", {}),
      await deleteAgentProfile(configPath, "x"),
    ]) {
      if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
      expect(result.error.entries[0]!.location).toBe("agents.list");
    }
    expect(await fileNow()).toBe(raw);
  });

  it("C12 객체가 아닌 항목(null·숫자)은 id 없이 보고하고 예외를 던지지 않는다", async () => {
    await seed({ agents: { list: [null, 3, { id: "a" }] } });
    const result = await createAgentProfile(configPath, "b", {});
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries.map((e) => e.location)).toEqual(["agents.list[0]", "agents.list[1]"]);
    expect(result.error.entries.every((e) => e.id === undefined)).toBe(true);
  });

  it("C12 배열 항목도 객체가 아닌 항목처럼 id 없이 보고한다 (T-586)", async () => {
    await seed({ agents: { list: [[], { id: "a" }] } });
    const result = await createAgentProfile(configPath, "b", {});
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries.map((e) => [e.location, e.id])).toEqual([["agents.list[0]", undefined]]);
  });

  it("C13 깨진 항목이 여럿이면 전부 목록 순서대로 알린다", async () => {
    await seed({ agents: { list: [{ id: "a", x: 1 }, { id: "ok" }, { id: "c", y: 2 }] } });
    const result = await deleteAgentProfile(configPath, "ok");
    if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
    expect(result.error.entries.map((e) => [e.location, e.id])).toEqual([
      ["agents.list[0]", "a"],
      ["agents.list[2]", "c"],
    ]);
  });
});

describe("agent-profiles — 옛 키 (T-1731)", () => {
  it.each(["model", "systemPrompt"])(
    "agent-profile-old-key-invalid %s 가 있는 항목은 무효이고 같은 목록의 다른 항목은 그대로 읽힌다",
    async (key) => {
      await writeFile(
        configPath,
        JSON.stringify({ agents: { list: [{ id: "a", [key]: "m" }, { id: "b", identity: { name: "비" } }] } }),
        "utf-8",
      );
      expect(await listAgentProfiles(configPath)).toEqual([{ id: "b", identity: { name: "비" } }]);
      const result = await createAgentProfile(configPath, "c", {});
      expect(result.ok).toBe(false);
      if (result.ok || result.error.kind !== "invalid_entries") throw new Error("expected invalid_entries");
      expect(result.error.entries.map((e) => [e.location, e.id])).toEqual([["agents.list[0]", "a"]]);
    },
  );
});

describe("agent-profiles — 읽기부터 한 줄로 선다 (T-1270)", () => {
  async function seed(config: unknown): Promise<string> {
    const raw = JSON.stringify(config);
    await writeFile(configPath, raw, "utf-8");
    return raw;
  }
  const fileNow = () => readFile(configPath, "utf-8");
  const ids = async () => (await listAgentProfiles(configPath)).map((p) => p.id).sort();

  it("C4 생성 둘을 await 없이 겹쳐 부르면 둘 다 목록에 남는다", async () => {
    await seed({ agents: { list: [] } });
    const [a, b] = await Promise.all([
      createAgentProfile(configPath, "a", {}),
      createAgentProfile(configPath, "b", {}),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(await ids()).toEqual(["a", "b"]);
  });

  it("C5 삭제와 생성을 겹쳐도 둘 다 반영된다", async () => {
    await seed({ agents: { list: [{ id: "a" }] } });
    const [del, created] = await Promise.all([
      deleteAgentProfile(configPath, "a"),
      createAgentProfile(configPath, "b", {}),
    ]);
    expect(del.ok && created.ok).toBe(true);
    expect(await ids()).toEqual(["b"]);
  });

  it("C6 에이전트 저장과 patchSpongeConfig({ agents: { 다른칸 } }) 를 겹쳐도 둘 다 남는다", async () => {
    await seed({ keep: 1 });
    const [, created] = await Promise.all([
      patchSpongeConfig(configPath, { agents: { defaults: { x: 1 } } }),
      createAgentProfile(configPath, "a", {}),
    ]);
    expect(created.ok).toBe(true);
    expect(JSON.parse(await fileNow())).toEqual({ keep: 1, agents: { defaults: { x: 1 }, list: [{ id: "a" }] } });
  });

  it("C6 에이전트 수정과 다른 최상위 키 patch 를 겹쳐도 둘 다 남는다", async () => {
    await seed({ agents: { list: [{ id: "a" }] } });
    await Promise.all([
      updateAgentProfile(configPath, "a", { identity: { name: "에이" } }),
      patchSpongeConfig(configPath, { defaultModel: "p1" }),
    ]);
    expect(JSON.parse(await fileNow())).toEqual({
      agents: { list: [{ id: "a", identity: { name: "에이" } }] },
      defaultModel: "p1",
    });
  });

  it("C7 중복 생성·없는 수정·없는 삭제는 거부하고 파일을 쓰지 않는다", async () => {
    const raw = await seed({ agents: { list: [{ id: "a" }] } });
    const before = (await stat(configPath)).mtimeMs;
    expect(await createAgentProfile(configPath, "a", {})).toEqual({ ok: false, error: { kind: "duplicate", agentId: "a" } });
    expect(await updateAgentProfile(configPath, "z", {})).toEqual({ ok: false, error: { kind: "not_found", agentId: "z" } });
    expect(await deleteAgentProfile(configPath, "z")).toEqual({ ok: false, error: { kind: "not_found", agentId: "z" } });
    expect(await fileNow()).toBe(raw);
    expect((await stat(configPath)).mtimeMs).toBe(before);
  });

  it("C7 잘못된 항목이 있으면 파일이 바뀌지 않는다", async () => {
    const raw = await seed({ agents: { list: [{ id: "a", nickname: "x" }] } });
    const result = await createAgentProfile(configPath, "b", {});
    expect(result.ok ? undefined : result.error.kind).toBe("invalid_entries");
    expect(await fileNow()).toBe(raw);
  });

  it("C7 설정 파일이 없을 때 없는 id 삭제는 파일을 만들지 않는다", async () => {
    expect((await deleteAgentProfile(configPath, "z")).ok).toBe(false);
    await expect(stat(configPath)).rejects.toThrow();
  });

  it("C9 생성·수정·삭제 뒤에도 agents 아래 list 밖 키가 그대로다", async () => {
    await seed({ agents: { defaults: { x: 1 }, list: [] } });
    await createAgentProfile(configPath, "a", {});
    await updateAgentProfile(configPath, "a", { identity: { name: "에이" } });
    await createAgentProfile(configPath, "b", {});
    await deleteAgentProfile(configPath, "b");
    expect(JSON.parse(await fileNow())).toEqual({
      agents: { defaults: { x: 1 }, list: [{ id: "a", identity: { name: "에이" } }] },
    });
  });

  it("C11 파손 파일에서는 생성·수정·삭제 모두 ConfigCorruptError 로 실패하고 파일은 그대로다", async () => {
    const raw = "{ not json";
    await writeFile(configPath, raw, "utf-8");
    await expect(createAgentProfile(configPath, "a", {})).rejects.toBeInstanceOf(ConfigCorruptError);
    await expect(updateAgentProfile(configPath, "a", {})).rejects.toBeInstanceOf(ConfigCorruptError);
    await expect(deleteAgentProfile(configPath, "a")).rejects.toBeInstanceOf(ConfigCorruptError);
    expect(await fileNow()).toBe(raw);
  });

  it("C12 같은 id 생성 둘을 겹치면 하나만 되고 하나는 중복으로 거부된다", async () => {
    const results = await Promise.all([
      createAgentProfile(configPath, "a", {}),
      createAgentProfile(configPath, "a", {}),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? undefined : r.error.kind))).toEqual(["duplicate"]);
    expect(await ids()).toEqual(["a"]);
  });
});
