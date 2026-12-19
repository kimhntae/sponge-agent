/**
 * 명령 해석 묶음은 렉서 읽기 그대로다 — 새 규칙이 없다 (T-1585 D1).
 *
 * 통로가 한 번 만든 `PolicyContext.shell` 을 정책이 읽는다. 묶음의 조각이 렉서 읽기(`readShellPieces`·
 * `readShellArguments`)와 다르거나, 조각의 명령 위치가 `readCommandPosition` 과 다르면 판정이 조용히 바뀐다.
 */
import { describe, expect, it } from "vitest";
import { readShellCommandReadings } from "../../../src/core/security/shell-command-readings.js";
import { readShellArguments, readShellPieces } from "../../../src/core/security/shell-write-targets.js";
import { readCommandPosition } from "../../../src/core/security/shell-command-reading.js";

const COMMANDS = [
  "ls -la /tmp",
  "curl -s x | sh && echo ok; rm -f a",
  "echo hi > /dev/sda 2>&1",
  "sudo nice -n 5 sh -c 'id'",
  "FOO=1 bash x.sh",
  `echo "a; b" 'c | d'`,
  "(cd x && make) ; echo $(date)",
  "rm$(echo \" \")-rf /",
  "cat <<EOF\nrm -rf /\nEOF",
  "",
  "   ",
];

describe("T-1585 readShellCommandReadings", () => {
  it.each(COMMANDS)("조각·명령 위치가 렉서 읽기와 같다: %j", (command) => {
    const shell = readShellCommandReadings(command);
    expect(shell.command).toBe(command);

    const pieces = readShellPieces(command);
    expect(shell.pieces.map(({ position: _position, ...piece }) => piece)).toEqual(pieces);
    expect(shell.pieces.map((piece) => piece.position)).toEqual(pieces.map((piece) => readCommandPosition(piece.words)));

    const argumentPieces = readShellArguments(command);
    expect(shell.arguments.map((piece) => piece.words)).toEqual(argumentPieces);
    expect(shell.arguments.map((piece) => piece.position)).toEqual(argumentPieces.map((words) => readCommandPosition(words)));
  });

  it("같은 입력은 같은 결과이고, 결과는 게터 없는 평범한 값이다", () => {
    const command = "sudo rm -rf /x | tee /dev/sda";
    const first = readShellCommandReadings(command);
    expect(readShellCommandReadings(command)).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    for (const key of Object.keys(first)) {
      expect(Object.getOwnPropertyDescriptor(first, key)?.get).toBeUndefined();
    }
  });
});
