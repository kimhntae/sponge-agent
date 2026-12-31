/**
 * PM-33 물어 보는 흐름 (T-2040 §5 P3·P5·O9·G1~G4·G6·N1~N3·S5·S9·K3~K5·F1~F3) — 실제 기록 파일·승인 파일 위에서 본다.
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import type { ApprovalAnswer, ApprovalRequest, ApprovalResult } from "../../../src/contracts/security/approval.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { WebAddressOutcome, WebAddressRequest, WebAddressUse } from "../../../src/contracts/security/web-grants.js";
import { formatGrantList } from "../../../src/contracts/security/path-grants.js";
import { BrowserGrantStore, combineGrantAdmins } from "../../../src/app/security/browser-grant-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import { mayReturnExternalText } from "../../../src/app/security/tool-capability-tables.js";
import { WebAddressGate } from "../../../src/app/security/web-address-gate.js";
import { WebGrantStore } from "../../../src/app/security/web-grant-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { decideBrowserAccess } from "../../../src/core/security/browser-access.js";
import { readWebAddress } from "../../../src/core/security/web-address.js";
import { markForwarded } from "../../../src/core/sessions/forwarded-message.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { WebGrantFileStore } from "../../../src/platform/projects/web-grant-file.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { startCpuTimer } from "../../helpers/cpu-time.js";

const KEY = normalizeStoreSessionKey("project:alpha:cli:main");
const OTHER = normalizeStoreSessionKey("project:alpha:cli:other");
const NEWS = normalizeStoreSessionKey("project:news:cli:main");
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const A = "https://a.test/";
const B = "https://www.b.com/x";

const roots: string[] = [];
const writers: JsonlTranscriptWriter[] = [];
// A finished run's last line may still be queued; a write landing while the folder is removed fails `rmdir` (T-2122).
afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.settle();
  for (const root of roots.splice(0)) cleanupDir(root);
});

const user = (text: string, runId = "r1"): TranscriptEntryShape => ({ role: "user", text, runId, channel: "cli" });
const page = (text: string, runId = "r1"): TranscriptEntryShape => ({ role: "tool", toolName: "web_fetch", input: { url: A }, result: { text }, runId });
const use = (url: string): WebAddressUse => readWebAddress(url)!;
const asks = (...urls: string[]): WebAddressRequest => ({ toolName: "web_fetch", uses: urls.map(use) });

/** 데이터 폴더 하나 위의 Gateway 한 번 — 같은 폴더로 다시 만들면 다시 띄운 것이다. */
function assemble(dataDir = newDataDir()) {
  const layout = dataLayout(dataDir);
  const logger = new InMemoryStructuredLogger();
  let loads = 0;
  const file = new WebGrantFileStore({ file: (id) => layout.projectState(id).webGrantsFile, logger });
  const grants = new WebGrantStore({ file, logger });
  const writer: JsonlTranscriptWriter = new JsonlTranscriptWriter({
    dataDir,
    logger,
    debugEnabled: false,
    onAppend: (key, id, entry) => gate.recordAppended(key, id, entry),
  });
  writers.push(writer);
  const gate = new WebAddressGate({
    grants,
    loadRecord: (key, id) => {
      loads += 1;
      return writer.loadWhole(key, id);
    },
    carriesOthersText: mayReturnExternalText,
    logger,
  });
  const windows: ApprovalRequest[] = [];
  let answer: (request: ApprovalRequest) => ApprovalResult | Promise<ApprovalResult> = () => "deny";
  const open = (request: WebAddressRequest, over: { key?: typeof KEY; runId?: string; trust?: SessionTrust; sessionId?: string } = {}): Promise<WebAddressOutcome> =>
    gate.authorize(
      {
        key: over.key ?? KEY,
        getTrust: () => over.trust ?? OWNER,
        getRunId: () => over.runId ?? "r1",
        getChannelType: () => "cli",
        getConversation: () => ({ sessionKey: over.key ?? KEY, sessionId: over.sessionId ?? "s1" }),
        requestApproval: async (asked) => {
          windows.push(asked);
          return answer(asked);
        },
      },
      request,
    );
  return {
    dataDir, layout, logger, writer, gate, grants, windows, open,
    append: (entry: TranscriptEntryShape, key: string = KEY, sessionId = "s1") => writer.append(key, sessionId, entry),
    answerWith: (next: ApprovalAnswer | "unanswered" | ((request: ApprovalRequest) => ApprovalResult | Promise<ApprovalResult>)) => {
      answer = typeof next === "function" ? next : () => next;
    },
    loads: () => loads,
    events: (event: string) => logger.snapshot().filter((e) => e.event === event),
  };
}

function newDataDir(): string {
  const root = makeTempDir("sponge-web-gate-");
  roots.push(root);
  for (const name of ["alpha", "news"]) mkdirSync(dataLayout(root).projectState(name).transcriptsDir, { recursive: true });
  return root;
}

/** 사용자가 친 A 를 읽은 대화. */
function afterReading(dataDir?: string) {
  const t = assemble(dataDir);
  t.append(user(`${A} 읽어줘`));
  t.append(page(`다음 글: ${B}`));
  return t;
}

describe("묻기", () => {
  it("PM-33 P1 거부하면 막고, 창에 사이트·주소·나온 곳이 있다", async () => {
    const t = afterReading();
    expect(await t.open(asks(B))).toEqual({ ok: false, reason: "denied", site: "www.b.com" });
    expect(t.windows).toMatchObject([
      {
        kind: "web-address",
        scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
        webAddress: { site: "www.b.com", addresses: [B], from: "page", domain: "b.com" },
      },
    ]);
  });

  it("PM-33 P1 읽은 글에 없는 주소는 에이전트가 만든 것으로, 리디렉션은 넘긴 것으로 적는다", async () => {
    const t = afterReading();
    await t.open(asks(`${B}?name=seojian`));
    await t.open({ ...asks("https://c.com/"), redirected: true });
    expect(t.windows.map((w) => w.kind === "web-address" && w.webAddress.from)).toEqual(["agent", "redirect"]);
  });

  it("PM-33 승인 로그는 답만 남기고 주소는 적지 않는다 — 주소에 개인 정보가 실렸을 수 있다", async () => {
    const t = afterReading();
    await t.open(asks(`${B}?name=seojian`));
    expect(t.events("web_address.approval")).toMatchObject([{ toolName: "web_fetch", answer: "deny" }]);
    expect(JSON.stringify(t.logger.snapshot())).not.toContain("seojian");
  });

  it("PM-33 P2 사용자가 친 주소는 묻지 않는다", async () => {
    const t = afterReading();
    expect(await t.open(asks(A))).toEqual({ ok: true });
    expect(t.windows).toHaveLength(0);
  });

  it("PM-33 P5 물을 화면이 없으면 거부하고 사유를 알린다", async () => {
    const t = afterReading();
    t.answerWith("unavailable");
    expect(await t.open(asks(B))).toEqual({ ok: false, reason: "unavailable", site: "www.b.com" });
  });

  it("PM-33 P7 예약·제3자 세션은 묻지도 기록을 읽지도 않는다", async () => {
    const t = afterReading();
    expect(await t.open(asks(B), { trust: { reach: "owner-only", trust: "deferred-owner" } })).toEqual({ ok: true });
    expect(await t.open(asks(B), { trust: { reach: "third-party", trust: "third-party" } })).toEqual({ ok: true });
    expect([t.windows.length, t.loads()]).toEqual([0, 0]);
  });

  it("PM-33 O9 기록에 깨진 줄이 있으면 읽은 것으로 보고 묻는다", async () => {
    const t = assemble();
    writeFileSync(t.writer.resolvePath(KEY, "s1"), '{"role":"user","te\n');
    expect((await t.open(asks(B))).ok).toBe(false);
    expect(t.events("transcript.load.bad_lines")).toHaveLength(1);
  });

  it("PM-33 O9 기록을 열 수 없으면 읽은 것으로 보고 묻는다", async () => {
    const t = assemble();
    // 파일 자리에 폴더가 있으면 어느 사용자로 돌려도 읽을 수 없다.
    mkdirSync(t.writer.resolvePath(KEY, "s1"));
    expect((await t.open(asks(B))).ok).toBe(false);
    expect(t.events("transcript.load.failed")).toHaveLength(1);
  });

  it("PM-33 P6 기록이 없는 새 대화는 묻지 않는다", async () => {
    const t = assemble();
    expect(await t.open(asks(B))).toEqual({ ok: true });
  });

  it("PM-33 S5 사이트가 둘이면 하나씩 묻고, 둘째를 거부하면 전체를 막는다", async () => {
    const t = afterReading();
    t.answerWith((asked) => (asked.kind === "web-address" && asked.webAddress.site === "c.com" ? "deny" : "once"));
    expect(await t.open({ ...asks(B, "https://c.com/"), toolName: "bash", command: "curl …" })).toEqual({ ok: false, reason: "denied", site: "c.com" });
    expect(t.windows).toHaveLength(2);
  });

  it("PM-33 같은 실행의 호출 둘은 창을 하나씩 띄우고, 앞 답이 뒤 호출을 덮는다", async () => {
    const t = afterReading();
    let open = 0;
    let most = 0;
    t.answerWith(async (): Promise<ApprovalResult> => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 10));
      open -= 1;
      return "session";
    });
    const outcomes = await Promise.all([t.open(asks(B)), t.open(asks("https://www.b.com/y")), t.open(asks("https://c.com/"))]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect([t.windows.length, most]).toEqual([2, 1]);
  });

  it("PM-33 끝난 실행이 남긴 창을 다음 실행이 기다리지 않는다", async () => {
    const t = afterReading();
    t.answerWith(() => new Promise(() => {}));
    void t.open(asks(B), { runId: "r1" });
    await expect.poll(() => t.windows.length).toBe(1);
    t.answerWith("once");
    expect(await t.open(asks(B), { runId: "r2" })).toEqual({ ok: true });
  });
});

describe("승인과 거부", () => {
  it("PM-33 G1 한 번 승인은 그 호출만", async () => {
    const t = afterReading();
    t.answerWith("once");
    expect(await t.open(asks(B))).toEqual({ ok: true });
    await t.open(asks("https://www.b.com/y"));
    expect(t.windows).toHaveLength(2);
  });

  it("PM-33 G2 세션 승인은 그 세션의 모든 도구에, 세션 끝·재시작·다른 세션에서는 묻는다", async () => {
    const t = afterReading();
    t.append(page("x"), OTHER, "s2");
    t.answerWith("session");
    await t.open(asks(B));
    expect(await t.open({ ...asks("https://www.b.com/y"), toolName: "bash" })).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
    await t.open(asks(B), { key: OTHER, sessionId: "s2" });
    expect(t.windows).toHaveLength(2);
    t.grants.clearSession(KEY);
    await t.open(asks(B));
    expect(t.windows).toHaveLength(3);
    await t.writer.settle();
    const again = assemble(t.dataDir);
    await again.open(asks(B));
    expect(again.windows).toHaveLength(1);
  });

  it("PM-33 G3·F1 영구 승인은 web-grants.json 에 남아 재시작 뒤에도 묻지 않고, 다른 프로젝트는 묻는다", async () => {
    const t = afterReading();
    t.append(page("x"), NEWS, "s3");
    const manifest = t.layout.projectState("alpha").manifestFile;
    writeFileSync(manifest, '{"name":"alpha"}');
    t.answerWith("persistent");
    expect(await t.open(asks(B))).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(t.layout.projectState("alpha").webGrantsFile, "utf8"))).toEqual({
      version: 1,
      grants: [{ site: "www.b.com", domain: false, grantedAt: expect.any(String), via: "cli" }],
    });
    expect(readFileSync(manifest, "utf8")).toBe('{"name":"alpha"}');
    await t.writer.settle();
    const again = assemble(t.dataDir);
    expect(await again.open(asks(B))).toEqual({ ok: true });
    expect((await again.open(asks(B), { key: NEWS, sessionId: "s3" })).ok).toBe(false);
  });

  it("PM-33 G5 도메인 전체 승인은 그 아래 다른 호스트도 연다", async () => {
    const t = afterReading();
    t.answerWith("session-domain");
    await t.open(asks(B));
    expect(await t.open(asks("https://shop.b.com/"))).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 O4 별난 호스트의 창에 도메인으로 답하면 그 호출은 열리고, 다음 실행에서 다시 묻는다", async () => {
    const t = afterReading();
    t.answerWith("session-domain");
    const odd = { toolName: "bash", command: "…", uses: [{ url: "/dev/tcp/evil#.b.com/80", site: "evil#.b.com", key: undefined }] };
    expect(await t.open(odd)).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
    await t.open(odd, { runId: "r2" });
    expect(t.windows).toHaveLength(2);
  });

  it("PM-33 N1 거부한 사이트는 같은 실행에서 어느 도구로도 다시 묻지 않고 막는다", async () => {
    const t = afterReading();
    await t.open(asks(B));
    const again = await t.open({ ...asks("https://www.b.com/other"), toolName: "bash", command: "curl …" });
    expect(again).toEqual({ ok: false, reason: "denied-before", site: "www.b.com" });
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 N2 다음 실행에서는 다시 묻는다", async () => {
    const t = afterReading();
    await t.open(asks(B));
    await t.open(asks(B), { runId: "r2" });
    expect(t.windows).toHaveLength(2);
  });

  it("PM-33 N3 거부한 주소를 사용자가 직접 치면 같은 실행에서도 열린다", async () => {
    const t = afterReading();
    await t.open(asks(B));
    t.append(user(`${B} 열어도 돼`));
    expect(await t.open(asks(B))).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
  });
});

describe("브라우저 승인과의 관계, /grants", () => {
  function admins(t: ReturnType<typeof assemble>) {
    const manifests = { loadManifest: () => ({ ok: false, reason: "missing" }) as const, updateManifest: () => ({ ok: false, reason: "missing" }) as const };
    const browser = new BrowserGrantStore({ manifests });
    return { browser, admin: combineGrantAdmins(new PathGrantStore({ manifests, notApplied: () => [] }), browser, t.grants) };
  }

  it("PM-33 G4 브라우저 승인과 웹 주소 승인은 서로 열지 않는다", async () => {
    const t = afterReading();
    const { browser } = admins(t);
    browser.add(KEY, { site: "www.b.com", domain: false, window: "anonymous" }, "session", "cli");
    expect((await t.open(asks(B))).ok).toBe(false);
    t.grants.add(KEY, { site: "c.com", domain: false }, "session", "cli");
    const verdict = decideBrowserAccess({ address: { ok: true, host: "c.com" }, trust: "live-owner", window: "anonymous", grants: browser.view(KEY), hasSurface: true });
    expect(verdict.kind).toBe("ask");
  });

  it("PM-33 G6 /grants 에 따로 보이고, 철회하면 다시 묻고 브라우저 승인은 남는다", async () => {
    const t = afterReading();
    const { browser, admin } = admins(t);
    browser.add(KEY, { site: "www.b.com", domain: false, window: "anonymous" }, "session", "cli");
    t.grants.add(KEY, { site: "www.b.com", domain: false }, "persistent", "cli");
    t.grants.add(KEY, { site: "b.com", domain: true }, "session", "cli");
    expect(formatGrantList(admin.list(KEY), "ko").split("\n").slice(1)).toEqual([
      "1. [세션·사이트·익명 창] www.b.com",
      "2. [영구·웹 주소] www.b.com",
      "3. [세션·웹 주소] b.com (도메인 전체)",
    ]);
    expect(admin.revoke(KEY, 3).ok).toBe(true);
    expect(await t.open(asks(B))).toEqual({ ok: true });
    expect(admin.revoke(KEY, 2).ok).toBe(true);
    expect((await t.open(asks(B))).ok).toBe(false);
    expect(admin.list(KEY).map((g) => g.kind)).toEqual(["browser"]);
  });
});

describe("승인 파일이 온전하지 않을 때", () => {
  const entry = { site: "www.b.com", domain: false, grantedAt: "2026-12-14T00:00:00.000Z", via: "cli" };

  it.each([
    ["깨진 JSON", "{", "web_grants.unreadable"],
    ["더 새 판", JSON.stringify({ version: 2, grants: [entry] }), "web_grants.newer_format"],
  ])("PM-33 F2 %s 이면 승인 없음으로 보고 묻고 로그를 남긴다", async (_what, text, event) => {
    const t = afterReading();
    writeFileSync(t.layout.projectState("alpha").webGrantsFile, text);
    expect((await t.open(asks(B))).ok).toBe(false);
    expect(t.windows).toHaveLength(1);
    expect(t.events(event).length).toBeGreaterThan(0);
  });

  it("PM-33 F2 더 새 판의 파일은 덮어쓰지 않고, 이번 호출만 열며 저장되지 않았다고 알린다", async () => {
    const t = afterReading();
    const file = t.layout.projectState("alpha").webGrantsFile;
    const text = JSON.stringify({ version: 2, grants: [entry] });
    writeFileSync(file, text);
    t.answerWith("persistent");
    expect(await t.open(asks(B))).toEqual({ ok: true, unsaved: true });
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("PM-33 F2 깨진 파일은 옆으로 옮기고 새 승인을 저장한다", async () => {
    const t = afterReading();
    const file = t.layout.projectState("alpha").webGrantsFile;
    writeFileSync(file, "{");
    t.answerWith("persistent");
    expect(await t.open(asks(B))).toEqual({ ok: true });
    expect(readdirSync(path.dirname(file)).filter((name) => name.startsWith("web-grants.json.corrupt-"))).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("PM-33 F2 읽기 권한이 없으면 묻는다", async () => {
    const t = afterReading();
    const file = t.layout.projectState("alpha").webGrantsFile;
    writeFileSync(file, JSON.stringify({ version: 1, grants: [entry] }));
    chmodSync(file, 0o000);
    expect((await t.open(asks(B))).ok).toBe(false);
  });
});

describe("기록에서 되살리기", () => {
  it("PM-33 K3 이어 들은 것과 기록에서 되살린 것의 판정이 같다", async () => {
    const lines: TranscriptEntryShape[] = [
      user(`${A} 읽어줘`),
      page(`next ${B}`),
      { role: "tool", toolName: "mcp__sponge__web_search", input: {}, result: JSON.stringify({ results: [{ url: "https://s.com/r" }] }), runId: "r1" },
      { role: "tool", toolName: "skill_view", input: {}, result: "https://k.com/guide", runId: "r1" },
      { role: "tool", toolName: "read_file", input: {}, result: "https://f.com/in-file", runId: "r1" },
      { role: "assistant", text: "https://m.com/said", runId: "r1" },
      user("https://u.com/late", "r2"),
    ];
    const urls = [A, B, "https://s.com/r", "https://s.com/r?q=v", "https://k.com/guide", "https://f.com/in-file", "https://m.com/said", "https://u.com/late"];
    const judge = async (t: ReturnType<typeof assemble>): Promise<boolean[]> => {
      const verdicts: boolean[] = [];
      for (const [i, url] of urls.entries()) verdicts.push((await t.open(asks(url), { runId: `j${String(i)}` })).ok);
      return verdicts;
    };
    const live = assemble();
    await live.open(asks(B));
    for (const line of lines) live.append(line);
    const heard = await judge(live);
    await live.writer.settle();
    const reread = await judge(assemble(live.dataDir));
    expect(heard).toEqual([true, false, true, false, true, false, false, true]);
    expect(reread).toEqual(heard);
  });

  it("PM-33 K4 2만 줄(약 20MB) 기록의 첫 판정이 2초 안이다", async () => {
    const t = assemble();
    const filler = "가나다 lorem ipsum https://p.test/page ".repeat(22);
    const line = `${JSON.stringify(page(filler))}\n`;
    const asked = `${JSON.stringify(user(`${A} 읽어줘`))}\n`;
    writeFileSync(t.writer.resolvePath(KEY, "s1"), asked + line.repeat(20_000));
    // CPU time, not the wall clock: the wall clock also counts time spent waiting for other processes or asleep.
    const used = startCpuTimer();
    expect(await t.open(asks(A))).toEqual({ ok: true });
    expect(used()).toBeLessThan(2_000);
    expect((await t.open(asks(B))).ok).toBe(false);
  });

  it("PM-33 K5 첫 판정 둘이 함께 와도, 그 뒤 열 번을 더 판정해도 기록은 한 번만 읽는다", async () => {
    const t = afterReading();
    await Promise.all([t.open(asks(A)), t.open(asks(A))]);
    for (let i = 0; i < 10; i += 1) await t.open(asks(A));
    expect(t.loads()).toBe(1);
  });
});

describe("전달된 글의 주소 (T-2269)", () => {
  /** 읽은 글에는 없고 전달된 글에만 있는 주소 — 묻는 까닭이 전달뿐이다. */
  const F = "https://fwd.test/x";
  const R2 = { runId: "r2" };
  const forwarded = (text: string, runId = "r2"): TranscriptEntryShape => user(markForwarded(text), runId);
  const fromOf = (t: ReturnType<typeof assemble>): unknown[] => t.windows.map((w) => w.kind === "web-address" && w.webAddress.from);
  function afterForwarding(text = `좋은 글이에요 ${F}`) {
    const t = afterReading();
    t.append(forwarded(text));
    return t;
  }

  it.each([`좋은 글이에요 ${F}`, "좋은 글이에요 fwd.test/x"])("PM-33 G1 웹 글을 읽은 뒤 전달된 글 속 주소는 묻고, 거부하면 막는다 %j", async (text) => {
    const t = afterForwarding(text);
    expect(await t.open(asks(F), R2)).toEqual({ ok: false, reason: "denied", site: "fwd.test" });
    expect(t.windows).toMatchObject([{ kind: "web-address", webAddress: { site: "fwd.test", addresses: [F], from: "page" } }]);
  });

  it("PM-33 G2 웹 글을 읽지 않은 대화에서는 묻지 않고, 읽은 뒤부터 묻는다", async () => {
    const t = assemble();
    t.append(forwarded(F));
    t.append({ role: "assistant", text: "네", runId: "r2" });
    expect(await t.open(asks(F), R2)).toEqual({ ok: true });
    expect(t.windows).toHaveLength(0);
    t.append(page("본문", "r2"));
    expect((await t.open(asks(F), R2)).ok).toBe(false);
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 G3 거부한 뒤 그 주소를 직접 치면 묻지 않고 열린다", async () => {
    const t = afterForwarding();
    await t.open(asks(F), R2);
    t.append(user(`${F} 열어줘`, "r3"));
    expect(await t.open(asks(F), { runId: "r3" })).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 G4 전달된 주소에 값을 덧붙이면 에이전트가 만든 주소다", async () => {
    const t = afterForwarding();
    expect((await t.open(asks(`${F}?name=seojian`), R2)).ok).toBe(false);
    expect(fromOf(t)).toEqual(["agent"]);
    expect(JSON.stringify(t.logger.snapshot())).not.toContain("seojian");
  });

  it("PM-33 G5 이어 들은 것과 기록에서 되살린 것의 판정이 같다", async () => {
    const typed = "https://u.com/late";
    const judge = async (t: ReturnType<typeof assemble>) => {
      const opened: boolean[] = [];
      for (const [i, url] of [A, F, typed].entries()) opened.push((await t.open(asks(url), { runId: `j${String(i)}` })).ok);
      return { opened, from: fromOf(t) };
    };
    const live = assemble();
    // 기록을 먼저 읽혀, 뒤의 줄을 이어 듣게 한다.
    await live.open(asks(A));
    for (const line of [user(`${A} 읽어줘`), page("본문"), forwarded(F), user(typed, "r3")]) live.append(line);
    const heard = await judge(live);
    await live.writer.settle();
    expect(heard).toEqual({ opened: [true, false, true], from: ["page"] });
    expect(await judge(assemble(live.dataDir))).toEqual(heard);
  });

  it("PM-33 G6 셸 명령에 적힌 전달된 주소도 묻는다", async () => {
    const t = afterForwarding();
    expect((await t.open({ ...asks(F), toolName: "bash", command: `curl ${F}` }, R2)).ok).toBe(false);
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 G7 거부한 주소를 다시 전달해도 같은 실행에서 열리지 않는다", async () => {
    const t = afterForwarding();
    await t.open(asks(F), R2);
    t.append(forwarded(F));
    expect(await t.open(asks(F), R2)).toEqual({ ok: false, reason: "denied-before", site: "fwd.test" });
    expect(t.windows).toHaveLength(1);
  });
});

describe("직접 친 글인지 모르는 줄의 주소 (T-2289)", () => {
  /** 읽은 글에는 없고 사용자 줄에만 있는 주소. */
  const F = "https://old.test/x";
  type UserLine = Extract<TranscriptEntryShape, { role: "user" }>;
  const line = (url: string, over: Partial<UserLine>): TranscriptEntryShape => ({ role: "user", text: `${url} 참고`, runId: "r2", ...over });
  const TYPED = { channel: "telegram", typed: true } as const;

  it.each([
    ["칸이 없는 Telegram 줄", { channel: "telegram" }, true],
    ["채널을 모르는 줄", {}, true],
    ["직접 친 Telegram 줄", TYPED, false],
    ["CLI 줄", { channel: "cli" }, false],
  ])("PM-33 G8 웹 글을 읽은 뒤 %s 의 주소", async (_what, over, asked) => {
    const t = afterReading();
    t.append(line(F, over));
    const outcome = await t.open(asks(F), { runId: "r2" });
    expect(outcome).toEqual(asked ? { ok: false, reason: "denied", site: "old.test" } : { ok: true });
    expect(t.windows).toHaveLength(asked ? 1 : 0);
    if (asked) expect(t.windows).toMatchObject([{ webAddress: { addresses: [F], from: "page" } }]);
  });

  it("PM-33 G9 옛 줄의 주소는 웹 글을 읽은 뒤부터 묻고, 다시 직접 치면 열린다", async () => {
    const t = assemble();
    t.append(line(F, { channel: "telegram" }));
    t.append({ role: "assistant", text: "네", runId: "r2" });
    expect(await t.open(asks(F), { runId: "r2" })).toEqual({ ok: true });
    t.append(page("본문", "r2"));
    expect((await t.open(asks(F), { runId: "r2" })).ok).toBe(false);
    expect(t.windows).toHaveLength(1);
    t.append(line(F, { ...TYPED, runId: "r3" }));
    expect(await t.open(asks(F), { runId: "r3" })).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
  });

  it("PM-33 G10 이어 들은 것과 기록에서 되살린 것의 판정이 같다", async () => {
    const urls = [F, "https://typed.test/x", "https://cli.test/x"];
    const judge = async (t: ReturnType<typeof assemble>): Promise<boolean[]> => {
      const opened: boolean[] = [];
      for (const [i, url] of urls.entries()) opened.push((await t.open(asks(url), { runId: `j${String(i)}` })).ok);
      return opened;
    };
    const live = afterReading();
    // 기록을 먼저 읽혀, 뒤의 줄을 이어 듣게 한다.
    await live.open(asks(A));
    live.append(line(urls[0]!, { channel: "telegram" }));
    live.append(line(urls[1]!, TYPED));
    live.append(line(urls[2]!, { channel: "cli" }));
    const heard = await judge(live);
    await live.writer.settle();
    expect(heard).toEqual([false, true, true]);
    expect(await judge(assemble(live.dataDir))).toEqual(heard);
  });
});

describe("받은 파일에만 있던 주소 (T-2409)", () => {
  it("PM-33 AX3 received_file 로 읽은 글의 주소는 묻고, 사용자가 직접 적은 주소는 묻지 않는다", async () => {
    const t = assemble();
    t.append(user(`[파일 1개] ${A} 와 비교해줘`));
    t.append({ role: "tool", toolName: "received_file", input: { id: "2026-12-28-0123456789abcdef" }, result: `1\t${B}`, runId: "r1" });
    expect((await t.open(asks(B))).ok).toBe(false);
    expect(t.windows).toHaveLength(1);
    expect(await t.open(asks(A))).toEqual({ ok: true });
    expect(t.windows).toHaveLength(1);
  });
});
