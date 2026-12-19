/**
 * CLI 승인 창의 종류별 특성 (T-1534 design §5 C1~C4).
 *
 * 선택지·제목을 완전성 검사(switch + `satisfies never`)로 옮기는 리팩터가 창을 바꾸지 않았는지 지킨다.
 * 기대값은 리팩터 전 코드에서 뜬 인라인 스냅숏이다 — 이 파일의 스냅숏이 바뀌면 동작이 바뀐 것이다.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { buildConfirmOptions, ConfirmDialog } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { parsePermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const KO = cliText("ko").confirm;
const WIDE = ["once", "session", "persistent"];

function view(raw: Record<string, unknown>): { answers: string[]; title: string } {
  const challenge = parsePermissionChallengeParams(raw);
  const screen = renderToString(React.createElement(ConfirmDialog, { challenge, onSelect: () => undefined, text: KO }), {
    columns: 200,
  });
  const title = (screen.split("\n")[1] ?? "").replace(/[│]/g, "").trim();
  return { answers: buildConfirmOptions(challenge, KO).map((o) => `${o.answer}:${o.label}`), title };
}

const RAW: Record<string, Record<string, unknown>> = {
  path: { command: "", kind: "path", toolName: "read_file", mode: "read", scopes: WIDE, paths: [{ path: "/tmp/a", mode: "read" }] },
  bash: { command: "cat /tmp/a", kind: "bash", toolName: "bash", mode: "read", scopes: WIDE, paths: [{ path: "/tmp/a", mode: "read" }] },
  profile: { command: "USER.md: add", kind: "profile", toolName: "user_profile", mode: "write", scopes: WIDE, change: { add: "- x" } },
  cron: {
    command: "Register?",
    kind: "cron",
    toolName: "cron_create",
    mode: "write",
    scopes: WIDE,
    cron: { project: "p", schedule: "0 9 * * *", prompt: "hi", purpose: "skip-dry-run" },
  },
  cronUpdate: {
    command: "Change?",
    kind: "cron",
    toolName: "cron_update",
    mode: "write",
    scopes: WIDE,
    cron: { project: "p", schedule: "0 9 * * *", prompt: "hi", purpose: "skip-dry-run", action: "update" },
  },
  rollback: {
    command: "Roll back?",
    kind: "rollback",
    toolName: "rollback",
    mode: "write",
    scopes: WIDE,
    rollback: { project: "p", file: "AGENTS.md", sources: ["web_fetch"], lines: ["x"], changedSince: false },
  },
  projectCreate: { command: "Create?", kind: "project", toolName: "project_create", mode: "write", scopes: WIDE, project: { action: "create", name: "s" } },
  projectDelete: { command: "Delete?", kind: "project", toolName: "project_delete", mode: "delete", scopes: WIDE, project: { action: "delete", name: "s" } },
  browser: {
    command: "Open?",
    kind: "browser",
    toolName: "browser_open",
    mode: "read",
    scopes: [...WIDE, "session-domain", "persistent-domain"],
    browser: { site: "a.example.com", window: "anonymous", domain: "example.com" },
  },
  browserAction: {
    command: "Press?",
    kind: "browser-action",
    toolName: "browser_click",
    mode: "write",
    scopes: WIDE,
    browserAction: { site: "a.example.com", action: "click", element: { kind: "button", label: "OK" } },
  },
  plain: { command: "rm x", scopes: WIDE },
};

describe("T-1534 C1 종류별 창 — 선택지와 제목", () => {
  it("C1 종류마다 선택지·제목이 리팩터 전과 같다 (PK-11: 점검 선택 창 두 칸만 T-1777 값 · PM-29: 누르기 창의 세션은 T-1859 값)", () => {
    const all = Object.fromEntries(Object.entries(RAW).map(([name, raw]) => [name, view(raw)]));
    expect(all).toMatchInlineSnapshot(`
      {
        "bash": {
          "answers": [
            "once:한 번 허용",
            "session:이 세션 동안 허용",
            "persistent:영구 허용 (/grants 로 해제)",
            "deny:거부",
          ],
          "title": "프로젝트 폴더 밖 접근 승인 — bash · 읽기",
        },
        "browser": {
          "answers": [
            "once:한 번 허용",
            "session:이 세션 동안 허용",
            "persistent:영구 허용 (/grants 로 해제)",
            "session-domain:이 세션 동안 허용 — 도메인 전체",
            "persistent-domain:영구 허용 — 도메인 전체 (/grants 로 해제)",
            "deny:거부",
          ],
          "title": "프로젝트 브라우저로 사이트를 열까요? — a.example.com",
        },
        "browserAction": {
          "answers": [
            "once:한 번 허용",
            "session:이 세션 동안 허용",
            "deny:거부",
          ],
          "title": "로그인한 창에서 누를까요? — a.example.com",
        },
        "cron": {
          "answers": [
            "deny:점검하고 등록",
            "once:점검 없이 등록",
          ],
          "title": "예약을 등록합니다. 사전 점검은 어떻게 할까요? — p",
        },
        "cronUpdate": {
          "answers": [
            "deny:점검하고 고치기",
            "once:점검 없이 고치기",
          ],
          "title": "예약을 고칩니다. 사전 점검은 어떻게 할까요? — p",
        },
        "path": {
          "answers": [
            "once:한 번 허용",
            "session:이 세션 동안 허용",
            "persistent:영구 허용 (/grants 로 해제)",
            "deny:거부",
          ],
          "title": "프로젝트 폴더 밖 접근 승인 — read_file · 읽기",
        },
        "plain": {
          "answers": [
            "once:한 번 허용",
            "session:이 세션 동안 허용",
            "persistent:영구 허용 (/grants 로 해제)",
            "deny:거부",
          ],
          "title": "실행 허가 필요",
        },
        "profile": {
          "answers": [
            "once:한 번 허용",
            "deny:거부",
          ],
          "title": "사용자 프로필(USER.md) 변경 승인 — 모든 프로젝트에 적용됩니다",
        },
        "projectCreate": {
          "answers": [
            "once:만들기",
            "deny:그만두기 (Esc)",
          ],
          "title": "새 프로젝트를 만들까요? — s",
        },
        "projectDelete": {
          "answers": [
            "once:지우기",
            "deny:그만두기 (Esc)",
          ],
          "title": "프로젝트를 지울까요? — s",
        },
        "rollback": {
          "answers": [
            "once:되돌리기",
            "deny:그대로 두기 (Esc)",
          ],
          "title": "의심스러운 쓰기를 되돌릴까요? — p · AGENTS.md",
        },
      }
    `);
  });
});

describe("T-1534 C2~C4 한 번만 허용 경계", () => {
  it("C2 PM-20·PM-29 상세가 떨어진 profile·browser-action 은 넓은 범위가 와도 once·deny", () => {
    expect(view({ command: "x", kind: "profile", scopes: WIDE }).answers).toMatchInlineSnapshot(`
      [
        "once:한 번 허용",
        "deny:거부",
      ]
    `);
    expect(view({ command: "x", kind: "browser-action", scopes: WIDE }).answers).toMatchInlineSnapshot(`
      [
        "once:한 번 허용",
        "deny:거부",
      ]
    `);
  });

  it("C3 scopes 가 없는 옛 요청(plain·bash)", () => {
    expect(view({ command: "rm x" }).answers).toMatchInlineSnapshot(`
      [
        "once:한 번 허용",
        "deny:거부",
      ]
    `);
    expect(view({ command: "rm x", kind: "bash", paths: [{ path: "/tmp/a", mode: "write" }] }).answers).toMatchInlineSnapshot(`
      [
        "once:한 번 허용",
        "deny:거부",
      ]
    `);
  });

  it("C4 PM-20 session 만 온 profile 도 once·deny", () => {
    expect(view({ ...RAW["profile"], scopes: ["session"] }).answers).toMatchInlineSnapshot(`
      [
        "once:한 번 허용",
        "deny:거부",
      ]
    `);
  });
});
