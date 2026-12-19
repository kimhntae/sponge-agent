/**
 * 경로 목록은 프로그램 글자(heredoc 본문·다시 읽은 따옴표 인자)를 읽지 않는다 — 셸이 직접 여는 낱말만 (T-1109,
 * 사용자 결정 1, 명세 PM-12). run 20261108_t1109-bash-guess-advisory §5 L1~L6.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listLiteralPaths } from "../../../src/core/security/path-escape.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { ToolDefinition } from "../../../src/contracts/tools/registry.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const H = { homeDir: "/h" };
/** The 2026-11-08 real-use command: `</a>` in the regex gave `/a` an outside-write approval window. */
const ANCHOR_SCRIPT = "python3 - <<'EOF'\nimport re\nfor m in re.finditer(r'<a href=\"(.*?)\">(.*?)</a>', s):\n    print(m)\nEOF";

describe("listLiteralPaths — 프로그램 글자 (T-1109)", () => {
  it("PM-12 L1 heredoc 본문의 정규식 `</a>` 는 경로가 아니다", () => {
    expect(listLiteralPaths(ANCHOR_SCRIPT, H)).toEqual([]);
  });

  it("PM-12 L2 인터프리터에 넘긴 따옴표 글자 속 밖 경로는 목록에 없다", () => {
    expect(listLiteralPaths(`python3 -c 'open("/outside/r").read()'`, H)).toEqual([]);
  });

  it("PM-05 L3 셸이 직접 여는 인자·리다이렉트 대상은 그대로 읽는다 — heredoc 을 단 명령의 리다이렉트도", () => {
    expect(listLiteralPaths("cat /outside/r", H)).toEqual(["/outside/r"]);
    expect(listLiteralPaths("echo x > /outside/w", H)).toEqual(["/outside/w"]);
    expect(listLiteralPaths("python3 - > /outside/w <<'EOF'\nprint(1)\nEOF", H)).toEqual(["/outside/w"]);
  });

  it("PM-06 L4 heredoc 본문의 봉인 경로도 목록에 없다 — 거부는 커널 몫", () => {
    expect(listLiteralPaths("python3 - <<'EOF'\nopen('/h/.ssh/id_x').read()\nEOF", H)).toEqual([]);
  });

  it("L5 T-1108 회귀 — 나눗셈 `/` 는 루트가 아니다", () => {
    expect(listLiteralPaths("python3 - <<'EOF'\np = OUT_DIR / f'{name}.md'\nEOF", H)).toEqual([]);
  });
});

describe("BashPermissionGate — 프로그램 글자 (T-1109)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
  function setup() {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const boundary = f.boundary({});
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    return { gate: new BashPermissionGate({ homeDir: f.homeDir }), ctx, approval };
  }

  it("PM-12 L1 실사용 오탐 재현 — 승인 창 없이 통과한다(실제 실행·점검 모두)", async () => {
    const { gate, ctx, approval } = setup();
    expect(await gate.checkTool(tool, { command: ANCHOR_SCRIPT, leaveToKernel: "macos-seatbelt" }, ctx)).toEqual({
      verdict: "allow",
    });
    expect(await gate.checkTool(tool, { command: ANCHOR_SCRIPT }, ctx)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 L3 같은 명령의 셸 리다이렉트 밖 쓰기는 묻는다", async () => {
    const { gate, ctx, approval } = setup();
    const out = `${f.tmp}/out.txt`;
    await gate.checkTool(tool, { command: `python3 - > ${out} <<'EOF'\nprint('</a>')\nEOF` }, ctx);
    expect(approval.mock.calls.map((call) => call[0].accesses)).toEqual([[{ path: out, mode: "write" }]]);
  });

  it("PM-12 L6 사전 점검(엄격 판정)도 프로그램 글자의 밖 경로를 예보하지 않는다 — 결정 6", async () => {
    const { gate, ctx, approval } = setup();
    expect(await gate.checkTool(tool, { command: `python3 -c 'open("${f.tmp}/x","w")'` }, ctx)).toEqual({
      verdict: "allow",
    });
    expect(approval).not.toHaveBeenCalled();
  });
});
