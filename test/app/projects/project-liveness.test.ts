import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { createProjectLiveness } from "../../../src/app/projects/project-liveness.js";
import { emptyProjectRegistry, type RegistryParseResult } from "../../../src/contracts/projects/registry.js";

function registryWith(names: readonly string[]): { loadRegistry(): RegistryParseResult } {
  return {
    loadRegistry: () => {
      const value = emptyProjectRegistry();
      for (const name of names) value.projects[name] = { dir: `/tmp/${name}` };
      return { ok: true, value, invalidEntries: [] };
    },
  };
}

describe("createProjectLiveness (T-1231)", () => {
  it("C9 레지스트리에 있는 프로젝트는 살아 있다", () => {
    expect(createProjectLiveness(registryWith(["work"]))("work")).toBe(true);
  });

  it("C10 레지스트리에 없는 프로젝트는 살아 있지 않다 — 등록 안 된 daily 도 예외가 아니다", () => {
    const live = createProjectLiveness(registryWith(["work"]));
    expect(live("gone")).toBe(false);
    expect(live("daily")).toBe(false);
  });

  it("C10 레지스트리를 못 읽으면 삭제로 보지 않는다", () => {
    const live = createProjectLiveness({ loadRegistry: () => ({ ok: false, reason: "broken" }) });
    expect(live("anything")).toBe(true);
  });

  it("L1 실제 store 의 못 읽은 registry 도 live 이고, 그 읽기가 store 의 감지를 거친다 (T-1520)", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "sponge-liveness-"));
    try {
      const kinds: string[] = [];
      const store = new ProjectStore({ dataDir, onRegistryUnreadable: (kind) => kinds.push(kind) });
      mkdirSync(path.join(dataDir, "state"), { recursive: true });
      writeFileSync(path.join(dataDir, "state", "projects.json"), "{ broken", "utf-8");
      const live = createProjectLiveness(store);
      expect(live("work")).toBe(true);
      expect(live("other")).toBe(true);
      expect(kinds).toEqual(["parse"]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("매 호출마다 레지스트리를 다시 읽는다 — 삭제가 바로 반영된다", () => {
    const names = ["work"];
    const live = createProjectLiveness(registryWith(names));
    expect(live("work")).toBe(true);
    names.pop();
    expect(live("work")).toBe(false);
  });
});
