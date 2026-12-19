/**
 * CLI 승인 창 — 추정 쓰기 (T-1233, 명세 PM-08). run 20261112_t1233-bash-guess-write §5 CLI1.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { buildConfirmOptions, ConfirmDialog } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

describe("CLI 승인 창 — 추정 쓰기 (PM-08)", () => {
  const presumed: PermissionChallengeParams = {
    command: "jq . /o/x.json",
    toolName: "bash",
    kind: "bash",
    mode: "write",
    paths: [{ path: "/o/x.json", mode: "write", basis: "presumed" }],
    scopes: ["once", "session-read", "persistent-read"],
  };
  const clear: PermissionChallengeParams = {
    command: "echo hi > /o/x",
    toolName: "bash",
    kind: "bash",
    mode: "write",
    paths: [{ path: "/o/x", mode: "write" }],
    scopes: ["once", "session", "persistent"],
  };

  it.each(["ko", "en"] as const)("PM-08 CLI1 %s: 추정 쓰기 창은 불확실 줄과 한 번·읽기만 두 선택지를 그린다", (locale) => {
    const text = cliText(locale).confirm;
    expect(buildConfirmOptions(presumed, text)).toEqual([
      { label: text.scope.once, answer: "once" },
      { label: text.scope["session-read"], answer: "session-read" },
      { label: text.scope["persistent-read"], answer: "persistent-read" },
      { label: text.deny, answer: "deny" },
    ]);
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: presumed, onSelect: vi.fn(), text, columns: 200 }));
    expect(out.replace(/\s+/g, " ")).toContain(text.presumedWriteNote);
    for (const label of [text.scope.once, text.scope["session-read"], text.scope["persistent-read"]]) expect(out).toContain(label);
    expect(text.scope["session-read"]).not.toBe(text.scope.session);
    expect(text.scope["persistent-read"]).not.toBe(text.scope.persistent);
  });

  it("PM-08 CLI1 확실한 쓰기 창은 그대로 — 불확실 줄이 없다", () => {
    const text = cliText("ko").confirm;
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: clear, onSelect: vi.fn(), text, columns: 200 }));
    expect(out.replace(/\s+/g, " ")).not.toContain(text.presumedWriteNote);
    expect(buildConfirmOptions(clear, text).map((o) => o.answer)).toEqual(["once", "session", "persistent", "deny"]);
  });
});
