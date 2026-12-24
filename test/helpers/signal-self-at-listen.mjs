/**
 * Gateway 진입점 자식에 `--import` 로 얹는 사전 로드 — 자기 포트(`PORT`)를 여는 순간에 자기에게 신호를 보낸다(T-2206).
 * 밖에서 포트를 두드려 때를 맞추면 부하에 따라 맞기도 빗나가기도 해서, 시각이 아니라 listen 에 묶는다.
 *
 * - `SELF_SIGNAL_AT=before`: 신호를 보내고 원래 `listen` 은 부르지 않는다. 조립이 끝날 수 없어 언제나 "조립 중"이고,
 *   신호를 삼키면 프로세스가 끝나지 않아 시험의 대기 상한에 걸린다.
 * - `SELF_SIGNAL_AT=after`: 포트를 열고, `listening` 의 첫 리스너로 신호를 보낸다.
 *
 * 신호를 실제로 보냈다는 표시를 `SELF_SIGNAL_MARK` 파일에 남긴다 — 클라이언트가 없는 Gateway 는 첫 접속 한도 뒤에도 0 으로 끝난다.
 */
import fs from "node:fs";
import net from "node:net";

const { PORT, SELF_SIGNAL_AT, SELF_SIGNAL_NAME, SELF_SIGNAL_MARK } = process.env;
const originalListen = net.Server.prototype.listen;

function signalSelf() {
  fs.writeFileSync(SELF_SIGNAL_MARK, SELF_SIGNAL_NAME);
  process.kill(process.pid, SELF_SIGNAL_NAME);
}

net.Server.prototype.listen = function listen(...args) {
  const port = typeof args[0] === "object" && args[0] !== null ? args[0].port : args[0];
  // 조립은 다른 포트(MCP 서버·브라우저)도 연다 — 그것은 그대로 둔다.
  if (String(port) !== PORT) return originalListen.apply(this, args);
  if (SELF_SIGNAL_AT === "before") {
    setInterval(() => {}, 1_000);
    signalSelf();
    return this;
  }
  this.prependOnceListener("listening", signalSelf);
  return originalListen.apply(this, args);
};
