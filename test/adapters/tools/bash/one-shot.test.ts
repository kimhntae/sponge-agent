/**
 * 한 번 실행(one-shot)의 출력 자르기 (T-554 C13).
 *
 * 상시 셸과 같은 상한(`MAX_OUTPUT_BYTES`)·같은 표식(`truncationMarker`)을 쓴다. one-shot 은 앞부분만 남기고
 * (메모리는 상한까지만), 바이트 기준으로 자르되 멀티바이트 문자 가운데서 자르지 않는다.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cappedOutput, extendKernelForOnce, runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { MAX_OUTPUT_BYTES, truncationMarker } from "../../../../src/adapters/tools/bash/shared.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const never = new AbortController().signal;

function collect(maxBytes: number, chunks: readonly string[]): string {
  const out = cappedOutput(maxBytes);
  for (const chunk of chunks) out.push(Buffer.from(chunk, "utf8"));
  return out.text();
}

describe("extendKernelForOnce — 핵심 경로 축 (T-1753)", () => {
  it("PM-07 CR-O1 한 번 승인은 쓰기만 넓히고 핵심 경로 뿌리는 그대로 싣는다", () => {
    const kernel: KernelSandbox = {
      backend: "macos-seatbelt",
      spec: makeSandboxSpec({ denyUnlinkRoots: ["/"] }),
    };
    // A direct child of `/` approved once — the case the pin exists for.
    const once = extendKernelForOnce(kernel, ["/sponge-once-approved"]);
    expect(once.spec.denyUnlinkRoots).toEqual(["/"]);
    expect(once.spec.writePaths).toContain("/sponge-once-approved");
  });
});

describe("상한·표식 — 상시 셸과 한 곳", () => {
  it("T15 상한은 1MB, 표식 문구는 상시 셸의 것과 같다", () => {
    expect(MAX_OUTPUT_BYTES).toBe(1_000_000);
    expect(truncationMarker(42)).toBe("\n…[truncated 42 bytes]…\n");
  });
});

describe("cappedOutput — one-shot 한 스트림", () => {
  it("T15 ① 상한 미만·상한과 같음 — 원문 그대로, 표식 없음", () => {
    expect(collect(16, ["hello ", "world"])).toBe("hello world");
    expect(collect(16, ["0123456789abcdef"])).toBe("0123456789abcdef");
  });

  it("T15 ② 상한 초과 ASCII — 앞 16바이트 + 잘린 바이트 수 표식", () => {
    const text = "0123456789abcdefXYZ"; // 19 bytes
    expect(collect(16, [text])).toBe(`0123456789abcdef${truncationMarker(3)}`);
    // 여러 청크로 와도 같다.
    expect(collect(16, ["0123456789", "abcdefX", "YZ"])).toBe(`0123456789abcdef${truncationMarker(3)}`);
  });

  it("T15 ③ 상한 경계에 걸친 한글 — 문자 가운데서 자르지 않고, 덜어낸 바이트도 셈에 넣는다", () => {
    // "가" 는 3바이트. 15바이트 = 다섯 글자, 16바이트째는 여섯째 글자의 첫 바이트.
    const text = "가나다라마바사"; // 21 bytes
    const out = collect(16, [text]);
    expect(out).not.toContain("�");
    expect(out).toBe(`가나다라마${truncationMarker(6)}`);
  });

  it("T15 ③ 청크 경계에서 쪼개진 문자도 깨지지 않는다", () => {
    const bytes = Buffer.from("가나", "utf8");
    const out = cappedOutput(16);
    out.push(bytes.subarray(0, 2));
    out.push(bytes.subarray(2));
    expect(out.text()).toBe("가나");
  });

  it("T15 4바이트 문자(이모지)도 경계에서 통째로 덜어낸다", () => {
    // a b + 이모지 4바이트 + c = 7바이트. 5바이트에서 자르면 이모지 가운데다.
    expect(collect(5, ["ab😀c"])).toBe(`ab${truncationMarker(5)}`);
    // 6바이트면 이모지가 통째로 들어간다.
    expect(collect(6, ["ab😀c"])).toBe(`ab😀${truncationMarker(1)}`);
  });

  it("T15 상한을 넘은 뒤 들어온 청크는 버려지고 바이트 수만 센다", () => {
    expect(collect(4, ["abcd", "efgh", "ij"])).toBe(`abcd${truncationMarker(6)}`);
  });
});

describe.runIf(process.platform === "darwin")("runOneShot — maxOutputBytes (macOS seatbelt)", () => {
  let f: SharedZoneFixture | undefined;
  afterEach(() => {
    f?.cleanup();
    f = undefined;
  });

  it("T15 실제 프로세스 출력도 같은 규칙으로 잘린다 — stdout 은 앞부분+표식, 짧은 stderr 는 그대로", async () => {
    f = makeSharedZoneFixture();
    const kernel = { backend: "macos-seatbelt" as const, spec: f.boundary({ trust: "live-owner" }).spec };
    const out = await runOneShot(kernel, "printf '0123456789abcdefXYZ'; printf 'err' >&2", {
      cwd: f.projectDir,
      timeoutMs: 10_000,
      signal: never,
      maxOutputBytes: 16,
    });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe(`0123456789abcdef${truncationMarker(3)}`);
    expect(out.stderr).toBe("err");
  });
});
