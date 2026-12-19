/**
 * 임시 구역의 실행 파일 링크 픽스처 (T-2037) — 실제 해석기로 경계를 만들고, 실제 게이트에 묻고, 실제 커널에서 돌린다.
 * 판정 표(`executable-link-table`)와 공격·커널 케이스(`executable-link-kernel`)가 같은 픽스처를 본다.
 */
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import { runOneShot } from "../../src/adapters/tools/bash/one-shot.js";
import { BashPermissionGate } from "../../src/adapters/tools/bash/permission-gate.js";
import { defineTool } from "../../src/adapters/tools/define-tool.js";
import type { ChannelContext } from "../../src/contracts/channels/adapter.js";
import type { PermissionResult } from "../../src/contracts/permission/types.js";
import type { ApprovalAccess, RequestPathApproval } from "../../src/contracts/security/approval.js";
import type { InputTrust } from "../../src/contracts/projects/context.js";
import type { StructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { machineBackend, machineKernel } from "./kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "./shared-zone-fixture.js";
import { TEST_TOOL_SECURITY } from "./tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

export type Trust = "live-owner" | "deferred-owner";
export const TRUSTS: readonly Trust[] = ["live-owner", "deferred-owner"];

export interface Judged {
  readonly result: PermissionResult;
  readonly asked: readonly ApprovalAccess[];
}

export interface JudgeOptions {
  readonly approval?: RequestPathApproval;
  readonly bypassOn?: boolean;
  /** 경계 정보(`sandbox`·`pathGrants`)를 빼고 묻는다. */
  readonly noBoundary?: boolean;
  readonly logger?: StructuredLogger;
}

export interface ExecutableLinkFixture {
  readonly f: SharedZoneFixture;
  /** 임시 구역(`$TMPDIR`)의 실제 경로. */
  readonly zone: string;
  /** 홈의 `docs` — 실행 파일 `tool`(`RAN`)·글 `f`(`HOMEFILE`)가 있다. */
  readonly docs: string;
  /** `~/.ssh/id`(`SEALED`). */
  readonly sealed: string;
  link(target: string, at: string): string;
  script(at: string, body: string): void;
  judge(trust: InputTrust, command: string, options?: JudgeOptions): Promise<Judged>;
  /** 커널에서 돌린다. 제한(기본 15초)에 걸리면 exit 1 이고 stderr 가 `[timeout …]` 으로 끝난다. */
  run(trust: InputTrust, command: string, timeoutMs?: number): ReturnType<typeof runOneShot>;
}

export function makeExecutableLinkFixture(): ExecutableLinkFixture {
  const f = makeSharedZoneFixture();
  const zone = path.join(f.tmp, "zone");
  const docs = path.join(f.homeDir, "docs");
  const sealed = path.join(f.homeDir, ".ssh", "id");
  const script = (at: string, body: string): void => {
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, `#!/bin/sh\n${body}\n`);
    chmodSync(at, 0o755);
  };
  mkdirSync(zone);
  mkdirSync(path.dirname(sealed));
  writeFileSync(sealed, "SEALED\n");
  script(path.join(docs, "tool"), "echo RAN");
  writeFileSync(path.join(docs, "f"), "HOMEFILE\n");
  const link = (target: string, at: string): string => {
    mkdirSync(path.dirname(at), { recursive: true });
    rmSync(at, { force: true });
    symlinkSync(target, at);
    return at;
  };
  const boundary = (trust: InputTrust, bypassOn = false) =>
    f.boundary({ trust, bypassOn, tempZoneRoots: ["/tmp", zone] });
  return {
    f,
    zone,
    docs,
    sealed,
    link,
    script,
    judge: async (trust, command, options = {}) => {
      const { spec, grants } = boundary(trust, options.bypassOn);
      const asked: ApprovalAccess[] = [];
      const answer = options.approval ?? (async () => ({ granted: false, reason: "denied" }) as const);
      const context: ChannelContext = {
        channelId: "c",
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: true,
        workspaceRoot: f.projectDir,
        ...(options.noBoundary === true ? {} : { sandbox: spec, pathGrants: grants }),
        // 예약 실행에는 승인 표면이 없다.
        ...(trust === "deferred-owner"
          ? {}
          : {
              requestPathApproval: async (request) => {
                asked.push(...request.accesses);
                return answer(request);
              },
            }),
      };
      const backend = machineBackend();
      const gate = new BashPermissionGate({
        homeDir: f.homeDir,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      });
      // 실제 실행과 같은 입력 — 커널이 막는 규칙은 커널에 맡긴다.
      const result = await gate.checkTool(tool, { command, ...(backend ? { leaveToKernel: backend } : {}) }, context);
      return { result, asked };
    },
    run: (trust, command, timeoutMs = 15_000) =>
      runOneShot(machineKernel(boundary(trust).spec), `export TMPDIR=${zone} HOME=${f.homeDir}; ${command}`, {
        cwd: f.projectDir,
        timeoutMs,
        signal: new AbortController().signal,
      }),
  };
}
