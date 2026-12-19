import { describe, expect, it, vi } from "vitest";
import { createLogWriteFailureNotice } from "../../../../src/adapters/channels/cli/log-write-failure-notice.js";

const TEXT = "로그를 쓰지 못했습니다 /tmp/x/cli.log";

function setup() {
  const show = vi.fn();
  const notice = createLogWriteFailureNotice({ show, text: () => TEXT });
  return { show, notice };
}

describe("cli.log 첫 쓰기 실패 안내 (T-525)", () => {
  it("N1 화면 준비 전 실패는 들고 있다가 screenReady() 때 한 번 보인다", () => {
    const { show, notice } = setup();
    notice.onFirstWriteError();
    expect(show).toHaveBeenCalledTimes(0);
    notice.screenReady();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N2 화면 준비 뒤 실패는 그 자리에서 보인다", () => {
    const { show, notice } = setup();
    notice.screenReady();
    notice.onFirstWriteError();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N3 실패가 없으면 아무것도 보이지 않는다", () => {
    const { show, notice } = setup();
    notice.screenReady();
    expect(show).not.toHaveBeenCalled();
  });

  it("N4 준비 전 실패 두 번 → 준비: 한 번", () => {
    const { show, notice } = setup();
    notice.onFirstWriteError();
    notice.onFirstWriteError();
    notice.screenReady();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N5 준비 전 실패 → 준비 → 다시 실패: 누적 한 번", () => {
    const { show, notice } = setup();
    notice.onFirstWriteError();
    notice.screenReady();
    notice.onFirstWriteError();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N6 준비 전 실패 → screenReady() 두 번: 한 번", () => {
    const { show, notice } = setup();
    notice.onFirstWriteError();
    notice.screenReady();
    notice.screenReady();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N7 준비 → 실패 두 번: 한 번", () => {
    const { show, notice } = setup();
    notice.screenReady();
    notice.onFirstWriteError();
    notice.onFirstWriteError();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("N8 넘긴 문구를 그대로 경고 수준으로 보인다", () => {
    for (const order of ["before", "after"] as const) {
      const { show, notice } = setup();
      if (order === "before") {
        notice.onFirstWriteError();
        notice.screenReady();
      } else {
        notice.screenReady();
        notice.onFirstWriteError();
      }
      expect(show).toHaveBeenCalledWith(TEXT, "warning");
    }
  });
});
