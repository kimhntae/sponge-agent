import { describe, it, expect } from "vitest";
import {
  createProjectViaGateway,
  runProjectNew,
  type CreateProjectParams,
  type ProjectNewDeps,
} from "../../../src/entrypoints/sponge/commands/project.js";
import { formatChatStartLine, formatEnsureFailure } from "../../../src/entrypoints/sponge/commands/gateway.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import { harness, type World } from "./gateway-world.js";

const P = 4101;
const R = 4202;

function setup(world: Partial<World> = {}, options: { rpcFails?: boolean; rpcError?: Error } = {}) {
  const gateway = harness(world);
  /** 제출이 어느 길로 갔는가. */
  const routes: string[] = [];
  /** 제출된 시드. */
  const submitted: CreateProjectParams[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: ProjectNewDeps = {
    gateway: gateway.deps,
    submitViaGateway: async (params) => {
      routes.push("rpc");
      submitted.push(params);
      if (options.rpcFails) throw new Error("gateway RPC 타임아웃: project.new");
      if (options.rpcError) throw options.rpcError;
      return params.name;
    },
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
  };
  return { gateway, deps, routes, submitted, out: () => out.join(""), err: () => err.join("") };
}

describe("sponge project new — Gateway 판정 (4단계 D7·D11-1)", () => {
  it("T-128·T-135 Gateway가 응답하면 RPC로 한 번 보내고 파일을 직접 쓰지 않는다", async () => {
    const h = setup({ pid: P });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(0);
    expect(h.routes).toEqual(["rpc"]);
    expect(h.out()).toBe("[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). `sponge chat`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.\n");
    expect(h.submitted).toEqual([{ name: "alpha" }]);
  });

  // T-131 D4·D5: 버전이 다른 Gateway 는 유휴면 바꾼 뒤 RPC, 아니면 안내 후 1 (전에는 그대로 RPC 로 보냈다).
  it("T-129·C6-1 버전이 다른 Gateway가 유휴면 한 번 다시 띄운 뒤 RPC로 보낸다", async () => {
    const h = setup({
      pid: P,
      query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } },
      queryAfterLaunch: { kind: "ok", status: { uptime: 1, activeSessions: 0, pid: 0, keepAlive: [] } },
    });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(0);
    expect(h.routes).toEqual(["rpc"]);
    expect(h.gateway.calls.filter((c) => c.startsWith("sigterm:"))).toEqual([`sigterm:${String(P)}`]);
    expect(h.err()).toContain("지금 버전으로 다시 시작합니다");
  });

  it.each([
    ["바쁨", { pid: P, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 2 } } }, "진행 중인 일이 있어"],
    ["모름", { pid: P, query: { kind: "incompatible" } }, "알 수 없어"],
    ["남의 것", { responderPid: R, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } } }, "확인할 수 없어 멈추지 않습니다"],
  ] as Array<[string, Partial<World>, string]>)("C6-2·C6-3 버전이 다른 Gateway가 %s이면 만들지 않고 안내 후 1 — 직접 쓰지도 않는다", async (_name, world, phrase) => {
    const h = setup(world);
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual([]);
    expect(h.gateway.calls).toEqual([]);
    expect(h.err()).toContain(phrase);
  });

  it("T-130 W12 뜨는 중인 Gateway는 기다렸다가 RPC로 보낸다 — 그 사이 파일을 직접 쓰지 않는다", async () => {
    const h = setup({ pid: P, silent: true, tick: (clock, w) => (w.silent = clock < 2_400) });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(0);
    expect(h.routes).toEqual(["rpc"]);
  });

  it("T-130 W12 Gateway가 끝내 답하지 않으면 만들지 않고 실패한다", async () => {
    const h = setup({ pid: P, silent: true });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual([]);
    expect(h.err()).toContain("sponge gateway restart");
  });

  it("T-131 D2 남의 Gateway에는 보내지 않고, 파일도 쓰지 않고 거부한다", async () => {
    const h = setup({ responderPid: R });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual([]);
    for (const element of [`pid ${String(R)}`, "이 데이터 디렉토리의 Gateway가 아닙니다", `kill ${String(R)}`, "PORT"]) {
      expect(h.err()).toContain(element);
    }
  });

  it("T-134 W12 RPC가 실패해도 직접 쓰기로 넘어가지 않는다", async () => {
    const h = setup({ pid: P }, { rpcFails: true });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual(["rpc"]);
    expect(h.err()).toContain("타임아웃");
  });

  it("S1 이름 뒤의 말은 설명으로 RPC 에 실린다 — 묻지 않고 바로 끝난다 (T-162)", async () => {
    const h = setup({ pid: P });
    expect(await runProjectNew(["new", "crawl", "웹", "크롤링"], h.deps)).toBe(0);
    expect(h.routes).toEqual(["rpc"]);
    expect(h.submitted).toEqual([{ name: "crawl", purpose: "웹 크롤링" }]);
    expect(h.out()).toContain("/project use crawl");
  });

  it("인자가 틀리면 Gateway를 보지 않고 사용법을 낸다", async () => {
    for (const args of [[], ["new"], ["list", "x"], ["new", "Bad Name"]]) {
      const h = setup({ pid: P });
      expect(await runProjectNew(args, h.deps)).toBe(1);
      expect(h.routes).toEqual([]);
      expect(h.gateway.reads).toEqual([]);
    }
  });

  it("T-208 이름 규칙은 원본을 따른다 — my-app 은 거부, my_app 은 보낸다", async () => {
    for (const name of ["my-app", "_x", "x_", "a__b", "My"]) {
      const h = setup({ pid: P });
      expect(await runProjectNew(["new", name], h.deps), name).toBe(1);
      expect(h.routes, name).toEqual([]);
      expect(h.err(), name).toContain(name);
    }
    const ok = setup();
    expect(await runProjectNew(["new", "my_app"], ok.deps)).toBe(0);
    expect(ok.submitted.map((params) => params.name)).toEqual(["my_app"]);
  });
});

describe("sponge project new — 거부 문구 (T-440 §5 E2)", () => {
  it("E2 Gateway 가 켜져 있으면 Gateway 가 만든 같은 모양의 문구를 그대로 낸다", async () => {
    const ko = ownerCommandText("ko").project;
    const message = ko.failed(ko.reasons.exists("alpha"), "");
    const h = setup({ pid: P });
    const deps = {
      ...h.deps,
      submitViaGateway: async () => {
        throw new Error(message);
      },
    };
    expect(await runProjectNew(["new", "alpha"], deps)).toBe(1);
    expect(h.err()).toBe(`[sponge] ${message}\n`);
  });
});

describe("T-1524 sponge project new — 언제나 Gateway 를 거쳐 만든다", () => {
  const ko = ownerCommandText("ko").project;

  it("T-1524 G1 꺼져 있으면 띄운 뒤 RPC 로 한 번 보낸다", async () => {
    const h = setup();
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(0);
    expect(h.gateway.calls).toContain("spawn");
    expect(h.routes).toEqual(["rpc"]);
    expect(h.submitted).toEqual([{ name: "alpha" }]);
    expect(h.err()).toBe(formatChatStartLine(h.gateway.deps.text.gateway, "session-started", "session"));
    expect(h.out()).toBe("[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). `sponge chat`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.\n");
  });

  it("T-1524 G2 이미 떠 있으면 시작 줄 없이 보낸다", async () => {
    const h = setup({ pid: P });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(0);
    expect(h.gateway.calls).not.toContain("spawn");
    expect(h.routes).toEqual(["rpc"]);
    expect(h.err()).toBe("");
  });

  it("T-1524 G3 Gateway 가 아닌 프로그램이 포트를 쓰면 만들지 않고 실패한다 (T-132 F1 대체)", async () => {
    const h = setup({ portTaken: true });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual([]);
    expect(h.out()).toBe("");
    expect(h.err()).toBe(formatEnsureFailure(h.gateway.deps, { status: "blocked", reason: "port-taken" }));
  });

  it("T-1524 G4 시작이 실패하면 만들지 않고 실패한다 (T-133 대체)", async () => {
    const h = setup({ spawnThrows: true });
    expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
    expect(h.routes).toEqual([]);
    expect(h.out()).toBe("");
    expect(h.err()).not.toBe("");
  });

  it("T-1524 G5 꺼져 있다가 띄운 뒤 RPC 가 거절되면 그 거절 문구로 1 — 다시 보내지 않는다 (E1 대체)", async () => {
    for (const locale of ["ko", "en"] as const) {
      const text = ownerCommandText(locale).project;
      const message = text.failed(text.reasons.exists("alpha"), "");
      const h = setup({}, { rpcError: new Error(message) });
      expect(await runProjectNew(["new", "alpha"], h.deps)).toBe(1);
      expect(h.routes).toEqual(["rpc"]);
      expect(h.err().endsWith(`[sponge] ${message}\n`)).toBe(true);
      expect(h.out()).toBe("");
    }
    expect(ko.failed(ko.reasons.exists("alpha"), "")).not.toContain("project already exists");
  });

  it("T-1524 S2 꺼져 있어도 설명이 RPC 에 실린다 (S2 대체)", async () => {
    const h = setup();
    expect(await runProjectNew(["new", "crawl", "웹 크롤링"], h.deps)).toBe(0);
    expect(h.routes).toEqual(["rpc"]);
    expect(h.submitted).toEqual([{ name: "crawl", purpose: "웹 크롤링" }]);
  });

  it("T-1524 FP2 첫 프로젝트가 쓰는 공용 함수 — 띄운 뒤 RPC, 실패는 알리고 undefined", async () => {
    const ok = setup();
    expect(await createProjectViaGateway(ok.deps, { name: "work" })).toBe("work");
    expect(ok.routes).toEqual(["rpc"]);
    const blocked = setup({ portTaken: true });
    expect(await createProjectViaGateway(blocked.deps, { name: "work" })).toBeUndefined();
    expect(blocked.routes).toEqual([]);
    expect(blocked.err()).toBe(formatEnsureFailure(blocked.gateway.deps, { status: "blocked", reason: "port-taken" }));
  });
});
