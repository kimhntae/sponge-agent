/**
 * 승인 라우터 — project-fs-boundary Phase B §5 (e) T-B45~T-B49·T-B51 (D-B4, 명세 PM-11).
 */
import { describe, it, expect, vi } from "vitest";
import { createApprovalRouter } from "../../../src/app/security/approval-router.js";
import { APPROVAL_TIMEOUT_MS, type ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const req: ApprovalRequest = {
  kind: "path",
  toolName: "read_file",
  mode: "read",
  accesses: [{ path: "/secret/outside/x", mode: "read" }],
  scopes: ["once", "session"],
};

const browserAction: ApprovalRequest = {
  kind: "browser-action",
  toolName: "browser_click",
  mode: "write",
  scopes: ["once"],
  browserAction: { site: "shop.example.com", action: "click", element: { kind: "button", label: "주문하기" } },
};

describe("createApprovalRouter — 브라우저 행동 승인 (T-1471 R-11)", () => {
  it("PM-29 행동 승인은 한 번만 받는다 — 세션·영구 답은 거부되고, 같은 행동을 다시 물으면 다시 표면으로 간다", async () => {
    const answers = ["once", "session", "persistent"] as const;
    let i = 0;
    const surface = vi.fn(() => Promise.resolve(answers[i++]!));
    const router = createApprovalRouter({ surfaces: [surface] });
    const ctx = { sessionKey: "project:daily:cli", channelType: "cli" as const };
    expect(await router.request(browserAction, ctx)).toBe("once");
    expect(await router.request(browserAction, ctx)).toBe("deny");
    expect(await router.request(browserAction, ctx)).toBe("deny");
    expect(surface).toHaveBeenCalledTimes(3);
  });
});

describe("createApprovalRouter", () => {
  it("T-B45·T-B46 표면이 없으면 unavailable + ask_no_surface(경로 없음)", async () => {
    const logger = new InMemoryStructuredLogger();
    const surface = vi.fn(() => undefined);
    const router = createApprovalRouter({ surfaces: [surface, surface], logger });
    expect(await router.request(req, { sessionKey: "project:daily:cron:job", channelType: "cli" })).toBe("unavailable");
    const events = logger.snapshot().filter((e) => e.event === "path_boundary.ask_no_surface");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("/secret");
  });

  it("앞 표면이 undefined면 다음 표면이 답한다", async () => {
    const router = createApprovalRouter({
      surfaces: [() => undefined, () => Promise.resolve("session" as const)],
    });
    expect(await router.request(req, { sessionKey: "k", channelType: "cli", runId: "r" })).toBe("session");
  });

  it("T-B47 T-1929 표면 reject·throw는 unanswered — 사용자의 deny 와 다른 값, 로그 approval_failed", async () => {
    const logger = new InMemoryStructuredLogger();
    const rejecting = createApprovalRouter({ surfaces: [() => Promise.reject(new Error("boom"))], logger });
    expect(await rejecting.request(req, { sessionKey: "k", channelType: "cli" })).toBe("unanswered");
    const throwing = createApprovalRouter({
      surfaces: [
        () => {
          throw new Error("sync boom");
        },
      ],
      logger,
    });
    expect(await throwing.request(req, { sessionKey: "k", channelType: "cli" })).toBe("unanswered");
    expect(logger.snapshot().filter((e) => e.event === "path_boundary.approval_failed")).toHaveLength(2);
  });

  it("T-B47 T-1929 타임아웃은 unanswered — 로그 approval_timeout 한 번", async () => {
    vi.useFakeTimers();
    try {
      const logger = new InMemoryStructuredLogger();
      const router = createApprovalRouter({ surfaces: [() => new Promise(() => {})], timeoutMs: 1_000, logger });
      const answer = router.request(req, { sessionKey: "k", channelType: "cli" });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await answer).toBe("unanswered");
      expect(logger.snapshot().filter((e) => e.event === "path_boundary.approval_timeout")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("T-1929 마감에 끊긴 표면이 abort 에 맞춰 deny 로 닫혀도(WS 대화) 결과는 unanswered — 사용자의 거부가 아니다", async () => {
    vi.useFakeTimers();
    try {
      const router = createApprovalRouter({
        surfaces: [
          (_r, _c, signal) =>
            new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve("deny"));
            }),
        ],
        timeoutMs: 1_000,
      });
      const answer = router.request(req, { sessionKey: "k", channelType: "cli" });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await answer).toBe("unanswered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T-1929 마감에 끊긴 표면이 abort 에 맞춰 reject 해도 결과는 unanswered", async () => {
    vi.useFakeTimers();
    try {
      const router = createApprovalRouter({
        surfaces: [
          (_r, _c, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("closed")));
            }),
        ],
        timeoutMs: 1_000,
      });
      const answer = router.request(req, { sessionKey: "k", channelType: "cli" });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await answer).toBe("unanswered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T-1929 C3c 표면이 문자열 unanswered 를 돌려주면(조작된 버튼) deny — 표면은 '답 없음' 문장을 고를 수 없다", async () => {
    // A surface's type cannot hold "unanswered"; this boundary cast stands in for a tampered callback.
    const tampered = "unanswered" as unknown as "once";
    const router = createApprovalRouter({ surfaces: [() => Promise.resolve(tampered)] });
    expect(await router.request(req, { sessionKey: "k", channelType: "cli" })).toBe("deny");
  });

  it("T-B51 제공하지 않은 범위로 답하면 deny", async () => {
    const router = createApprovalRouter({ surfaces: [() => Promise.resolve("persistent" as const)] });
    expect(await router.request(req, { sessionKey: "k", channelType: "cli" })).toBe("deny");
  });

  it("PM-09 F-28 폴더 선택지를 제시하지 않은 요청에 폴더 답이 오면 deny 다 — 넓히지 않는다", async () => {
    for (const answer of ["session-folder", "persistent-folder"] as const) {
      const router = createApprovalRouter({ surfaces: [() => Promise.resolve(answer)] });
      expect(await router.request(req, { sessionKey: "k", channelType: "cli" }), answer).toBe("deny");
    }
  });

  it("PM-09 제시한 폴더 선택지의 답은 그대로 돌려준다", async () => {
    const withFolder: ApprovalRequest = { ...req, scopes: ["once", "session", "session-folder"], folder: "/secret/outside" };
    const router = createApprovalRouter({ surfaces: [() => Promise.resolve("session-folder" as const)] });
    expect(await router.request(withFolder, { sessionKey: "k", channelType: "cli" })).toBe("session-folder");
    const other = createApprovalRouter({ surfaces: [() => Promise.resolve("persistent-folder" as const)] });
    expect(await other.request(withFolder, { sessionKey: "k", channelType: "cli" })).toBe("deny");
  });

  it("T-B48·T-B49 표면의 답(범위)을 그대로 돌려준다", async () => {
    const telegram = vi.fn(() => Promise.resolve("once" as const));
    const router = createApprovalRouter({ surfaces: [telegram] });
    expect(await router.request(req, { sessionKey: "k", channelType: "telegram" })).toBe("once");
    expect(telegram).toHaveBeenCalledTimes(1);
  });
});

/**
 * 사용자 프로필 변경 승인(`kind: "profile"`, 명세 PM-20) — 채널과 무관한 규칙은 path·bash 와 같다
 * (run 20261013_agent-harness-6-user-profile §5 UP-60·UP-61).
 */
describe("createApprovalRouter — 프로필 변경 요청", () => {
  const profileReq: ApprovalRequest = {
    kind: "profile",
    toolName: "user_profile_update",
    mode: "write",
    change: { remove: "- OK without asking: 없음", add: "- OK without asking: ZZ-PROFILE-MARK" },
    scopes: ["once"],
  };
  const ctx = { sessionKey: "project:daily:cli", channelType: "cli" as const, runId: "r" };

  it("UP-60 표면이 없으면 unavailable — 예약 실행에서 프로필 승인이 여기서 끝난다. 로그에 변경 내용이 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const router = createApprovalRouter({ surfaces: [() => undefined], logger });
    expect(await router.request(profileReq, { sessionKey: "project:daily:cron:job", channelType: "cli" })).toBe("unavailable");
    const events = logger.snapshot().filter((e) => e.event === "path_boundary.ask_no_surface");
    expect(events).toHaveLength(1);
    expect(events[0]!["kind"]).toBe("profile");
    expect(JSON.stringify(logger.snapshot())).not.toContain("ZZ-PROFILE-MARK");
  });

  it("UP-60 범위 밖 답(session·persistent)은 deny 다 — 한 번의 승인이 뒤 변경을 덮지 못한다", async () => {
    for (const answer of ["session", "persistent"] as const) {
      const router = createApprovalRouter({ surfaces: [() => Promise.resolve(answer)] });
      expect(await router.request(profileReq, ctx), answer).toBe("deny");
    }
    const once = createApprovalRouter({ surfaces: [() => Promise.resolve("once" as const)] });
    expect(await once.request(profileReq, ctx)).toBe("once");
  });

  it("UP-60 T-1929 제한 시간(120초) 초과와 표면의 예외는 unanswered 다", async () => {
    vi.useFakeTimers();
    try {
      const router = createApprovalRouter({ surfaces: [() => new Promise(() => {})] });
      const answer = router.request(profileReq, ctx);
      await vi.advanceTimersByTimeAsync(119_999);
      await vi.advanceTimersByTimeAsync(2);
      expect(await answer).toBe("unanswered");
    } finally {
      vi.useRealTimers();
    }
    const rejecting = createApprovalRouter({ surfaces: [() => Promise.reject(new Error("boom"))] });
    expect(await rejecting.request(profileReq, ctx)).toBe("unanswered");
    const throwing = createApprovalRouter({
      surfaces: [
        () => {
          throw new Error("sync boom");
        },
      ],
    });
    expect(await throwing.request(profileReq, ctx)).toBe("unanswered");
  });

  it("UP-61 표면은 받은 요청을 그대로 받는다 — path 요청에 change 가 생기지 않고 profile 요청의 change 는 그대로다", async () => {
    const seen: ApprovalRequest[] = [];
    const router = createApprovalRouter({
      surfaces: [
        (request) => {
          seen.push(request);
          return Promise.resolve("once" as const);
        },
      ],
    });
    await router.request(req, ctx);
    await router.request(profileReq, ctx);
    expect(seen[0]).toBe(req);
    expect("change" in seen[0]!).toBe(false);
    expect(seen[1]).toBe(profileReq);
  });
});

describe("createApprovalRouter — 승인 대기 시간은 계약의 상수 하나 (T-554 D2 · T4)", () => {
  it("APPROVAL_TIMEOUT_MS 는 120초다", () => {
    expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
  });

  it("T-1929 timeoutMs 를 안 주면 APPROVAL_TIMEOUT_MS - 1 까지 기다리고, 그 시점에 unanswered", async () => {
    vi.useFakeTimers();
    try {
      const router = createApprovalRouter({ surfaces: [() => new Promise(() => {})] });
      let answer: string | undefined;
      void router.request(req, { sessionKey: "k", channelType: "cli", runId: "r" }).then((value) => {
        answer = value;
      });
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS - 1);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toBe("unanswered");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createApprovalRouter — 마감은 라우터 하나, 끝나면 창구에 알린다 (T-298)", () => {
  const ctx = { sessionKey: "k", channelType: "cli" as const, runId: "r" };

  it("R1 T-298 T-1929 시간 초과면 창구 signal 이 끊긴다 — unanswered 를 받는 시점에 이미 끊겨 있다", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const router = createApprovalRouter({
        surfaces: [
          (_r, _c, s) => {
            signal = s;
            return new Promise(() => {});
          },
        ],
      });
      let abortedAtAnswer: boolean | undefined;
      let answer: string | undefined;
      void router.request(req, ctx).then((value) => {
        answer = value;
        abortedAtAnswer = signal?.aborted;
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toBe("unanswered");
      expect(abortedAtAnswer).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R2 T-298 마감 전 답이면 signal 은 끊기지 않는다", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const router = createApprovalRouter({
        surfaces: [
          (_r, _c, s) => {
            signal = s;
            return Promise.resolve("once" as const);
          },
        ],
      });
      expect(await router.request(req, ctx)).toBe("once");
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS * 2);
      expect(signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("R3 T-298 범위 밖 답(deny 로 바뀜)도 signal 을 끊지 않는다", async () => {
    let signal: AbortSignal | undefined;
    const router = createApprovalRouter({
      surfaces: [
        (_r, _c, s) => {
          signal = s;
          return Promise.resolve("persistent" as const);
        },
      ],
    });
    expect(await router.request(req, ctx)).toBe("deny");
    expect(signal?.aborted).toBe(false);
  });

  it("R4 T-298 T-1929 창구 promise 가 reject 면 signal 이 끊기고 unanswered", async () => {
    let signal: AbortSignal | undefined;
    const router = createApprovalRouter({
      surfaces: [
        (_r, _c, s) => {
          signal = s;
          return Promise.reject(new Error("boom"));
        },
      ],
    });
    expect(await router.request(req, ctx)).toBe("unanswered");
    expect(signal?.aborted).toBe(true);
  });

  it("R5 T-298 T-1929 창구가 동기 throw 하면 그대로 unanswered", async () => {
    const router = createApprovalRouter({
      surfaces: [
        () => {
          throw new Error("sync boom");
        },
      ],
    });
    expect(await router.request(req, ctx)).toBe("unanswered");
  });

  it("R6 T-298 요청마다 signal 이 따로 — 먼저 연 요청만 마감되면 그 signal 만 끊긴다", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const router = createApprovalRouter({
        surfaces: [
          (_r, _c, s) => {
            signals.push(s);
            return new Promise(() => {});
          },
        ],
      });
      void router.request(req, ctx);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS / 2);
      void router.request(req, ctx);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS / 2);
      expect(signals).toHaveLength(2);
      expect(signals[0]!.aborted).toBe(true);
      expect(signals[1]!.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("T171-L1 로그의 paths 수는 경로 요청이면 accesses 수, 경로 없는 종류면 0 이고 이벤트 이름은 그대로다", async () => {
    const logger = new InMemoryStructuredLogger();
    const router = createApprovalRouter({ surfaces: [() => undefined], logger });
    const twoPaths: ApprovalRequest = { ...req, accesses: [...req.accesses, { path: "/secret/outside/y", mode: "read" }] };
    const cron: ApprovalRequest = {
      kind: "cron",
      toolName: "cron_create",
      mode: "write",
      cron: { project: "p", schedule: "s", prompt: "q", purpose: "skip-dry-run" },
      scopes: ["once"],
    };
    await router.request(twoPaths, { sessionKey: "k", channelType: "cli" });
    await router.request(cron, { sessionKey: "k", channelType: "cli" });
    const events = logger.snapshot().filter((e) => e.event === "path_boundary.ask_no_surface");
    expect(events.map((e) => [e["kind"], e["paths"]])).toEqual([
      ["path", 2],
      ["cron", 0],
    ]);
  });
});

/** 종류별 제공 범위는 contracts 표가 정하고 라우터가 표면 앞에서 한 번 적용한다 (T-1534 design §5 R1~R4). */
describe("createApprovalRouter — 종류 표로 범위를 좁힌다 (T-1534)", () => {
  const ctx = { sessionKey: "project:daily:cli", channelType: "cli" as const };
  const wide = ["once", "session", "persistent"] as const;
  const profile: ApprovalRequest = {
    kind: "profile",
    toolName: "user_profile",
    mode: "write",
    scopes: [...wide],
    change: { add: "- x" },
  };
  /** A surface that records what it was shown and answers `answer`. */
  const recording = (answer: "once" | "session" | "persistent") => {
    const seen: ApprovalRequest[] = [];
    const surface = (r: ApprovalRequest) => {
      seen.push(r);
      return Promise.resolve(answer);
    };
    return { seen, surface };
  };

  it("T-1534 R1 PM-20 생산자가 넓게 보내도 profile 표면은 once 만 받고 once 답은 통과한다", async () => {
    const { seen, surface } = recording("once");
    const router = createApprovalRouter({ surfaces: [surface] });
    expect(await router.request(profile, ctx)).toBe("once");
    expect(seen[0]?.scopes).toEqual(["once"]);
  });

  it("T-1534 R2 PM-20 좁힌 목록 밖의 session 답은 deny", async () => {
    const router = createApprovalRouter({ surfaces: [() => Promise.resolve("session" as const)] });
    expect(await router.request(profile, ctx)).toBe("deny");
  });

  it("T-1534 R3 PM-26 by-trust 종류(browser)는 받은 범위 그대로, session 답은 통과", async () => {
    const scopes = [...wide, "session-domain", "persistent-domain"] as const;
    const browser: ApprovalRequest = {
      kind: "browser",
      toolName: "browser_open",
      mode: "read",
      scopes: [...scopes],
      browser: { site: "a.example.com", window: "anonymous", domain: "example.com" },
    };
    const { seen, surface } = recording("session");
    const router = createApprovalRouter({ surfaces: [surface] });
    expect(await router.request(browser, ctx)).toBe("session");
    expect(seen[0]?.scopes).toEqual(scopes);
  });

  it("T-1534 R4 PM-29 browser-action 이 넓게 와도 표면은 once·session 만 받고 persistent 답은 deny (T-1859)", async () => {
    const { seen, surface } = recording("persistent");
    const router = createApprovalRouter({ surfaces: [surface] });
    expect(await router.request({ ...browserAction, scopes: [...wide] }, ctx)).toBe("deny");
    expect(seen[0]?.scopes).toEqual(["once", "session"]);
  });

  it("PM-29 누르기 질문이 세션을 제안하면 session 답이 통과하고, 다른 한 번만 종류는 그대로 once 만 (T-1859 C19)", async () => {
    const { seen, surface } = recording("session");
    const router = createApprovalRouter({ surfaces: [surface] });
    expect(await router.request({ ...browserAction, scopes: ["once", "session"] }, ctx)).toBe("session");
    expect(seen[0]?.scopes).toEqual(["once", "session"]);
    const once = createApprovalRouter({ surfaces: [() => Promise.resolve("session" as const)] });
    expect(await once.request(profile, ctx)).toBe("deny");
  });
});
