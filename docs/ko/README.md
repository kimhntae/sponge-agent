# Sponge 운영 가이드

Sponge는 내 컴퓨터에서 일하는 개인 AI 에이전트입니다. Telegram 에서도 터미널에서도 같은 대화를 이어 갑니다.

---

## Contents

| 문서 | 내용 |
|------|------|
| [01-installation.md](01-installation.md) | 설치, 빌드, 환경 변수 |
| [02-cli-repl.md](02-cli-repl.md) | CLI 대화형 REPL — 슬래시 커맨드, 스킬 |
| [03-gateway.md](03-gateway.md) | WebSocket Gateway — 실행·종료, 외부 노출 시 보안(인증 토큰) |
| [04-sessions.md](04-sessions.md) | 세션·트랜스크립트 — sessionKey, 저장 구조, 초기화 |
| [05-telegram.md](05-telegram.md) | Telegram 봇 연동 |
| [06-skills.md](06-skills.md) | Skills 시스템 — SKILL.md 작성, 활성화 조건, 커맨드 dispatch |
| [07-mcp-bash.md](07-mcp-bash.md) | 도구 — Bash · 파일 · 웹 · 브라우저 · 스킬 · 도구 정책(`tool-policy.yaml`) |
| [08-agent-identity.md](08-agent-identity.md) | 에이전트 Identity 설정 — sponge.config.json |
| [09-troubleshooting.md](09-troubleshooting.md) | 트러블슈팅 |
| [10-folder-access.md](10-folder-access.md) | 프로젝트 폴더와 외부 폴더 접근 — 승인 창·`/grants`·봉인 구역 |
| [11-cron.md](11-cron.md) | 예약 실행(cron) — 대화로 만들기·고치기, 스케줄 종류, 사전 점검, 결과가 오는 곳, `cron` 설정 키 |
| [12-projects.md](12-projects.md) | 프로젝트 — 일 하나의 집: 집 안의 구성, 만들기·전환·삭제, Telegram 토픽, 스스로 정리되는 기억, 구조 점검, 공용 구역 |
| [gateway-rpc.md](gateway-rpc.md) | 부록: Gateway RPC 프로토콜 — 커스텀 클라이언트를 만들 때 (핸드셰이크·메서드별 payload·에러 코드) |

---

## 빠른 시작

```bash
# 1. 꾸러미 설치 (sponge 명령이 함께 깔립니다)
npm i -g sponge-agent

# 2. 실행 (위자드가 API 키 설정을 안내합니다)
sponge chat
```

> 저장소를 받아 직접 돌리는 길(개발용)은 [01-installation.md](01-installation.md) 를 보세요.
> `sponge chat` 한 번으로 설정 확인 → Gateway 자동 시작 → CLI 연결까지 처리합니다.
> 처음 실행 시 쓸 수 있는 공급자 환경변수(API 키 등)가 없고 설정도 끝나지 않았으면(`sponge secret` 으로 보관한 공급자 키가 있으면 끝난 것으로 봅니다) 설치 위자드가 자동으로 뜹니다.
> 저장소를 받아 돌릴 때의 프로덕션 실행은 `pnpm build` 후 `node dist/entrypoints/gateway/index.js` / `node dist/entrypoints/cli/index.js` 사용.

처음이라면 → [01-installation.md](01-installation.md)부터 시작하세요.
