/**
 * Seatbelt (SBPL) 프로필의 **효과**를 판정하는 테스트 헬퍼 — `test/helpers/bwrap-effect.ts` 의 짝.
 * 프로필 글자를 규칙 목록으로 풀어, 어떤 경로가 읽히고 쓰이고 지워지는지 계산한다.
 *
 * 프로필 언어 가운데 `sandbox-profile.ts` 가 **파일 규칙에 실제로 쓰는 부분만** 푼다:
 * - 동작: `allow`·`deny` × `file-read*`·`file-write*`·`file-read-metadata`·`file-write-unlink`
 * - 필터: `subpath`·`literal`·`regex #"…"` (필터가 없으면 모든 경로)
 * - 순서: 경로에 맞는 규칙 중 **뒤에 온 것**이 이긴다. 시작은 `(allow default)` 의 허용.
 * - 예외 하나: `file-read-metadata` 허용은 같은 경로의 `file-read*` 거부보다 항상 이긴다
 *   (macOS 실측, run T-1162 — 같은 동작 안에서만 "뒤가 이긴다").
 *
 * 파일이 아닌 규칙(`network-outbound`·`mach-lookup`·`lsopen`·`appleevent-send`)은 명시한 이름만 건너뛴다.
 * 그 밖의 모르는 동작·필터·문법을 만나면 **던진다** — 조용히 무시하면 대조가 거짓 통과한다.
 */

export type SbplEffect = { read: boolean; write: boolean; unlink: boolean; stat: boolean };

type Filter = { kind: "subpath" | "literal"; value: string } | { kind: "regex"; re: RegExp };
type Rule = { verdict: "allow" | "deny"; operation: string; filters: Filter[] };

const NON_FILE_OPERATIONS: ReadonlySet<string> = new Set([
  "network-outbound",
  "mach-lookup",
  "lsopen",
  "appleevent-send",
]);
const FILE_OPERATIONS: ReadonlySet<string> = new Set([
  "file-read*",
  "file-write*",
  "file-read-metadata",
  "file-write-unlink",
]);

type Token = { t: "(" } | { t: ")" } | { t: "atom"; v: string } | { t: "str"; v: string } | { t: "re"; v: string };

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const readQuoted = (): string => {
    // text[i] is the opening quote
    let value = "";
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") {
        value += text[i + 1];
        i += 2;
      } else {
        value += text[i++];
      }
    }
    if (text[i] !== '"') throw new Error("sbpl-effect: unterminated string");
    i++;
    return value;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === ";") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "(" || c === ")") {
      out.push({ t: c });
      i++;
    } else if (c === '"') {
      out.push({ t: "str", v: readQuoted() });
    } else if (c === "#" && text[i + 1] === '"') {
      i++;
      // Regex literals keep their backslashes (they are regex escapes); only `\"` is a quote escape.
      let value = "";
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && text[i + 1] === '"') {
          value += '"';
          i += 2;
        } else if (text[i] === "\\") {
          value += text[i]! + text[i + 1]!;
          i += 2;
        } else {
          value += text[i++];
        }
      }
      if (text[i] !== '"') throw new Error("sbpl-effect: unterminated regex");
      i++;
      out.push({ t: "re", v: value });
    } else {
      let atom = "";
      while (i < text.length && !/[\s()"]/.test(text[i]!)) atom += text[i++];
      out.push({ t: "atom", v: atom });
    }
  }
  return out;
}

type Sexp = string | { str: string } | { re: string } | Sexp[];

function parseSexps(tokens: Token[]): Sexp[] {
  let pos = 0;
  const parseOne = (): Sexp => {
    const tok = tokens[pos++]!;
    if (tok.t === "(") {
      const list: Sexp[] = [];
      while (tokens[pos]?.t !== ")") {
        if (pos >= tokens.length) throw new Error("sbpl-effect: unbalanced parentheses");
        list.push(parseOne());
      }
      pos++;
      return list;
    }
    if (tok.t === ")") throw new Error("sbpl-effect: unexpected )");
    if (tok.t === "str") return { str: tok.v };
    if (tok.t === "re") return { re: tok.v };
    return tok.v;
  };
  const out: Sexp[] = [];
  while (pos < tokens.length) out.push(parseOne());
  return out;
}

function toFilter(sexp: Sexp): Filter {
  if (!Array.isArray(sexp) || sexp.length !== 2 || typeof sexp[0] !== "string") {
    throw new Error(`sbpl-effect: unknown filter ${JSON.stringify(sexp)}`);
  }
  const [name, arg] = sexp;
  if ((name === "subpath" || name === "literal") && typeof arg === "object" && !Array.isArray(arg) && "str" in arg) {
    return { kind: name, value: arg.str };
  }
  if (name === "regex" && typeof arg === "object" && !Array.isArray(arg) && "re" in arg) {
    return { kind: "regex", re: new RegExp(arg.re) };
  }
  throw new Error(`sbpl-effect: unknown filter ${JSON.stringify(sexp)}`);
}

export function parseSbpl(profile: string): Rule[] {
  const rules: Rule[] = [];
  for (const form of parseSexps(tokenize(profile))) {
    if (!Array.isArray(form) || typeof form[0] !== "string") throw new Error("sbpl-effect: unknown top-level form");
    const [head, operation, ...rest] = form;
    if (head === "version") continue;
    if (head !== "allow" && head !== "deny") throw new Error(`sbpl-effect: unknown rule ${String(head)}`);
    if (typeof operation !== "string") throw new Error("sbpl-effect: rule without an operation");
    if (operation === "default") {
      if (head !== "allow") throw new Error("sbpl-effect: only (allow default) is understood");
      continue;
    }
    if (NON_FILE_OPERATIONS.has(operation)) continue;
    if (!FILE_OPERATIONS.has(operation)) throw new Error(`sbpl-effect: unknown operation ${operation}`);
    rules.push({ verdict: head, operation, filters: rest.map(toFilter) });
  }
  return rules;
}

const matches = (filters: readonly Filter[], target: string): boolean =>
  filters.length === 0 ||
  filters.some((f) => {
    if (f.kind === "literal") return target === f.value;
    if (f.kind === "subpath") return f.value === "/" || target === f.value || target.startsWith(`${f.value}/`);
    return f.kind === "regex" && f.re.test(target);
  });

/** Which rule operations cover a concrete operation: `file-write*` covers `file-write-unlink`, and so on. */
const COVERS: Record<"read" | "write" | "unlink" | "stat", readonly string[]> = {
  read: ["file-read*"],
  write: ["file-write*"],
  unlink: ["file-write*", "file-write-unlink"],
  stat: ["file-read*", "file-read-metadata"],
};

function decide(rules: readonly Rule[], kind: keyof typeof COVERS, target: string): boolean {
  const covering = rules.filter((r) => COVERS[kind].includes(r.operation) && matches(r.filters, target));
  // A metadata allow wins over a `file-read*` deny wherever it stands (measured on macOS).
  if (kind === "stat" && covering.some((r) => r.verdict === "allow" && r.operation === "file-read-metadata")) return true;
  const last = covering[covering.length - 1];
  return last === undefined ? true : last.verdict === "allow";
}

/** What a Seatbelt profile lets a process do to `target` (an absolute, resolved path). */
export function sbplEffect(profile: string, target: string): SbplEffect {
  const rules = parseSbpl(profile);
  return {
    read: decide(rules, "read", target),
    write: decide(rules, "write", target),
    unlink: decide(rules, "unlink", target),
    stat: decide(rules, "stat", target),
  };
}
