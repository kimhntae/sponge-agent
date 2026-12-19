/**
 * 예약 세션의 개인층 bash 거부 이유 (T-199, design §5 케이스 B·C).
 * 막는 범위는 그대로이고 어느 정책이 막느냐(읽기/쓰기 이유)만 달라진다.
 */
import { describe, expect, it } from "vitest";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../../src/app/security/policies/personal-layer-policies.js";
import {
  touchesPrivateFile,
} from "../../../../src/core/security/project-path-command.js";
import { privateFileLooksWritten, touchesPrivateFileMutation } from "../../../../src/core/security/private-file-write.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

const P = "/home/u/.sponge/projects/acme";
const M = `${P}/memory.md`;
const T = `${P}/todo.md`;
const D = `${P}/memory/2026-10-17.md`;

const read = new PersonalReadPolicy();
const write = new PersonalWritePolicy();

function bash(sessionTrust: SessionTrust, command: string): PolicyContext {
  return { toolName: "bash", command, channelId: "project:acme:cron:job", channelType: "cli", isOwner: true, sessionTrust };
}

/** Which personal-layer policy refuses first, in engine order (read, then write). */
function layerOf(sessionTrust: SessionTrust, command: string): "personal-read" | "personal-write" | "none" {
  const context = bash(sessionTrust, command);
  if (read.check(context) === "deny") return "personal-read";
  if (write.check(context) === "deny") return "personal-write";
  return "none";
}

describe("T-199 예약 세션의 개인층 bash — 거부 이유", () => {
  it.each([
    ["B1", `cat ${M} > /tmp/x`],
    ["B2", `grep x ${M} > out.txt`],
    ["B3", `cat ${M} | tee /tmp/x`],
    ["B8", `cat ${M}`],
  ])("PM-25 %s 읽기는 쓰기가 섞여 있어도 읽기 이유로 거부된다: %s", (_id, command) => {
    expect(layerOf(CRON, command)).toBe("personal-read");
  });

  it.each([
    ["B4", `echo x >> ${M}`],
    ["B5", `echo x | tee -a ${M}`],
    ["B6", `f=${M}; echo x > $f`],
    ["B7a", `sed -i s/a/b/ ${T}`],
    ["B7b", `rm ${T}`],
    ["B7c", `echo x >> ${D}`],
  ])("PM-15 %s 쓰기는 지금처럼 쓰기 이유로 거부된다: %s", (_id, command) => {
    expect(layerOf(CRON, command)).toBe("personal-write");
  });

  it("B9 개인층이 아닌 파일은 개인층 정책이 막지 않는다", () => {
    expect(layerOf(CRON, `cat ${P}/notes/a.md > /tmp/x`)).toBe("none");
  });

  it("B10 소유자 대화는 둘 다 막히지 않는다", () => {
    for (const command of [`cat ${M} > /tmp/x`, `echo x >> ${M}`]) expect(layerOf(OWNER, command)).toBe("none");
  });

  it("B11 제3자는 변경 전과 같이 읽기 정책에서 거부된다", () => {
    for (const command of [`cat ${M} > /tmp/x`, `echo x >> ${M}`]) expect(layerOf(THIRD, command)).toBe("personal-read");
  });
});

describe("PM-25 T-199 거부 집합 불변 (케이스 C)", () => {
  const CORPUS = [
    `cat ${M}`, `cat ${M} > /tmp/x`, `grep x ${M} > out.txt`, `cat ${M} | tee /tmp/x`,
    `sed s/a/b/ ${M} > /tmp/x`, `cat ${M}; echo x > /tmp/y`, `cat ${M} && cp a.txt b.txt`,
    `echo x >> ${M}`, `echo x > ${T}`, `echo x | tee -a ${M}`, `cat /tmp/x > ${M}`,
    `mv ${M} ${P}/old.md`, `cp ${M} /tmp/x`, `rm ${T}`, `sed -i s/a/b/ ${M}`, `sed -i.bak s/a/b/ ${M}`,
    `truncate -s0 ${M}`, `dd if=/dev/null of=${M}`, `install ${M} /tmp/x`, `f=${M}; echo x > $f`,
    `cat ${M} > "$OUT"`, `cat ${M} > $(echo /tmp/x)`, `echo $(cat ${M}) > /tmp/x`, `echo \`cat ${M}\` > /tmp/x`,
    `(cat ${M}) > /tmp/x`, `echo x >> ${D}`, `cat ${D} > /tmp/x`, `/bin/rm ${M}`, `command rm ${M}`,
    `echo ${M} | xargs rm`, `xargs rm < ${M}`, `tail -n 5 ${T}`, `head ${D}`, `wc -l ${M} >> /tmp/count`,
    `cat ${M} 2>&1 > /dev/null`, `tee ${M} < /tmp/x`, `echo x &> ${M}`, `cat ${M} >| /tmp/x`,
    `cat ${P}/notes/a.md > /tmp/x`, `ls -la`, `echo hello > /tmp/y`, `cat /tmp/x`, `rm /tmp/x`,
    `cp a.txt b.txt`, `sed -i s/a/b/ ${P}/notes/a.md`, `git status`, `cat ${P}/PROJECT.md > /tmp/x`,
    `echo done >> ${P}/notes/log.md`, `tee ${P}/notes/a.md < /tmp/x`,
    // T-293 — 이어 붙인 읽기 명령(게이트가 읽기로 보게 된 모양)도 개인층 거부는 그대로
    `cat ${M} | head`, `tail -n 5 ${T}; wc -l ${T}`, `ls ${P} && cat ${D}`,
  ];

  it.each(CORPUS)("예약 세션: 개인층이 든 명령은 거부되고 이유 층은 규칙대로다 — %s", (command) => {
    const layer = layerOf(CRON, command);
    if (!touchesPrivateFile(command)) {
      expect(layer).toBe("none");
      return;
    }
    expect(layer === "personal-read" || layer === "personal-write").toBe(true);
    const handedOver = touchesPrivateFileMutation(command) && privateFileLooksWritten(command);
    expect(layer).toBe(handedOver ? "personal-write" : "personal-read");
  });

  it.each(CORPUS)("읽기 정책이 쓰기 정책에 넘기는 명령은 옛 넘김 조건도 만족한다 — %s", (command) => {
    if (read.check(bash(CRON, command)) === "allow" && touchesPrivateFile(command)) {
      expect(touchesPrivateFileMutation(command)).toBe(true);
      expect(write.check(bash(CRON, command))).toBe("deny");
    }
  });
});
