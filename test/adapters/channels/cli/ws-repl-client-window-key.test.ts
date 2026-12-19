/**
 * T-422 — CLI 창은 자기 창 키를 `session.init` 과 `project.*` 요청에만 싣는다. 다른 요청과 키를 주입받지 않은
 * 클라이언트는 지금 모양 그대로다.
 */
import { describe, expect, it } from "vitest";
import { WsReplClient } from "../../../../src/adapters/channels/cli/ws-repl-client.js";

function capture(client: WsReplClient): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  (client as unknown as { sendFrame: (f: unknown) => void }).sendFrame = (f) => frames.push(f as Record<string, unknown>);
  return frames;
}

const paramsOf = (frames: Array<Record<string, unknown>>, method: string) =>
  frames.filter((frame) => frame["method"] === method).map((frame) => frame["params"] as Record<string, unknown>);

describe("WsReplClient 창 키 (T-422)", () => {
  it("C22 session.init 에 창 키가 실린다", () => {
    const client = new WsReplClient({ locale: "ko", windowKey: "cli:w-t" });
    const frames = capture(client);
    void client.sessionInit("/p").catch(() => undefined);
    void client.sessionInit("/p", "project:a:cli:main").catch(() => undefined);
    expect(paramsOf(frames, "session.init")).toEqual([
      { cwd: "/p", wantsMissed: true, channelKey: "cli:w-t" },
      { sessionKey: "project:a:cli:main", cwd: "/p", wantsMissed: true, channelKey: "cli:w-t" },
    ]);
    client.close();
  });

  it("C23 project.* 요청마다 창 키가 실린다", () => {
    const client = new WsReplClient({ locale: "ko", windowKey: "cli:w-t" });
    const frames = capture(client);
    for (const method of ["project.list", "project.use", "project.new", "project.delete"] as const) {
      void client.projectRequest(method, method === "project.list" ? {} : { name: "a" }).catch(() => undefined);
    }
    expect(frames.map((frame) => frame["params"])).toEqual([
      { channelKey: "cli:w-t" },
      { name: "a", channelKey: "cli:w-t" },
      { name: "a", channelKey: "cli:w-t" },
      { name: "a", channelKey: "cli:w-t" },
    ]);
    client.close();
  });

  it("C24 다른 요청과 창 키 없는 클라이언트에는 channelKey 가 없다", () => {
    const withKey = new WsReplClient({ locale: "ko", windowKey: "cli:w-t" });
    const keyed = capture(withKey);
    void withKey.projectRequest("skill.list", { sessionKey: "project:a:cli:main" }).catch(() => undefined);
    void withKey.projectRequest("bypass.get", { sessionKey: "project:a:cli:main" }).catch(() => undefined);
    withKey.fetchModels(false);
    for (const frame of keyed) expect(frame["params"] ?? {}).not.toHaveProperty("channelKey");
    expect(keyed.length).toBeGreaterThanOrEqual(3);
    withKey.close();

    const plain = new WsReplClient({ locale: "ko" });
    const unkeyed = capture(plain);
    void plain.sessionInit("/p").catch(() => undefined);
    void plain.projectRequest("project.list", {}).catch(() => undefined);
    for (const frame of unkeyed) expect(frame["params"] ?? {}).not.toHaveProperty("channelKey");
    expect(unkeyed).toHaveLength(2);
    plain.close();
  });
});
