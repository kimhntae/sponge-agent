/**
 * T-2395 — `sponge chat` 창이 읽은 사진 파일이 실제 `WsReplClient` 와 Gateway 조립을 지나 모델 요청까지 간다. 모델 응답만 대역이다.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDroppedPictureReader } from "../../src/adapters/channels/cli/input/dropped-pictures.js";
import type { Outgoing } from "../../src/adapters/channels/cli/outgoing.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../src/adapters/channels/cli/ws-repl-client.js";
import { createWindowKey } from "../../src/entrypoints/cli/repl-assembly.js";
import { isRecord } from "../../src/contracts/parse.js";
import { jpeg, png } from "../helpers/photo-bytes.js";
import { useScriptedGateway } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();

async function openWindow() {
  const { app } = await scripted.launch();
  const client = new WsReplClient({ locale: "ko", windowKey: createWindowKey() });
  const notices: string[] = [];
  const onRunEnd = vi.fn();
  const callbacks = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === "onNotice") return (kind: string) => notices.push(kind);
      if (prop === "onRunEnd") return onRunEnd;
      return typeof prop === "string" && prop !== "then" ? () => undefined : undefined;
    },
  }) as WsReplClientCallbacks;
  await client.connect({ url: `ws://127.0.0.1:${String(app.port)}`, callbacks });
  scripted.cleanups.push(() => client.close());
  await client.sessionInit("/tmp", undefined);
  /** Sends and waits for the run to end. */
  const send = async (message: Outgoing) => {
    const ended = onRunEnd.mock.calls.length;
    client.sendMessage(message, client.currentSessionKey()!);
    await vi.waitFor(() => expect(onRunEnd.mock.calls.length).toBe(ended + 1), { timeout: 60_000 });
  };
  return { app, notices, send };
}

/** A message as the input box composes it from dropped files. */
function compose(text: string, files: readonly Buffer[]): Outgoing {
  const dir = mkdtempSync(join(tmpdir(), "sponge-e2e-drop-"));
  scripted.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = files.map((bytes, i) => {
    const path = join(dir, `${String(i)}.png`);
    writeFileSync(path, bytes);
    return path;
  });
  const dropped = createDroppedPictureReader({ homeDir: dir })(paths.join("\n"), 0)!;
  return { text, pictures: dropped.attached.map((a) => a.picture), shown: text };
}

/** The pictures and words of the last user message the model got. */
function lastTurn(): { data: unknown[]; text: string } {
  const message = scripted.requests().at(-1)!.messages.at(-1);
  const content = isRecord(message) ? message["content"] : undefined;
  const blocks = (Array.isArray(content) ? content : [{ type: "text", text: content }]).filter(isRecord);
  return {
    data: blocks.flatMap((b) => (b["type"] === "image" && isRecord(b["source"]) ? [b["source"]["data"]] : [])),
    text: blocks.map((b) => (typeof b["text"] === "string" ? b["text"] : "")).join(""),
  };
}

describe("sponge chat 의 사진 (T-2395)", () => {
  it("E2E1·E2E2 파일의 바이트가 모델에 가고 표시는 한 번, 사진만으로도 run 이 돈다", async () => {
    const { app, notices, send } = await openWindow();
    const bytes = png("e2e-cli-사진-바이트-".repeat(8));
    await send(compose("이거 뭐야", [bytes]));
    expect(lastTurn().data).toEqual([bytes.toString("base64")]);
    expect(lastTurn().text).toContain("[사진 1장] 이거 뭐야");
    expect(lastTurn().text.split("[사진").length).toBe(2);

    await send(compose("", [bytes]));
    expect(lastTurn().data).toHaveLength(1);
    expect(lastTurn().text).toContain("[사진 1장]");
    expect(notices).toEqual([]);
    const logs = JSON.stringify(app.logs());
    expect(logs).not.toContain(bytes.toString("base64").slice(0, 60));
  });

  it("E2E3 5MB 10장도 끊기지 않고 다 간다", async () => {
    const { notices, send } = await openWindow();
    await send(compose("많다", Array.from({ length: 10 }, () => jpeg("big", 5 * 1024 * 1024))));
    expect(lastTurn().data).toHaveLength(10);
    expect(notices).toEqual([]);
  });
});
