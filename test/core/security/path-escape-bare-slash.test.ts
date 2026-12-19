/**
 * T-1108 다시 읽은 글자·heredoc 본문의 단독 `/` — run 20261108_t1108-bash-bare-slash §5 S-*.
 *
 * Python 나눗셈 `a / b`·sed 치환 안 `a / b` 가 루트 `/` 로 뽑혀 쓰기 추정 명령이 `write-covers-sealed` 로 hard 거부됐다
 * (crawl 실사용 11-08). 사용자 결정 A(2026-11-08): 다시 읽은 조각과 heredoc 본문에서만 슬래시로만 된 낱말을 경로 후보에서 뺀다.
 * 셸이 직접 여는 맨 위 낱말(`ls /`, `cp x /`)은 그대로다. 명세 PM-06·PM-12 unchanged.
 */
import { describe, expect, it } from "vitest";
import { listLiteralPaths } from "../../../src/core/security/path-escape.js";
import {
  readShellArgumentPieces,
  readShellArgumentReadings,
  readShellCommands,
  readShellPieces,
} from "../../../src/core/security/shell-write-targets.js";

const H = { homeDir: "/h" };
const paths = (command: string): string[] => listLiteralPaths(command, H);

const DROPPED: readonly (readonly [string, string])[] = [
  ["S-1", 'echo "a / b"'],
  ["S-2", 'python3 -c "print(1 / 2)"'],
  ["S-3", "python3 - <<'EOF'\np = a / b\nEOF"],
  ["S-4", 'sed -e "s|x|a / b|" f > g'],
  ["S-5", "cat <<EOF\n//\nEOF"],
  ["S-6", "python3 - <<EOF\nx = 4 // 2\nEOF"],
  ["S-7", "bash -c \"sh -c 'a / b'\""],
  ["S-8", "cat <<-EOF\n\t/\n\tEOF"],
  ["S-A4 (ls / 없음)", "cat <<A <<B\n/\nA\n/\nB"],
  ["S-A5", "cat <<EOF\na\nEOFX\nls /\nEOF"],
];

const KEPT: readonly (readonly [string, string])[] = [
  ["S-A1", "cat <<'EOF'\na / b\nEOF\nls /"],
  ["S-A2", "cat <<EOF > f\nx\nEOF\ncp x /"],
  ["S-A3", "cat <<-EOF\n\ta / b\n\tEOF\nls /"],
  ["S-A4", "cat <<A <<B\n/\nA\n/\nB\nls /"],
  ["S-A6", "cat <<EOF\n$(cp x /)\nEOF"],
  ["S-D1", "ls /"],
  ["S-D2", "cp x /"],
  ["S-D3", "cat < /"],
  ["S-D4", "echo x > /"],
  ["S-D5", "cp x //"],
  ["S-D6", 'bash -c "a / b"; ls /'],
];

describe("T-1108 다시 읽은 글자·heredoc 본문의 단독 `/`", () => {
  it.each(DROPPED)(
    "%s 다시 읽은 글자·본문의 슬래시만 낱말은 경로 후보가 아니다 — %j",
    (_id, command) => {
      expect(paths(command)).not.toContain("/");
    },
  );

  it.each(KEPT)(
    "%s 셸이 여는 낱말의 `/` 는 그대로 후보다 — %j",
    (_id, command) => {
      expect(paths(command)).toContain("/");
    },
  );

  // T-1109 (user decision 1, 2026-11-08, spec PM-12): program text is no longer read at all, so the real paths
  // T-1108 kept there are gone too — a sealed one meets the kernel read deny, a write the write allowlist.
  it("S-E1·S-E2·S-E3 다시 읽은 조각·본문의 경로도 읽지 않는다 (T-1109, PM-12)", () => {
    expect(paths('bash -c "cp a /tmp/x"')).toEqual([]);
    expect(paths('bash -c "cat ~/.ssh/id_rsa"')).toEqual([]);
    expect(paths('python3 - <<EOF\nopen("/etc/hosts")\nEOF')).toEqual([]);
  });

  it("S-E4 대입 꼴 `FOO=/` 는 셸 낱말 쪽만 남는다 — 다시 읽은 `/` 는 빠진다 (T-1109)", () => {
    expect(paths('bash -c "FOO=/ cmd x"')).toEqual(["/ cmd x"]);
  });

  it("S-E5 다시 읽은 조각에서는 슬래시만 낱말도 진짜 경로도 빠진다 (T-1109)", () => {
    expect(paths('bash -c "a / b /tmp/y"')).toEqual([]);
  });

  it("S-B1 write·command 읽기 결과는 변경 전과 같다", () => {
    for (const { command, pieces, commands } of B1_FIXED) {
      expect(
        JSON.parse(JSON.stringify(readShellPieces(command))),
        command,
      ).toEqual(pieces);
      expect(
        JSON.parse(JSON.stringify(readShellCommands(command))),
        command,
      ).toEqual(commands);
    }
  });

  it("S-C1 readShellArgumentReadings 의 words 는 readShellArgumentPieces 와 같다", () => {
    for (const [, command] of [
      ...DROPPED,
      ...KEPT,
      ["", 'bash -c "a / b /tmp/y"'],
      ["", "rm /o/x <<EOF\n/tmp\nEOF"],
    ]) {
      expect(
        readShellArgumentReadings(command!).map((r) => r.words),
        command,
      ).toEqual(readShellArgumentPieces(command!));
    }
  });

  it("S-C2 programText 는 다시 읽은 조각·본문 줄에서만 참이다", () => {
    const marks = (command: string) =>
      readShellArgumentReadings(command).map((r) => r.programText);
    expect(marks('echo "a b"')).toEqual([false, true]);
    expect(marks("cat <<EOF\nx y\nEOF")).toEqual([false, true, true]);
    expect(marks("ls x")).toEqual([false]);
  });

  it("S-DET 같은 입력은 같은 출력", () => {
    for (const [, command] of [...DROPPED, ...KEPT])
      expect(paths(command)).toEqual(paths(command));
  });
});

/** S-B1: `readShellPieces`·`readShellCommands` values taken on main 67e602fd before the change. */
const B1_FIXED: readonly {
  command: string;
  pieces: unknown;
  commands: unknown;
}[] = [
  {
    command: "python3 - <<'EOF'\np = a / b\nEOF",
    pieces: [
      {
        words: [
          {
            text: "python3",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
          {
            text: "-",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "python3 - <<'EOF'\np = a / b\nEOF",
        piped: false,
      },
    ],
    commands: [
      [
        { text: "python3", substitutions: [], inner: [] },
        { text: "-", substitutions: [], inner: [] },
      ],
      [
        { text: "p", substitutions: [], inner: [] },
        { text: "=", substitutions: [], inner: [] },
        { text: "a", substitutions: [], inner: [] },
        { text: "/", substitutions: [], inner: [] },
        { text: "b", substitutions: [], inner: [] },
      ],
      [{ text: "EOF", substitutions: [], inner: [] }],
    ],
  },
  {
    command: "cat <<'EOF'\na / b\nEOF\nls /",
    pieces: [
      {
        words: [
          {
            text: "cat",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "cat <<'EOF'\na / b\nEOF\n",
        piped: false,
      },
      {
        words: [
          {
            text: "ls",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
          {
            text: "/",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "ls /",
        piped: false,
      },
    ],
    commands: [
      [{ text: "cat", substitutions: [], inner: [] }],
      [
        { text: "a", substitutions: [], inner: [] },
        { text: "/", substitutions: [], inner: [] },
        { text: "b", substitutions: [], inner: [] },
      ],
      [{ text: "EOF", substitutions: [], inner: [] }],
      [
        { text: "ls", substitutions: [], inner: [] },
        { text: "/", substitutions: [], inner: [] },
      ],
    ],
  },
  {
    command: "cat <<A <<B\n/\nA\n/\nB\nls /",
    pieces: [
      {
        words: [
          {
            text: "cat",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "cat <<A <<B\n/\nA\n/\nB\n",
        piped: false,
      },
      {
        words: [
          {
            text: "ls",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
          {
            text: "/",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "ls /",
        piped: false,
      },
    ],
    commands: [
      [{ text: "cat", substitutions: [], inner: [] }],
      [{ text: "/", substitutions: [], inner: [] }],
      [{ text: "A", substitutions: [], inner: [] }],
      [{ text: "/", substitutions: [], inner: [] }],
      [{ text: "B", substitutions: [], inner: [] }],
      [
        { text: "ls", substitutions: [], inner: [] },
        { text: "/", substitutions: [], inner: [] },
      ],
    ],
  },
  {
    command: "cat <<-EOF\n\t/\n\tEOF",
    pieces: [
      {
        words: [
          {
            text: "cat",
            literal: true,
            homePrefixed: false,
            tmpPrefixed: false,
            hiddenMove: false,
          },
        ],
        writeTargets: [],
        nestedWriteTargets: [],
        hiddenMove: false,
        source: "cat <<-EOF\n\t/\n\tEOF",
        piped: false,
      },
    ],
    commands: [
      [{ text: "cat", substitutions: [], inner: [] }],
      [{ text: "/", substitutions: [], inner: [] }],
      [{ text: "EOF", substitutions: [], inner: [] }],
    ],
  },
];
