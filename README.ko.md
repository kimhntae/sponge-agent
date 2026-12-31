[English](README.md) · 한국어

<p align="center">
  <img src="docs/assets/logo.svg" alt="sponge" width="318">
</p>

<p align="center"><b>내 컴퓨터에서 일하는 개인 AI 에이전트.</b><br>Telegram 에서도 터미널에서도 같은 대화를 이어 갑니다.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sponge-agent"><img src="https://img.shields.io/npm/v/sponge-agent" alt="npm"></a>
  <a href="https://github.com/kimhntae/sponge-agent/actions/workflows/ci.yml"><img src="https://github.com/kimhntae/sponge-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/kimhntae/sponge-agent/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
</p>

<p align="center"><img src="docs/assets/demo.svg" alt="터미널의 sponge chat: meeting-notes.md 를 읽어 달라고 하자 에이전트가 할 일·담당자·날짜를 표로 답하고, 이어서 부탁하자 todo.md 에 적는다" width="780"></p>

## 🚀 빠른 시작

**macOS 용입니다**(15.2 이상 — 그보다 낮으면 파일 도구가 동작하지 않습니다. Linux·Windows → [상태](#-상태)). Node 22.12 이상과, 모델을 쓸 방법 하나가 필요합니다 — API 키, 로그인된 Claude Code CLI, 로컬 모델 서버 중 하나면 됩니다.

```bash
npm i -g sponge-agent
sponge setup
sponge chat
```

`sponge setup` 은 언어 · 공급자 · 모델 · 웹 검색 · Telegram · Gateway 실행 방식(세션 모드·상시 모드) · 키 보관 자리(macOS 는 키체인이 기본)를 차례로 묻습니다 — 고른 것에 해당하는 질문만 나옵니다. `sponge chat` 을 처음 열면 첫 프로젝트를 고릅니다 — Enter 만 치면 일상용 `daily` 가 생기고, `2` 를 고르면 이름을 직접 짓습니다.

**다른 일이 생기면 프로젝트를 하나 더 만듭니다.** `blog` 로 시작했다면, 대화창에서 이렇게 오갑니다.

```text
❯ /project new trip 여행 일정과 예산
'trip' 프로젝트를 만들었어요. 이제 이 대화는 trip에서 이어져요. 대화 기록과 파일은 blog 프로젝트와 따로 쌓여요. …

❯ /project use blog
'blog' 프로젝트로 옮겼어요. 이 대화는 blog에서 하던 대화에 이어져요. trip 대화는 그대로 남아 있어요.

❯ /project list
  이름 설명             마지막 대화 예약
● blog 블로그 글감 정리 방금           0
  trip 여행 일정과 예산 1분 전         0
```

만든 프로젝트의 설정 초안은 에이전트가 씁니다. `/project` 만 치면 목록에서 골라 옮기고, Telegram 에서도 같은 명령을 씁니다.
컴퓨터를 켜 둔 동안 늘 돌리려면 `sponge gateway install` 로 서비스로 등록합니다.

## 🏠 프로젝트 = 일 하나의 집

하는 일마다 프로젝트를 하나 만듭니다. 그 일의 폴더·기억·할 일·대화 기록·예약·스킬·브라우저 로그인이 집 안에 따로 쌓이고, 모두 내 컴퓨터의 `~/.sponge` 에 남습니다. 자세히 → [프로젝트](docs/ko/12-projects.md)

```text
~/.sponge/
├── projects/
│   ├── blog/               ← 집 — 에이전트가 묻지 않고 읽고 쓰는 곳
│   │   ├── PROJECT.md      하는 일 · 반드시 할 것 · 하지 않을 것
│   │   ├── memory.md       기억
│   │   ├── todo.md         할 일
│   │   ├── memory/         일일 로그와 요약
│   │   └── skills/         이 프로젝트의 스킬
│   └── trip/               ← 다른 집 — blog 에서는 보이지 않는다
├── state/projects/<이름>/  ← 대화 기록 · 예약 · 브라우저 로그인 (봉인 구역)
└── shared/                 ← 공용 구역 — 프로젝트끼리 주고받는 곳
```

- **어디서 켜든 집이 기준입니다.** 어느 폴더에서 `sponge chat` 을 열어도 에이전트의 집은 프로젝트 폴더이고, 그 밖은 먼저 물어봅니다.
- **프로젝트끼리는 서로 보지 못합니다.** 주고받을 자료는 공용 구역에만 둡니다.
- **Telegram 에서는 토픽 하나를 프로젝트 하나로 쓸 수 있습니다.** 봇의 토픽 모드를 켜면 프로젝트마다 창이 나뉘고, 예약 결과도 그 토픽으로 옵니다.

## ✨ 무엇이 다른가

| &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; | 무엇이 좋은가 | 가이드 |
|:---|:---|:---|
| **🧠 기억** | 어제 대화를 요약해 오늘로 잇고, 낡은 기억은 매주 걷어냅니다. | [기억](docs/ko/12-projects.md#기억이-스스로-정리되는-흐름) |
| **⏰ 예약** | 잠자기로 늦은 예약은 깨어나서 돌리고, 꺼져 있어 놓친 반복 예약은 알려 줍니다. | [예약](docs/ko/11-cron.md) |
| **📱 대화** | Telegram 에서 하던 대화를 터미널에서 잇고, 밖에서도 승인하고 파일을 받습니다. | [Telegram](docs/ko/05-telegram.md) |
| **🌐 웹** | 프로젝트마다 따로 쓰는 Chrome 으로 사이트를 읽고 누르며, 처음 여는 곳은 먼저 묻습니다. | [브라우저](docs/ko/07-mcp-bash.md#브라우저-도구-browser_open-외-7개) |
| **🧩 스킬** | 방금 한 일을 스킬 초안으로 만들어 두고, 내가 승인하면 켜집니다. | [스킬](docs/ko/06-skills.md) |
| **🔀 모델** | 클라우드든 로컬이든 골라 쓰고, 실패하면 다음 모델로 넘어가며, 쓴 토큰이 보입니다. | [모델](docs/ko/01-installation.md#모델-고르기)·[토큰](docs/ko/02-cli-repl.md#토큰-사용량과-컨텍스트-구성-보기-usage) |
| **↩️ 정리** | 폴더 정리는 제안만 하고, 승인해도 지우지 않고 보관해 되돌릴 수 있습니다. | [정리](docs/ko/10-folder-access.md#구조-정리-제안-structure) |

## 🔒 안심하고 맡기는 에이전트

**🏠 일은 프로젝트 폴더 안에서**<br>
프로젝트마다 자기 폴더에서 일하고, 내 다른 폴더가 필요하면 먼저 물어봅니다.

**🙋 허락은 내가 고른 만큼만**<br>
한 번, 이 세션, 영구 중에 고르고, 언제든 한눈에 보고 거둘 수 있습니다.

**🔑 로그인은 내가 직접**<br>
비밀번호는 내가 브라우저 창에 입력하고, 에이전트에게는 넘기지 않습니다.

**💳 중요한 행동은 확인받고**<br>
로그인한 사이트에서 결제하거나 글을 올리는 일은 내 승인을 거칩니다.

**🗄️ 민감한 정보는 따로 보호**<br>
SSH 키와 AWS 자격증명, 대화 기록은 에이전트가 닿지 않는 곳에 둡니다.

**⏰ 혼자 돌 때는 더 조심스럽게**<br>
예약 작업은 개인 기억과 로그인 정보 없이, 더 좁은 권한으로 돕니다.

자세한 규칙과 한계 → [폴더 접근](docs/ko/10-folder-access.md) · 취약점 신고 → [SECURITY.md](SECURITY.md)

## ⚙️ 어떻게 도나

```text
 Telegram ─┐
           ├─▶  Gateway (내 컴퓨터)  ─▶  에이전트  ─┬─▶  모델
 터미널   ─┘                                        └─▶  도구
                                                         파일 · 셸 · 웹 · 브라우저 · 스킬 · 예약
```

## 📚 문서

가이드는 영어와 한국어로 제공됩니다. 한국어 가이드가 정본이며, 명령과 코드 블록은 어느 언어에서나 같습니다.
전체 목차 → [docs/ko/README.md](docs/ko/README.md)

| 보려는 것 | 문서 |
|---|---|
| 설치 · API 키 · 모델 고르기 | [docs/ko/01-installation.md](docs/ko/01-installation.md) |
| CLI 대화형 REPL · 슬래시 커맨드 | [docs/ko/02-cli-repl.md](docs/ko/02-cli-repl.md) |
| Gateway 실행·종료 · 외부 노출 시 보안 | [docs/ko/03-gateway.md](docs/ko/03-gateway.md) |
| Telegram 봇 연동 | [docs/ko/05-telegram.md](docs/ko/05-telegram.md) |
| 스킬 작성 | [docs/ko/06-skills.md](docs/ko/06-skills.md) |
| 문제가 생겼을 때 | [docs/ko/09-troubleshooting.md](docs/ko/09-troubleshooting.md) |
| 커스텀 클라이언트용 Gateway RPC 프로토콜 | [docs/ko/gateway-rpc.md](docs/ko/gateway-rpc.md) |

## 🚧 상태

0.x 초기 버전입니다 — 버전이 오를 때 동작이 바뀔 수 있고, 바뀐 것은 [CHANGELOG.md](CHANGELOG.md) 에 적습니다.
macOS 용이고, macOS 에서 검증했습니다. Linux 는 이번 버전의 검증 범위 밖입니다 — 셸 격리(bubblewrap)는 실제 Linux 에서 확인했지만 서비스 등록(systemd)은 확인하지 못했습니다. Windows 는 아직 테스트하지 않았고, 셸 도구와 상시 모드(서비스 등록)를 쓸 수 없습니다.
기여 → [CONTRIBUTING.md](CONTRIBUTING.md)

## 📄 라이선스

MIT. 제3자 고지 → [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
