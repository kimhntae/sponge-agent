/**
 * T-2415 J — 원본을 못 받는 업체의 모델에 가는 안내대로 부르면 그 PDF 가 실제로 열린다. 세션 조립·라우터·보관소·도구가 진짜이고
 * 업체 호출만 대역이다. 도구 이름과 id 는 안내의 글에서 뽑는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderRouter } from "../../../src/adapters/providers/router.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { unseenPdfNote } from "../../../src/core/sessions/turn-input.js";
import { receivedFileId } from "../../../src/platform/received-files/received-file-id.js";
import { FileReceivedFileStore } from "../../../src/platform/received-files/received-file-store.js";
import { makeAssembledSession, OWNER } from "../../helpers/assembled-session.js";
import { pagedSample } from "../../helpers/pdf-sample.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-received-notice-"));
});
afterEach(() => cleanupDir(tmp));

/** PDF 를 보낸 턴을 PDF 를 받지 않는 업체로 돌린다 — 모델이 받은 턴과, 안내대로 부른 도구의 답(안내에 없으면 `undefined`). */
async function sendPdf(trust: SessionTrust) {
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(home, ".sponge/projects/main/work"), { recursive: true });
  const store = new FileReceivedFileStore({ layout: dataLayout(path.join(home, ".sponge")) });
  const bytes = pagedSample(2);
  const id = receivedFileId(await store.save(normalizeStoreSessionKey("project:main:cli"), { name: "a.pdf", bytes }));
  const session = makeAssembledSession(home, {
    received: {
      receivedFiles: store,
      conversationRecords: async () => ({ entries: [{ role: "user", runId: "run-1", text: "[파일 1개]", files: [{ id }] }], complete: true }),
    },
  });
  const unseen = vi.fn();
  let turn = "";
  let opened: string | undefined;
  try {
    await session.withAttempt(
      { provider: "openai", pdf: { data: Buffer.from(bytes).toString("base64"), size: bytes.length }, pdfFileId: id, onPdfUnseen: unseen },
      async (attempt) => {
        const executor = vi.fn(async (input: typeof attempt) => {
          turn = input.turn;
          const [, name, fileId] = /call (\S+) with id ([^.\s]+)\./.exec(turn) ?? [];
          if (name !== undefined) opened = (await session.callIn(input, name, { id: fileId })).text;
          return { assistantText: "답" };
        });
        await new ProviderRouter([{ provider: "openai", executor }]).execute(attempt);
        return turn;
      },
      trust,
    );
  } finally {
    await session.shellManager.disposeAll();
  }
  return { turn, opened, unseen: unseen.mock.calls };
}

it("J1 소유자의 대화에서는 안내에 적힌 도구와 id 로 그 PDF 의 쪽이 열린다", async () => {
  const t = await sendPdf(OWNER);
  expect(t.unseen).toEqual([["left-to-tool"]]);
  expect(t.opened).toContain("[PDF document, 2 pages in all");
});

it("J2 소유자가 직접 입력하지 않는 세션에는 없는 도구를 말하지 않는다", async () => {
  const t = await sendPdf({ reach: "owner-only", trust: "deferred-owner" });
  expect(t.turn.endsWith(unseenPdfNote("model-takes-none"))).toBe(true);
  expect(t.opened).toBeUndefined();
  expect(t.unseen).toEqual([["model-takes-none"]]);
});
