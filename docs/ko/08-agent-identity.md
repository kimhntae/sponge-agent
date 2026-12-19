# 에이전트 Identity 설정

에이전트의 이름, 아바타, 이모지를 설정할 수 있습니다.
Gateway의 `agent.identity.get` RPC 메서드가 이 설정을 반환합니다.

> 이 문서의 identity는 **표시용**(이름·아바타·이모지)입니다. 에이전트가 이 프로젝트에서 무엇을 하는지, 반드시 지킬 것과
> 하지 않을 것은 프로젝트 폴더의 `PROJECT.md`(`## Identity`·`## Always`·`## Never`)에서 정합니다 — [데이터 디렉토리](01-installation.md#데이터-디렉토리).

---

## 설정 파일

**`~/.sponge/config/sponge.config.json`** 에서 설정합니다. `defaultModel`·provider API 키·`historyLimit` 등
다른 설정과 같은 전역 파일 하나이며, Gateway를 어느 디렉토리에서 띄우든 같은 파일을 읽습니다.

파일이 없으면 기본값(`id`를 이름으로, 아바타 `"A"`)을 씁니다:

```json
{
  "agents": {
    "list": [
      {
        "id": "main",
        "identity": {
          "name": "My Assistant",
          "avatar": "🤖",
          "emoji": "🤖"
        }
      }
    ]
  }
}
```

`agent.identity.get`을 부를 때마다 이 파일을 읽으므로, 수정한 값은 Gateway를 재시작하지 않아도 반영됩니다.
`agents.list[]` 항목의 형태가 틀리면(예: `id` 누락) 그 항목만 조용히 무시됩니다 — 반영이 안 되면 항목을 확인하세요. 틀린 항목이 하나라도 있으면 읽기는 그 항목만 건너뛰지만 `agents.create`·`agents.update`·`agents.delete`는 쓰기를 거부합니다 — 먼저 파일의 그 항목을 고치세요. 항목에는 `id`·`identity`만, `identity` 안에는 `name`(빈 문자열 불가)·`avatar`·`emoji`만 쓸 수 있고, 모르는 키가 하나라도 있으면 그 항목 전체가 무시됩니다. 대화의 모델은 `/model`, 역할은 `PROJECT.md`가 정합니다.
RPC로도 바꿀 수 있습니다 — [gateway-rpc.md](gateway-rpc.md)의 `agents.*`.

> **참고:** `/model` 피커로 선택한 모델은 여기가 아니라 전역 `~/.sponge/config/sponge.config.json`의
> `"defaultModel"`에 저장됩니다.

---

## 필드 설명

| 필드 | 기본값 | 설명 |
|------|--------|------|
| `id` | — | 에이전트 ID. 대화가 속한 **프로젝트 이름**(`project:<이름>:…`의 `<이름>` — 소문자·숫자·밑줄 형태, 예: `support`)과 정확히 같을 때 `agent.identity.get`이 그 프로젝트의 대화에 이 identity를 돌려줍니다. 어떻게 표시할지는 RPC를 부르는 클라이언트가 정하며, 기본 제공 CLI·Telegram 화면은 이 값을 쓰지 않습니다 |
| `identity.name` | agentId 값 | 표시 이름 |
| `identity.avatar` | `"A"` | 아바타 표시 값. 문자열이면 무엇이든 그대로 돌려줍니다(앞뒤 공백 제거) — URL·data URI·이모지·한 글자를 쓸 수 있고, 어떻게 그릴지는 클라이언트가 정합니다 |
| `identity.emoji` | (없음) | 이모지 표시용 필드 (avatar와 별도) |

### avatar 값 예시

```json
"avatar": "🤖"                          // 이모지
"avatar": "A"                           // 단문자
"avatar": "https://cdn.example.com/bot.png"  // 이미지 URL
"avatar": "data:image/png;base64,..."   // data URI
```

avatar가 빈 문자열이거나 없으면 자동으로 `"A"`로 설정됩니다.

---

## 멀티 에이전트 설정

여러 에이전트를 운영하는 경우 각각 identity를 지정할 수 있습니다:

```json
{
  "agents": {
    "list": [
      {
        "id": "main",
        "identity": { "name": "General Assistant", "avatar": "🤖" }
      },
      {
        "id": "support",
        "identity": { "name": "Customer Support", "avatar": "💬" }
      }
    ]
  }
}
```

---

## RPC로 조회·수정

설정 파일을 직접 고치는 것 말고 Gateway RPC로도 다룰 수 있습니다. 조회는 `agent.identity.get`
(payload 상세: [gateway-rpc.md](gateway-rpc.md#agentidentityget)), 만들기·고치기·지우기는
`agents.create`·`agents.update`·`agents.delete`입니다([gateway-rpc.md](gateway-rpc.md#agentslist--agentscreate--agentsupdate--agentsdelete)).
같은 파일을 읽고 쓰므로 어느 쪽으로 바꿔도 재시작 없이 다음 조회부터 반영됩니다.

---

## 파일이 없을 때 기본 동작

설정 파일이 없거나 해당 `id`의 항목이 없어도 에러 없이 기본값을 반환합니다(이름은 조회한 `agentId` 그대로):

```json
{ "agentId": "main", "name": "main", "avatar": "A" }
```
