import { describe, it, expect } from "vitest";
import { createReplReducer, initialState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { Modal, ProjectPrompt } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const reduce = createReplReducer(cliText("ko").repl);
type State = ReturnType<typeof initialState>;

const draftPrompt: ProjectPrompt = {
  kind: "skill-draft",
  name: "daily",
  question: { title: "초안 daily 승인?", lines: ["본문"], yes: "예", no: "아니요", defaultAnswer: false },
};
const draftModal: Modal = { kind: "project-prompt", prompt: draftPrompt };
const ask = { command: "Allow path?" } as unknown as PermissionChallengeParams;

const mismatch = {
  type: "DEFAULT_MODEL_MISMATCH_BLOCKED" as const,
  savedProfileId: "a",
  fallbackProfileId: "b",
  profiles: [],
  originalMessage: "hi",
};

function withDraft(): State {
  return { ...initialState(), modal: draftModal };
}

describe("강제 모델 피커가 닫는 스킬 초안 질문 (T-1259)", () => {
  it("피커가 초안 질문을 닫으면 보관하고, 모델을 고르면 다시 연다", () => {
    const picker = reduce(withDraft(), mismatch);
    expect(picker.modal).toEqual({ kind: "model-picker", after: draftModal });
    const done = reduce(picker, { type: "MODEL_SET", profileId: "b", modelDisplay: "B" });
    expect(done.modal).toEqual(draftModal);
  });

  it("피커를 Esc 로 닫아도 초안 질문이 돌아온다", () => {
    const picker = reduce(withDraft(), mismatch);
    expect(reduce(picker, { type: "MODEL_PICKER_CLOSE" }).modal).toEqual(draftModal);
  });

  it("보관할 것이 없으면 피커가 닫힌 뒤 창이 없다", () => {
    const picker = reduce(initialState(), mismatch);
    expect(picker.modal).toEqual({ kind: "model-picker" });
    expect(reduce(picker, { type: "MODEL_PICKER_CLOSE" }).modal).toBeNull();
  });

  it("사용자가 연 /project 선택창은 보관하지 않는다", () => {
    const pick: Modal = { kind: "project-prompt", prompt: { kind: "pick", mode: "use", title: "t", entries: [] } };
    const picker = reduce({ ...initialState(), modal: pick }, mismatch);
    expect(picker.modal).toEqual({ kind: "model-picker" });
  });

  it("피커 위에 승인이 오면 초안 질문은 승인 뒤로 이어진다 (modalRank 그대로)", () => {
    const picker = reduce(withDraft(), mismatch);
    const confirm = reduce(picker, { type: "PERMISSION_CHALLENGE", requestId: "r1", challenge: ask });
    expect(confirm.modal).toMatchObject({ kind: "confirm", after: draftModal });
  });

  it("승인 뒤에 피커가 열릴 때도 보관한 초안 질문을 피커가 이어받는다", () => {
    const confirm = reduce(withDraft(), { type: "PERMISSION_CHALLENGE", requestId: "r1", challenge: ask });
    const blocked = reduce(confirm, mismatch);
    expect(blocked.modal?.kind).toBe("confirm");
    const picker = reduce(blocked, { type: "PERMISSION_SETTLED", requestId: "r1" });
    expect(picker.modal).toEqual({ kind: "model-picker", after: draftModal });
    expect(reduce(picker, { type: "MODEL_PICKER_CLOSE" }).modal).toEqual(draftModal);
  });

  it("T-1296 거부가 한 번 더 와서 피커가 교체돼도 보관한 초안 질문을 이어받는다", () => {
    const picker = reduce(withDraft(), mismatch);
    const again = reduce(picker, { ...mismatch, originalMessage: "second" });
    expect(again.modal).toEqual({ kind: "model-picker", after: draftModal });
    expect(reduce(again, { type: "MODEL_PICKER_CLOSE" }).modal).toEqual(draftModal);
  });
});
