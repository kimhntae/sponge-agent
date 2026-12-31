/**
 * macOS `security` 대역 — 실제 키체인에 닿지 않고 `KeychainSecretStore` 가 넘기는 인자·표준 입력을 그대로 기록하고,
 * 실제 명령처럼 답한다(없음 = 44, `-i` 한 줄, `-X` 16진수). 잠금은 `locked`, 그 밖의 실패는 `next` 로 만든다.
 */
import type { RunSecurity, SecurityResult } from "../../src/platform/secrets/keychain-store.js";

export class FakeSecurity {
  readonly items = new Map<string, string>();
  readonly calls: { readonly args: readonly string[]; readonly stdin: string | undefined }[] = [];
  locked = false;
  /** 다음 호출 하나의 답. */
  next: SecurityResult | undefined;

  readonly run: RunSecurity = async (args, stdin) => {
    this.calls.push({ args, stdin });
    if (this.next !== undefined) {
      const answer = this.next;
      this.next = undefined;
      return answer;
    }
    if (this.locked) return { kind: "exited", code: 36, stdout: "" };
    if (args[0] === "-i") {
      const words = [...(stdin ?? "").matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) =>
        m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? ""),
      );
      this.items.set(keyOf(words), Buffer.from(after(words, "-X"), "hex").toString("utf-8"));
      return { kind: "exited", code: 0, stdout: "" };
    }
    const key = keyOf(args);
    const value = this.items.get(key);
    if (value === undefined) return { kind: "exited", code: 44, stdout: "" };
    if (args[0] === "delete-generic-password") this.items.delete(key);
    return { kind: "exited", code: 0, stdout: args[0] === "find-generic-password" ? `${value}\n` : "" };
  };

  get reads(): number {
    return this.calls.filter((call) => call.args[0] === "find-generic-password").length;
  }
}

const after = (words: readonly string[], flag: string): string => words[words.indexOf(flag) + 1] ?? "";
const keyOf = (words: readonly string[]): string => `${after(words, "-s")} ${after(words, "-a")}`;

/** 원문과 16진수, 두 모양 가운데 하나라도 있으면 샌 것이다. */
export function leaks(text: string, value: string): boolean {
  return text.includes(value) || text.toLowerCase().includes(Buffer.from(value, "utf-8").toString("hex"));
}
