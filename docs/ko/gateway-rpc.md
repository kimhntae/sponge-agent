# Gateway RPC 프로토콜 레퍼런스

WebSocket Gateway의 전체 wire-format과 RPC 메서드 payload 스펙. 커스텀 클라이언트를 만들거나
Gateway를 다른 서비스에 임베딩할 때 참조한다.

> `sponge chat`만 쓴다면 이 문서는 읽지 않아도 됩니다 — CLI가 이미 이 프로토콜로 연결합니다.
> Gateway 실행·종료·보안 설정은 [03-gateway.md](03-gateway.md)를 보세요.

> ⚠️ loopback(127.0.0.1)에서 연결한 클라이언트는 인증 없이 이 문서의 모든 메서드를 호출할 수 있습니다.
> 원격(non-loopback) 연결은 서버에 설정한 토큰(`gateway.authToken`)과 같은 값을 `connect`의 `authToken`으로 보내야 인증되고,
> 인증되지 않으면 `system.ping` 외 모든 메서드가 거부됩니다 — [03-gateway.md](03-gateway.md)의 보안 섹션.
> 인증되지 않은 연결도 `connect` 는 성공하지만, 서버가 보내는 이벤트(`agent`·`cronResult`·`securityAlert` 등)는 받지 못합니다.

---

## 연결 핸드셰이크

클라이언트가 WS 연결을 열면 서버가 먼저 `connect.challenge` 이벤트를 보냅니다:

```json
{ "type": "event", "event": "connect.challenge", "payload": { "nonce": "...", "ts": 1711234567890 } }
```

클라이언트는 `connect` 메서드로 응답합니다:

```json
{
  "type": "req",
  "id": "req-0",
  "method": "connect",
  "params": {
    "minProtocol": 47,
    "maxProtocol": 47,
    "client": { "id": "my-client", "version": "1.0", "platform": "node", "mode": "bot" },
    "authToken": "<원격 연결일 때만>"
  }
}
```

서버의 프로토콜 번호가 `minProtocol`~`maxProtocol` 안에 들어야 연결됩니다 — 밖이면 연결을 닫습니다. 예시의 번호는 이 문서를 쓴 시점의 서버 번호이니, 서버가 돌려주는 `expectedProtocol`([아래](#자주-보는-에러-프레임))에 맞춰 범위를 정하세요.

번호는 **깨는 변경**(필드 삭제·뜻 변경·필수 필드 추가)에만 오릅니다. 선택 필드는 번호를 올리지 않고 더해지므로, 클라이언트는 모르는 필드를 무시하고, 이전 릴리스의 Gateway 에는 나중에 더해진 선택 필드가 없을 수 있다고 보세요. 서버가 어느 빌드인지는 번호가 아니라 빌드 식별(`hello-ok` 의 `server.version`, [`status`](#status) 의 `build`)이 말합니다 — 같은 빌드인지 비교하는 데만 쓰는 불투명한 문자열입니다.

`client`의 네 필드(`id`·`version`·`platform`·`mode`)는 모두 문자열이며 필수입니다. `authToken`은 선택이고, 문자열이어야 합니다.

`client.mode`는 클라이언트 종류 표시입니다. 상태만 묻고 끊는 단발 연결(`sponge gateway status` 등)은 `"mode": "probe"`로 연결하세요 — probe 연결이 끊겨도 Gateway는 "연결이 모두 끊김" 판정을 하지 않아, 조회 때문에 Gateway가 꺼지지 않습니다.

성공 시 서버가 `hello-ok` 페이로드를 응답합니다:

```json
{
  "type": "res", "id": "req-0", "ok": true,
  "payload": {
    "type": "hello-ok",
    "protocol": 47,
    "server": { "version": "0.1.0+3f2a9c1d8e7b", "connId": "conn-abc123" },
    "features": {
      "methods": [
        "connect", "system.ping",
        "agent", "agent.wait", "agent.abort",
        "chat.send", "session.init", "sessions.list",
        "project.list", "config.get", "health", "status"
      ]
    }
  }
}
```

`features.methods`는 위에 **일부만 보인 예시**입니다. 서버에 등록된 메서드가 모두 담기고 맨 앞은 항상 `connect`입니다.
목록은 구성에 따라 다릅니다 — 세션 저장소·프로젝트 저장소·설정 파일 같은 구성이 없는 Gateway에서는 거기에 딸린
메서드(`sessions.get` 을 뺀 `sessions.*`·`project.*`·`config.*` 등)가 목록에서도 빠지고, 그 메서드를 부르면 `unknown method`로 답합니다.
`hello-ok`는 이벤트 목록을 알리지 않습니다 — 서버가 보내는 이벤트(`agent`·`cronResult`·`securityAlert`·`cronActivity`·`systemJobActivity`·`sessionSwitched`·`permissionSettled` 등)는 각 메서드 절에 있습니다. 모르는 이벤트는 무시하세요.
`cronResult`(예약 결과)와 `securityAlert`(보안 경고)의 `payload`는 둘 다 `{ sessionKey, text }`입니다 — `sessionKey`는 그 알림이 속한 세션, `text`는 보여 줄 본문입니다.

핸드셰이크 이후 모든 요청/응답은 아래 형식을 따릅니다:

**요청 (req)**
```json
{ "type": "req", "id": "<고유 ID>", "method": "<메서드명>", "params": { ... } }
```

**응답 (res)**
```json
{ "type": "res", "id": "<요청 ID>", "ok": true, "payload": { ... } }
{ "type": "res", "id": "<요청 ID>", "ok": false, "error": { "code": "...", "message": "..." } }
```

**연결이 닫히는 경우.** 아래는 서버가 WebSocket 을 닫는 경우입니다. "서버 응답"이 있는 경우는 그 오류 응답을 먼저 보낸 뒤 닫습니다.

| 상황 | 서버 응답 | 닫는 코드 · 사유 |
|------|-----------|------------------|
| 허용되지 않은 브라우저 `Origin` — 허용은 `http://127.0.0.1:<PORT>`·`http://localhost:<PORT>`. `Origin` 헤더가 없는 클라이언트(브라우저가 아닌 것)는 통과 | 없음 (연결이 열리기 전) | 1008 `origin not allowed` |
| 10초 안에 `connect` 를 마치지 않음 | 없음 | 1008 `handshake timeout` |
| JSON 이 아닌 프레임 (핸드셰이크 전후 언제든) | 없음 | 1008 `invalid JSON` |
| 핸드셰이크 중 요청 프레임 모양이 틀림 | 없음 | 1008 `invalid request frame` |
| 첫 요청이 `connect` 가 아님 | `INVALID_REQUEST` `invalid handshake: first request must be connect` | 1008 `invalid handshake` |
| `connect` params 가 틀림 | `INVALID_REQUEST` `invalid connect params: <사유>` | 1008 `invalid connect params` |
| 프로토콜 범위 불일치 | `INVALID_REQUEST` `protocol mismatch` ([아래](#자주-보는-에러-프레임)) | 1002 `protocol mismatch` |

핸드셰이크 **뒤에** 모양이 틀린 요청 프레임은 연결을 닫지 않고 `INVALID_REQUEST` `invalid request frame` 으로 답합니다(요청의 `id` 를 읽을 수 없으면 응답 `id` 는 `"invalid"`).

---

## RPC 메서드 전체 목록

### `session.init`

CLI가 연결 직후 보내는 세션 확정 요청. **핸드셰이크(`connect`) 다음에 오는 첫 RPC**입니다.

```json
{ "type": "req", "id": "2", "method": "session.init",
  "params": { "cwd": "/Users/me/code/my-project" } }
// 응답: { "ok": true, "sessionKey": "project:daily:cli:main",
//         "trust": { "reach": "owner-only", "trust": "live-owner" },
//         "workspaceDir": "/Users/me/.sponge/projects/daily", "telegramBound": false,
//         "bypass": false }
```

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `cwd` | ✅ | 클라이언트의 현재 작업 디렉토리 |
| `sessionKey` | — | 생략하면 **서버가 정합니다** — 채팅방 바인딩(`lastProject`)으로 프로젝트를 해석해 `project:<id>:cli:main`을 확정 |
| `wantsMissed` | — | `true`면 이 프로젝트를 열 창이 없던 동안 쌓인 알림(크론 결과·보안 경고·sponge 알림)을 응답 `missed`로 받고 서버 보관함은 비워집니다. 표시할 수 있는 클라이언트만 보내세요 — 없으면 보관함을 건드리지 않습니다 |
| `wantsRecent` | — | `true`면 응답에 이 세션의 최근 대화 `recent`(`/resume` 이 돌려주는 것과 같은 기록, 최근 10턴)와 진행 중인 run 의 id `activeRunId` 를 싣습니다. 그 대화에서 더 새 빌드가 쓴 줄을 건너뛰었으면 `recentNewerLines`(건너뛴 줄 수)도 싣습니다. 첫 연결에서만 보내세요 — 재연결이나 프로젝트 전환에 또 보내면 이미 그려진 화면을 다시 그립니다 |
| `channelKey` | — | 이 창이 스스로 정한 고유 키(`cli:w-…`). 연결이 기억하고, 같은 키를 실은 `project.*` 요청에는 이 창이 보는 프로젝트 기준으로 답합니다. 창 키 모양이 아니면 거부하고, 생략하면 `cli:default` 를 씁니다 |

`activeRunId` 는 응답을 만든 순간 진행 중인 run 의 id 입니다 — 이 자리가 낸 run, 없으면 이 자리가 가리키는 대화에서 다른 자리(예: Telegram 1:1)가 낸 run 입니다. 이 연결은 그 run 의 이후 이벤트를 받고, 이미 지나간 조각은 다시 보내지 않습니다. 함께 실리는 선택 필드 `activeRunChannel` 은 그 run 을 시작한 자리의 채널(`cli`·`telegram`)로, 도중에 붙은 창은 그 run 의 `run.started` 를 받지 못하므로 이 값으로 채널 표시를 붙입니다. 채널을 모르는 run 이면 빠집니다.

응답에는 선택 필드 `missed: { items: [{kind, sessionKey, text, ts}], dropped }`가 실릴 수 있습니다(`kind`는 `cronResult`·`securityAlert`·`notice` — `notice` 는 구조 정리 제안·시스템 작업 연속 실패 같은 sponge 의 유지보수 알림이고, 창이 열려 있을 때는 `cronResult` 이벤트로 옵니다. `dropped`는 상한 20건을 넘어 버려진 건수). 보관함 파일 자체가 깨져 옮겨졌거나 읽을 수 없었으면 선택 필드 `damage: [{kind: "corrupt", ts, backupPath, lost?} | {kind: "unreadable", ts}]` 가 함께 실립니다 — `lost` 는 깨진 파일에 들어 있던 알림 수(셀 수 있을 때만), `backupPath` 는 옮겨 둔 파일입니다. 깨진 보관함은 한 번, 읽을 수 없는 보관함은 Gateway 를 켤 때마다 한 번 실립니다. 이 호출로 연결은 그 프로젝트를 연 창으로 기록됩니다 — 이후 그 프로젝트의 크론 결과·보안 경고는 그 프로젝트를 연 인증된 연결 **전부**에 가고, 하나도 없을 때만 위의 보관함에 쌓입니다.

응답에는 선택 필드 `runningSystemJobs: [{job, projectId?}]`도 실립니다 — 응답을 만든 순간 돌고 있는 시스템 작업 중 이 연결의 프로젝트 것과 전역 작업(`projectId` 없음)만입니다. 연결 전에 시작한 작업도 상태바에 보이게 하려는 것이고, 이후 `systemJobActivity` 이벤트가 이 목록에 더하고 뺍니다. 도는 것이 없으면 빈 배열입니다.

선택 필드 `cronJobs: [{jobId, running, nextRunAtMs?}]`는 응답을 만든 순간 이 연결의 프로젝트에서 등록한 사용자 예약 목록입니다 — `running`은 실행이 접수돼 아직 끝나지 않았다는 뜻이고, `nextRunAtMs`(epoch ms)는 실행 중이 아닐 때의 다음 회차입니다. 연결 전에 시작한 실행이나 연결 전에 등록한 예약의 카운트다운도 상태바에 보이게 하려는 것이고, 이후 같은 `jobId`의 `cronActivity` 이벤트가 항목을 갈아끼웁니다. 예약이 없으면 빈 배열입니다. 형식이 맞지 않는 항목은 그 항목만 버려집니다.

**세션 키는 클라이언트가 만들지 않습니다.** CLI는 cwd만 보내고 서버가 확정한 키를 받아 씁니다.
`/project use`로 전환하면 새 키로 다시 호출합니다.

`trust`는 서버가 정한 이 세션의 신뢰 좌표(`reach`: `owner-only`·`third-party`, `trust`: `live-owner`·`deferred-owner`·`third-party`)이고, `workspaceDir`는 세션의 작업 폴더(프로젝트 폴더) 절대경로입니다. `telegramBound`는 알 수 있을 때만 실립니다. `bypass`(boolean)는 이 세션의 `/bypass` 상태를 응답을 만든 순간의 서버 값으로 알려 줍니다 — 클라이언트는 표시를 이 값으로 맞추고, 직접 켠 기억으로 추측하지 않습니다.

`sessionKey`를 직접 넘겼는데 그 키가 다른 채널(예: Telegram 대화방)의 세션이면 `{ "ok": false, "reason": "…" }`로 거절되고 아무것도 기록되지 않습니다. 파라미터가 틀렸거나 프로젝트를 정하지 못했을 때도 같은 모양입니다 — 에러 프레임이 아니라 성공 응답의 payload로 오므로 `payload.ok`를 확인하세요.

> owner 여부는 서버만 판정합니다 — 연결이 loopback인지로 정하며, 클라이언트가 보낸
> `isOwner` 주장은 무시됩니다. 이 판정이 응답의 `trust`를 좌우합니다.

---

### `system.ping`

서버 응답 확인용.

```json
// 요청
{ "type": "req", "id": "1", "method": "system.ping" }

// 응답
{ "type": "res", "id": "1", "ok": true, "payload": { "pong": true, "ts": 1711234567890 } }
```

---

### `agent`

에이전트 실행 요청. 수락 즉시 `accepted` 응답을 보내고, 완료 시 동일 `id`로 `final` 응답을 추가로 보냅니다 (2-phase response).

**params**

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `message` | ✅ | 사용자 메시지 (빈 문자열·공백만 있는 문자열은 거부) |
| `sessionKey` | — | 이어갈 세션 키. 미지정 시 `project:daily:main`(CLI 메인 `…:cli:main`과는 다른 세션). 키는 소문자로 정규화되고 `project:`로 시작하지 않으면 `project:daily:` 아래로 들어갑니다 — 응답의 `sessionKey`가 정규화된 값입니다 |
| `timeoutMs` | — | 타임아웃 (밀리초) |
| `maxAttempts` | — | 모델 폴백 최대 시도 횟수 |

표에 없는 필드(`runId`·`projectId`·`models` 등)는 무시합니다(거부하지 않음). 모델을 고르려면 `chat.send`의 `models`를 쓰세요. `agent` 로 보낸 글의 주소는 사용자가 직접 적은 주소로 세지 않아, 대화에서 웹 글을 읽은 뒤에는 열기 전에 승인을 묻습니다.

```json
// 요청
{ "type": "req", "id": "2", "method": "agent",
  "params": { "message": "안녕하세요", "sessionKey": "project:daily:cli:main" } }

// 1차 응답 — 수락 즉시
{ "type": "res", "id": "2", "ok": true,
  "payload": { "runId": "run-abc", "acceptedAt": "...", "sessionId": "...",
               "sessionKey": "project:daily:cli:main", "status": "accepted" } }

// 2차 응답 — 완료 후
{ "type": "res", "id": "2", "ok": true,
  "payload": { "runId": "run-abc", "status": "ok", "summary": "completed",
               "result": { "payloads": [{ "text": "안녕하세요!..." }],
                           "meta": { "attempt": 1, "model": "claude-sonnet-5" } } } }
```

2차 응답의 `status`:

| `status` | `ok` | 뜻 |
|----------|:----:|----|
| `ok` | `true` | 정상 종료. 답은 `result.payloads[].text`(텍스트 답이 없으면 빈 배열) |
| `error` | `false` | 실행 오류. `summary`에 사유, `error`에 `{ code, message }` |
| `aborted` | `true` | 중단됨(`agent.abort` 등). 사유가 있으면 `summary` |
| `timeout` | `true` | 실행 시간 초과(`timeoutMs`)로 중단됐거나, 서버의 응답 대기 상한(`timeoutMs`가 없으면 10분)이 지남 — 후자는 run이 계속 돌 수 있으니 `agent.wait`로 이어서 확인하세요 |

2차 응답은 요청을 보낸 **같은 연결**으로만 갑니다. 진행 과정(스트리밍)은 `agent` 이벤트로 오며, 형식은 아래 [`chat.send`](#chatsend)의 이벤트 표를 보세요.

---

### `agent.wait`

이미 실행 중인 run의 완료를 대기합니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `runId` | ✅ | 대기할 run ID |
| `timeoutMs` | — | 대기 시간 (밀리초, 기본 5000). 시간 안에 안 끝나면 `{ "runId": "…", "status": "timeout" }`로 답하며, run은 계속 돕니다 |

응답: `{ runId, status, startedAt, endedAt }` — `status`는 `ok`·`error`(+`error`)·`aborted`(+`summary`)·`timeout`. `startedAt`·`endedAt`은 ISO 시각(또는 `null`)입니다. 대기 만료와 없는 `runId`는 `{ runId, status: "timeout" }`만 돌려주고, run 자체가 시간 초과로 중단된 경우에도 `status`는 `timeout`입니다(이때는 시각 필드가 실림).

끝난 결과는 끝난 뒤 10분까지 조회됩니다. 그 뒤에는 Gateway 가 기록을 거두어, 없는 `runId` 와 같게 `{ runId, status: "timeout" }` 로 답합니다 — 끝난 지 10분이 넘은 run 을 `agent.wait` 로 계속 기다리지 마세요.

---

### `agent.abort`

실행 중인 run을 강제 중단합니다.

```json
{ "type": "req", "id": "4", "method": "agent.abort", "params": { "runId": "run-abc" } }
```

응답: `{ "runId": "…", "status": "…", "aborted": true|false }` — `status` 는 run 의 끝 상태로 `complete`·`error`·`aborted`(이 호출이 멈춘 경우도 `aborted`) 중 하나이고, `aborted` 는 `status` 가 `aborted` 일 때만 `true` 입니다. 중단 사유가 기록된 run 이면 그 사유 `reason`(선택)이 함께 옵니다. 없는 `runId`면 `{ "runId": "…", "status": "not_found", "aborted": false }`. 이미 끝난 run 은 끝난 뒤 10분까지 그 끝난 상태를 돌려주고, 그 뒤에는 기록이 거두어져 없는 `runId` 와 같이 `not_found` 입니다.

---

### `sessions.get`

세션 상태(토큰 사용량, lastRunId 등)를 조회합니다.

```json
{ "type": "req", "id": "5", "method": "sessions.get",
  "params": { "sessionKey": "project:daily:cli:main" } }
```

응답: `{ "status": "ok", "sessionKey": "…", "session": { … } }`. 세션이 없으면 `{ "status": "not_found", "sessionKey": "…" }`.

---

### `chat.history`

세션의 대화 히스토리를 조회합니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 조회할 세션 키 |
| `limit` | — | 최근 N개만 반환 |
| `includeTools` | — | `true` 시 도구 호출 줄(`role: "tool"`) 포함 |

응답: `{ "status": "ok", "sessionKey": "…", "messages": [ … ] }`. 세션이 없으면 `status`가 `not_found`이고 `messages`는 빈 배열입니다.

`messages` 의 각 줄은 `role` 로 갈리는 대화 줄입니다 — `sessions.preview`·`sessions.resume`·`sessionSwitched` 도 같은 모양입니다. 저장된 기록에 아래에 없는 필드가 있어도 응답에는 실리지 않습니다. 새 Gateway 가 필드를 더할 수 있으니 모르는 필드는 무시하세요.

| `role` | 필드 (`?` 는 선택) |
|------|------|
| `user` | `text` · `runId` · `at?` · `channel?` |
| `assistant` | `text` · `runId` · `model?` · `attempt?`(failover 시도 번호) · `at?` · `channel?` · `cutOff?`(중간에 끊긴 답의 이유) |
| `tool` | `toolName` · `runId` · `input?` · `result?` · `callNo?` · `model?` · `attempt?` · `at?` · `cutOff?` |

---

### `chat.send`

CLI REPL 전용 채팅 전송. 스트리밍 응답을 `agent` 이벤트로 받습니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 세션 키 |
| `message` | ✅ | 사용자 메시지 (빈 문자열·공백만 있는 문자열은 거부 — `pictures`가 있으면 비어 있어도 됨) |
| `pictures` | — | 메시지에 붙일 사진 배열. 원소는 `{ "mimeType": "image/png" \| "image/jpeg", "data": "<base64>" }` |
| `models` | — | 이 요청에만 사용할 모델 profileId 배열 (기본 모델 오버라이드) |
| `timeoutMs` | — | 타임아웃 (밀리초) |

```json
{ "type": "req", "id": "6", "method": "chat.send",
  "params": { "sessionKey": "project:daily:cli:main", "message": "안녕" } }
```

응답은 `type: "event", event: "agent"` 프레임으로 스트리밍됩니다. 요청 응답은 `agent`와 같은 2단계(수락 → 최종)입니다.

**사진.** 한 번에 10장, 한 장 5MB(디코드한 크기)까지, PNG·JPEG만 받습니다. `data`는 `data:` 머리나 줄바꿈이 없는 base64이고, 내용은 `mimeType`에 적은 종류여야 합니다. 하나라도 어기면 요청 전체를 `INVALID_REQUEST`로 거부합니다. 받은 사진이 있으면 대화에는 메시지 앞에 `[사진 2장]` 같은 표시(Gateway 표시 언어)가 붙습니다. `agent` 메서드는 사진을 받지 않습니다.

사진을 보낸 요청의 1차 응답(수락)에는 실행에 넘긴 장수가 `pictures`로 실립니다. 사진은 소유자가 직접 입력하는 세션에서만 받으며, 그 밖의 세션이면 사진을 빼고 글만 실행하고 `pictures: 0`으로 답합니다. 사진을 보냈는데 `pictures`가 없으면 사진을 모르는 옛 Gateway가 버린 것입니다. 사진을 뺀 뒤 남은 글이 없으면 실행하지 않고 다음처럼 답합니다(`text`는 그대로 보여 줄 안내 문장):

```json
{ "ok": false, "reason": "pictures-owner-only", "text": "…" }
```

세션의 **첫 메시지**에서 저장된 `defaultModel`이 더 이상 모델 목록에 없으면 실행하지 않고 다음처럼 답합니다. 서버는 자동으로 다시 실행하지 않으므로, 클라이언트가 `profiles`로 사용자에게 모델을 고르게 한 뒤(`model.set`) 메시지를 다시 보내야 합니다:

```json
{ "ok": false, "reason": "default-model-mismatch",
  "savedProfileId": "…", "fallbackProfileId": "…", "profiles": [ … ] }
```

세션 키의 프로젝트가 이미 삭제돼 등록에 없으면 실행하지 않고(`chat.send`·`agent` 공통) 다음처럼 답합니다. `text`는 그대로 보여 줄 안내 문장(Gateway 표시 언어)입니다:

```json
{ "ok": false, "reason": "project-deleted", "projectId": "…", "text": "…" }
```

`message`가 소유자가 끈 내장 스킬을 `/이름`으로 부르면 `chat.send`는 실행하지 않고 다음처럼 답합니다. 모델을 쓰지 않으며, `text`는 켜는 명령을 담은 안내 문장입니다:

```json
{ "ok": false, "reason": "skill-turned-off", "name": "…", "text": "…" }
```

`agent` 이벤트는 실행을 보낸 연결, 그 실행의 세션 키를 연 연결, 그리고 세션 키가 지금 그 실행의 대화(`sessionId`)를 가리키는 연결에 한 번씩 갑니다 — 그래서 연결이 보내지 않은 실행(본인 Telegram 1:1 등)도 같은 대화를 보는 연결은 받습니다. 끝난 실행의 늦은 이벤트는 보내지 않습니다.

각 `agent` 이벤트의 payload는 `runId`·`sessionId`·`sessionKey`·`at`(시각)·`stream`(이벤트 종류)·`data`를 가집니다. 표의 필드는 `data` 안에 있습니다:

| `stream` | 뜻 | 주요 필드 |
|----------|----|-----------|
| `lifecycle` | 시도 단계 | `phase`: `accepted`(`sessionId`) · `attempt.start` · `attempt.error`(`message`) — 공통으로 `attempt`·`model` |
| `run.started` | 실행 시작 | `input`(이 실행이 답하는 사용자 메시지, 있을 때) · `channel`(실행을 시작한 자리의 채널 — `cli`·`telegram`, 있을 때) |
| `assistant` | 한 시도의 완성된 답 | `attempt`, `model`, `text`, `lastTextStart?`(여러 도구 턴에 걸친 답에서 마지막 턴 글이 `text` 의 몇 번째 글자부터인지 — 답이 한 덩어리면 없음) |
| `chunk` | 답 텍스트 조각(스트리밍) | `delta` |
| `thinking` | 생각 과정 조각 | `delta` |
| `tool.start` | 도구 호출 시작 | `toolUseId`, `toolName`, `args` |
| `tool.done` | 도구 호출 끝 | `toolUseId`, `result`, `isError` |
| `compaction` | 컨텍스트 압축 | `trigger`, `summary`(있을 때) |
| `notice` | 시스템이 알리는 안내 | `kind`, `message`, `severity`(`info`·`warning` — 없으면 `warning`), 선택 `toolResultText`(같은 사실을 도구 결과로도 적은 줄 — 도구 결과를 함께 보여 주는 클라이언트는 중복을 뺄 수 있다), 선택 `skillDraft: { name }`(`kind: "skill.draft"` 일 때 방금 저장된 스킬 초안 이름) |
| `run.completed` | 정상 종료 | `attempt`, `model`, `substituted`(쓰려던 모델이 아닌 모델이 답했을 때만 `true`), `sessionTotalInput`, `sessionTotalOutput`, `sessionTotalCacheRead`·`sessionTotalCacheWrite`(있을 때), `contextOccupiedTokens`(있을 때) |
| `run.failed` | 오류로 종료 | `message`, `errorKind`(선택 — 모델 호출 실패로 끝났을 때의 종류. 값은 [09-troubleshooting.md](09-troubleshooting.md)의 `FailoverReason`. 모르는 값이 올 수 있습니다), `toolsUsed`(선택 — 이 실행이 도구를 하나라도 불렀는지. 확실하지 않으면 `true`) |
| `run.aborted` | 중단됨 | `reason`(있을 때) |

알 수 없는 `stream`은 무시하세요 — 서버가 새 종류를 더해도 기존 클라이언트가 깨지지 않게 하려는 규칙입니다.

종료 이벤트(`run.completed`·`run.failed`·`run.aborted`) 이후에는 그 `runId`로 더 이벤트가 오지 않습니다.

**같은 세션의 여러 창.** 연결을 통해 접수된 run 의 이벤트와 승인 요청(`confirm`)은 그 run 의 세션을 열어 둔 모든 창(접수한 창 포함)에 갑니다. 승인 요청은 창마다 같은 `requestId` 로 가고, **먼저 답한 쪽이 이깁니다** — 나머지 창에는 `permissionSettled` 이벤트(`payload`: `requestId`)가 가서 그 승인 창을 닫고, 그 뒤 늦게 온 답은 조용히 버려집니다. 120초 안에 아무도 답하지 않아 시간 초과로 거부될 때도 열려 있던 모든 창에 같은 `permissionSettled` 가 가서 창이 닫힙니다. `payload` 의 선택 필드 `reason`(`answered`|`timeout`)이 닫힌 이유를 알립니다 — CLI 는 `timeout` 이면 시간 초과 줄을, 없거나 모르는 값이면 "다른 창에서 답했다"는 줄을 보입니다. 창이 닫히면 그 창의 대기는 "답할 수 없음"으로 끝나며, 창이 모두 닫히면 기존처럼 120초 시간 초과로 거부됩니다.

승인 요청은 서버가 보내는 req 프레임입니다 — `{ "type": "req", "method": "confirm", "id": "<requestId>", "params": { "command": "…", … } }`. 클라이언트는 같은 `id`로 `{ "type": "res", "id": "<requestId>", "payload": { "allowed": true, "scope": "once" } }`처럼 답합니다. `scope`는 `params.scopes`에 온 값 중 하나이고, `allowed: true`에 `scope`가 없으면 `once`로, 모르는 `scope`는 거부로 처리됩니다. 답하지 않으면 120초 뒤 거부됩니다.

`confirm` 의 `params`:

| 필드 | 설명 |
|------|------|
| `command` | 항상 있음. 한 줄 요약(bash 면 명령 전체) — 아래 필드를 모르는 클라이언트는 이것만 보여 주면 된다 |
| `toolName` | 승인을 요청한 도구 |
| `kind` | `path`(프로젝트 밖 경로) · `bash` · `profile`(사용자 프로필 변경) · `cron`(예약 등록) · `rollback`(의심 쓰기 되돌리기) · `project`(에이전트의 프로젝트 만들기·지우기) · `browser`(브라우저로 사이트 열기) · `browser-action`(로그인한 창에서 누르기·제출·치기) · `web-address`(웹 글을 읽은 뒤 처음 나온 주소 열기) |
| `mode` | `read` · `write` · `delete` — 접근 중 가장 강한 것 |
| `paths` | `kind` 가 `path`·`bash` 일 때만(그 밖의 종류는 경로가 없어 필드 자체가 없다). `[{ path, mode, basis? }]` — 요청한 경로들. `basis: "presumed"` 는 명령 글자만으로 쓰는지 확정할 수 없는 bash 쓰기라는 뜻이고, 없거나 `"clear"` 면 확실한 접근이다 |
| `scopes` | 고를 수 있는 답 — `once` · `session` · `persistent` · `session-folder` · `persistent-folder` · `session-read` · `persistent-read` · `session-domain` · `persistent-domain`(`*-read` 는 요청한 경로를 읽기로만 승인한다 — 추정 쓰기 요청에 세션·영구 쓰기 대신 온다. `*-domain` 은 `browser.domain`(`kind: "browser"`)이나 `webAddress.domain`(`kind: "web-address"`)이 있을 때만 오며, 그 도메인 아래 모든 호스트를 승인한다) |
| `folder` | 선택. `*-folder` 답이 열 폴더 — `scopes` 에 그 답이 있을 때만 |
| `change` | 선택, `kind: "profile"` — `{ remove?, add? }` |
| `cron` | 선택, `kind: "cron"` — `{ project, schedule, watch?, prompt, purpose, action? }` |
| `rollback` | 선택, `kind: "rollback"` — `{ project, file, sources, lines, changedSince }` |
| `project` | 선택, `kind: "project"` — `{ action, name, purpose?, archiveDir? }` (`action`: `create` · `delete`, 경로 없음·답은 `once` 뿐) |
| `browser` | 선택, `kind: "browser"` — `{ site, window, domain?, purpose? }` (`window`: `anonymous` · `logged-in`. `purpose: "schedule"` 은 저장한 예약이 그 사이트를 열 수 있게 영구 허용할지 묻는 창 — `scopes` 에 영구 답만 옴) |
| `browserAction` | 선택, `kind: "browser-action"` — `{ site, windowSite?, action, element: { kind, label }, text?, state?, why? }` (`site` 는 요소가 있는 사이트, `windowSite` 는 요소가 다른 사이트의 페이지 안 프레임에 있을 때만 오는 창의 사이트 — 오면 둘 다 보여 주세요. `action`: `click` · `type` · `submit`, `text` 는 칠 글자 전부, `state` 는 라디오·체크박스·스위치·토글 버튼을 누를 때만 오는 지금 상태 `on` · `off` · `mixed`, `why` 는 이 사이트 누르기를 "이 세션" 동안 묻지 않기로 했는데도 다시 묻는 이유 — `danger-word`(이름표에 위험한 낱말) · `no-text`(이름표에 읽을 글자가 없음) · `obscured`(이름표가 뜻을 가리는 꼴로 쓰임) · `marked`(에이전트가 이 누르기가 사이트에 무언가를 남긴다고 표시), 모르는 값은 무시. 고를 수 있는 답은 `scopes` — `once` 와 `session` 뿐이고 영구 답은 오지 않음) |
| `webAddress` | 선택, `kind: "web-address"` — `{ site, addresses, from, domain?, command?, purpose? }` (`addresses` 는 주소 전체, `from` 은 주소가 나온 자리 — `page`(읽은 웹 글) · `agent`(에이전트가 만듦) · `redirect`(열던 사이트가 넘김), `command` 는 셸 명령일 때만, `purpose: "schedule"` 이면 열기가 아니라 예약 저장을 묻는 창. `domain` 이 없으면 도메인 답은 `scopes` 에서 빠짐) |

모르는 필드·값은 무시하세요. 상세 객체의 모양이 틀리면 버리고 `command` 로 창을 그리면 됩니다 — 서버는 `command` 를 늘 채웁니다. 각 창의 뜻은 사용자 가이드에 있습니다(폴더 승인 [10-folder-access.md](10-folder-access.md) · 예약 [11-cron.md](11-cron.md) · 스킬 [06-skills.md](06-skills.md)).

`sessions.reset`·`sessions.resume` 이 성공하면 그 세션의 **다른 창들**(요청한 연결 제외)에 `sessionSwitched` 이벤트가 갑니다 — `payload`: `sessionKey` · `kind`(`cleared` = 새 대화, `resumed` = 닫힌 대화로 복귀) · `messages`(`resumed` 일 때만, `sessions.resume` 응답의 `messages` 와 같은 기록) · `newerLines`(`resumed` 이고 더 새 빌드가 쓴 줄이 있을 때만). 알 수 없는 `kind` 나 형식이 맞지 않는 프레임은 버리세요.

---

### `skill.new`

CLI `/skills new <이름> [목적]` 이 씁니다. 이 메서드는 Gateway 가 스킬 초안 문장을 만들 수 있게 조립됐을 때만 등록됩니다 — `hello-ok` 의 `features.methods` 에 `skill.new` 가 있을 때만 부르세요. 없으면 `unknown method` 로 답합니다. 그 세션에 "대화를 바탕으로 스킬 `<이름>` 초안을 만들라"는 사용자 턴을 넣고 실행합니다.
문장은 Gateway 가 만듭니다 — 문장이 도구 이름을 담고, 세션의 모델이 그 도구를 어떤 이름으로 부르는지는 Gateway 만 알기 때문입니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 세션 키 |
| `name` | ✅ | 만들 스킬 이름 (빈 문자열·공백만 있는 문자열은 거부) |
| `purpose` | — | 사용자가 적은 스킬의 목적(문자열). 앞뒤 공백만 자르고 지시문 뒤, 턴의 맨 끝에 그대로 붙입니다. 없거나 공백뿐이면 이름만으로 만듭니다. 이 필드를 모르는 이전 릴리스의 Gateway 는 오류 없이 무시합니다 |

```json
{ "type": "req", "id": "7", "method": "skill.new",
  "params": { "sessionKey": "project:daily:cli:main", "name": "deploy-check", "purpose": "배포 전에 헬스체크를 하는 스킬" } }
```

응답과 이벤트는 [`chat.send`](#chatsend)와 같습니다(수락 → 최종, `agent` 이벤트, 삭제된 프로젝트면 `project-deleted`). 실행은 기본 모델로 하며, `default-model-mismatch` 로 막지 않습니다.

---

### `chat.abort`

그 세션이 지금 보여 주는 대화에서 진행 중인 run 을 중단합니다 — `chat.send` 로 시작된 것이든, 같은 대화를 보는 다른 자리(예: Telegram 1:1)가 시작한 것이든 같습니다. 대기열에서 뒤에 기다리는 run 은 그대로 둡니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 세션 키 |
| `reason` | — | 중단 사유(문자열) |

```json
{ "type": "req", "id": "7", "method": "chat.abort",
  "params": { "sessionKey": "project:daily:cli:main" } }
// 응답: { "aborted": true, "runId": "run-abc" }  (실행 중인 run이 없으면 { "aborted": false, "runId": null })
```

---

### `chat.inject`

세션 transcript에 메시지를 직접 주입합니다 (에이전트 실행 없음).
컨텍스트 조작이나 테스트 용도로 사용합니다.
그 대화에서 실행 중인 run 이 있으면, 그 run 과 뒤에 대기 중인 run 이 끝난 뒤에 기록됩니다. 응답은 그것을 기다리지 않습니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 세션 키 |
| `role` | ✅ | `"user"` 또는 `"assistant"` |
| `content` | ✅ | 주입할 텍스트 (빈 문자열·공백만 있는 문자열은 거부) |

응답: `{ "injected": true, "sessionKey": "…" }`

---

### `models.list`

현재 서버에 등록된 LLM 모델 목록을 반환합니다.

```json
{ "type": "req", "id": "8", "method": "models.list" }

// 응답
{ "ok": true, "payload": {
  "models": [
    { "profileId": "claude-sonnet-5", "provider": "anthropic",
      "model": "claude-sonnet-5", "isDefault": true, "contextWindow": 1000000 },
    { "profileId": "gpt-4o", "provider": "openai",
      "model": "gpt-4o", "isDefault": false }
  ],
  "defaultModelMismatch": { "matched": true }
}}
```

`contextWindow`(입력 토큰 한도)는 알 수 있을 때만 옵니다. 저장된 `defaultModel`이 목록에 없으면
`defaultModelMismatch`가 `{ "matched": false, "savedProfileId": "…", "fallbackProfileId": "…" }`이고,
`fallbackProfileId`와 `isDefault`는 실제로 실행에 쓰는 모델, 곧 목록의 첫 모델(가장 저렴한 쪽)을 가리킵니다.

API 키가 있는 공급자와 켜진 로컬 모델 서버의 모델만 목록에 포함됩니다.

`anthropic` 모델은 haiku·sonnet·opus마다 최신 2개 버전만 담습니다. 기본 모델과 설정(`providers.<id>.models`·`models.fallbacks`)에 적은 모델은 항상 담습니다. 여기에 없는 옛 모델도 `model.set`으로 고를 수 있습니다. `chat.send`의 `default-model-mismatch` 응답에 담기는 `profiles`도 같은 기준입니다.

선택 인자 `{ "refreshLocal": true }`를 보내면 켜진 업체 전체의 목록을 다시 받은 뒤 응답합니다 — 이름과 달리 원격 업체도 포함합니다. 전체를 받은 지 5분이 지나지 않았으면 로컬 모델 서버(`ollama`·`lmstudio`·`vllm`)만 다시 받습니다. 응답이 없거나 늦는 업체는 기존 목록을 그대로 보여 줍니다. 인자를 생략하면 캐시만 읽습니다.

---

### `model.set`

기본 모델을 전환하고 `~/.sponge/config/sponge.config.json`에 영구 저장합니다.
CLI REPL의 `/model` 피커가 내부적으로 이 RPC를 사용합니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `profileId` | ✅ | `models.list`에서 반환된 profileId |

```json
{ "type": "req", "id": "9", "method": "model.set",
  "params": { "profileId": "gpt-4o" } }

// 응답
{ "ok": true, "payload": {
  "profileId": "gpt-4o",
  "model": "gpt-4o",
  "provider": "openai"
}}
```

설정 파일이 더 새 sponge 가 쓴 것이거나 깨져 있으면 저장하지 않고 `CONFIG_WRITE_REFUSED` 로 거부합니다. `message` 는 설정 언어의 사유 문장이라 CLI 는 이 문장을 그대로 보여 줍니다. 목록에 없는 `profileId` 는 `INVALID_REQUEST` 입니다.

---

### `agent.identity.get`

에이전트 프로필(이름, 아바타, 이모지)을 반환합니다. 호출할 때마다 설정 파일을 읽으므로 수정한 값이
재시작 없이 반영됩니다. 쓰기는 아래 `agents.*` 메서드나 설정 파일 직접 편집으로 합니다
(설정 방법: [08-agent-identity.md](08-agent-identity.md)).

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `agentId` | — | 조회할 에이전트 ID |
| `sessionKey` | — | sessionKey에서 agentId 추출 |

```json
// agentId로 조회
{ "method": "agent.identity.get", "params": { "agentId": "main" } }

// sessionKey로 조회 (project:<projectId>:... 에서 projectId를 agentId로 사용)
{ "method": "agent.identity.get", "params": { "sessionKey": "project:support:tg:123" } }

// 둘 다 미지정 → agentId "main" 기본값 사용
{ "method": "agent.identity.get", "params": {} }
```

응답:
```json
{
  "agentId": "main",
  "name": "My Assistant",
  "avatar": "🤖",
  "emoji": "🤖"
}
```

프로필이 없거나 필드가 비어 있으면 `name`은 agentId, `avatar`는 `"A"`이고, `emoji`는 설정했을 때만 실립니다.

---

### `agents.list` · `agents.create` · `agents.update` · `agents.delete`

에이전트 프로필(`~/.sponge/config/sponge.config.json`의 `agents.list[]`)을 읽고 씁니다.
`agent.identity.get`이 읽는 파일과 같은 파일입니다.

| 메서드 | params | 응답 |
|--------|--------|------|
| `agents.list` | 없음 | `{ "agents": [프로필…] }` |
| `agents.create` | `agentId`(필수) + 프로필 필드 | 만든 프로필. 이미 있는 `agentId`면 오류 |
| `agents.update` | `agentId`(필수) + 바꿀 필드 | 갱신된 프로필. 없는 `agentId`면 오류 |
| `agents.delete` | `agentId`(필수) | `{ "ok": true, "id": "<agentId>" }`. 없는 `agentId`면 오류 |

프로필은 `id`(= `agentId`)와 선택 필드 `identity`(`name`·`avatar`·`emoji`)로 이루어지고, 응답의 프로필마다 `id` 가 실립니다. 요청에 보낼 수 있는 필드는 `identity` 하나이며 이 외의 필드는 거부됩니다.
`agents.update`는 최상위 필드 단위로 덮어씁니다 — `identity`를 보내면 그 객체 전체가 바뀌므로, 바꾸지 않을 `avatar`·`emoji`도 함께 보내세요.
파일의 `agents.list`에 형태가 틀린 항목(모르는 키·빈 `name` 등)이 하나라도 있으면 `agents.create`·`agents.update`·`agents.delete`는 파일을 건드리지 않고 오류로 거절합니다 — 오류 문구와 `details.invalidEntries`에 어느 항목(`agents.list[1]` 같은 위치, 있으면 `id`)이 왜 틀렸는지 나오니 파일을 고친 뒤 다시 부르세요. `agents.list`는 그런 항목을 건너뛰고 나머지를 보여 줍니다.

```json
{ "type": "req", "id": "9", "method": "agents.create",
  "params": { "agentId": "helper", "identity": { "name": "Helper", "emoji": "🛠" } } }
```

---

### `send`

서버에서 외부 채널(Telegram 등)로 메시지를 push합니다. 에이전트 run 없이 직접 알림을 보낼 때 사용합니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `to` | ✅ | 수신자 ID (예: Telegram chatId) |
| `message` | ✅ | 보낼 메시지 텍스트 (빈 문자열·공백만 있는 문자열은 거부) |
| `idempotencyKey` | ✅ | 중복 전송 방지 키 |
| `channel` | — | 채널 이름 (기본: `"telegram"`) |
| `sessionKey` | — | 지정 시 transcript에 mirror 기록 |

```json
{
  "type": "req",
  "id": "notify-1",
  "method": "send",
  "params": {
    "to": "987654321",
    "message": "작업이 완료됐습니다!",
    "idempotencyKey": "job-complete-2026-03-28",
    "channel": "telegram",
    "sessionKey": "project:daily:tg:987654321"
  }
}
```

`sessionKey`를 함께 지정하면 해당 세션의 transcript에 assistant 메시지로 mirror됩니다.

응답: `{ "runId": "<idempotencyKey>", "channel": "telegram" }`. 같은 `idempotencyKey`로 다시 부르면 다시 보내지 않고 처음 응답을 돌려줍니다(진행 중인 전송이 있으면 그 결과를 기다림). 이 기록은 Gateway 메모리에만 있어 재시작하면 사라지고, 끝난 전송은 10분 동안(최근 1000건까지)만 기억합니다. 전송이 실패하면 기록하지 않으므로 같은 `idempotencyKey`로 다시 부르면 실제로 다시 보냅니다. 전송은 됐고 transcript mirror만 실패하면 이미 나간 메시지라 성공으로 기록합니다(Gateway 로그에 `gateway.send.mirror_failed` 경고).
`channel`은 Gateway에 실제로 켜진 채널이어야 하며(채널 종류가 아닌 이름이면 `unknown channel type "…"`, 켜져 있지 않으면 `channel "…" not available`), `"webchat"`은 거부됩니다(`chat.send`를 쓰세요).

---

### `usage.get`

토큰 사용량 집계를 반환합니다.

```json
{ "type": "req", "id": "10", "method": "usage.get" }

// 응답
{ "ok": true, "payload": {
  "aggregates": [
    { "sessionKey": "project:daily:cli:main", "model": "claude-sonnet-5",
      "totalInputTokens": 70000, "totalOutputTokens": 5120,
      "totalCacheReadTokens": 12000, "totalCacheWriteTokens": 1000,
      "sampleCount": 9, "lastRecordedAt": 1711234567890 }
  ],
  "total": { "input": 12345, "output": 6789 },
  "ttft": [
    { "provider": "anthropic", "model": "claude-sonnet-5", "granularity": "…",
      "sampleCount": 9, "totalMs": 9000, "minMs": 400, "maxMs": 2100, "averageMs": 1000 }
  ]
}}
```

Gateway가 시작된 뒤 **모든 세션**의 누적값입니다. 항목은 세션 키(`sessionKey`)와 모델별로 나뉘며,
CLI의 `/usage`는 이 중 현재 세션 키와 같은 항목만 골라 보여 줍니다. `ttft`는 provider별 첫 토큰까지의 시간 집계이고,
`granularity`는 측정 단위입니다(claudecode는 토큰이 아니라 메시지 블록 단위라 직접 비교할 수 없습니다).

---

### `systemJobs.usage`

sponge 가 스스로 하는 작업(증류·구조 점검 등)이 최근 7일·30일에 쓴 양을 **모든 프로젝트와 전역 작업을 합쳐** 반환합니다. CLI `/usage` 의 셋째 장이 씁니다.

```json
{ "type": "req", "id": "11", "method": "systemJobs.usage" }

// 응답
{ "ok": true, "payload": {
  "periods": [
    { "days": 7, "runs": 3, "llmCalls": 2, "tokens": 1234 },
    { "days": 30, "runs": 9, "llmCalls": 6, "tokens": 5678 }
  ]
}}
```

기간은 작업이 **시작한** 시각으로 셉니다. `tokens` 는 입력·출력·캐시 토큰의 합입니다. 실행 이력을 읽지 못하면 `payload` 가 `{ "error": { "message": "…" } }` 입니다.
---

### `sessions.list`

전체 세션 목록 조회. `projectId`로 한 프로젝트의 세션만 거를 수 있습니다(선택).

```json
{ "type": "req", "id": "11", "method": "sessions.list",
  "params": { "projectId": "daily" } }
// 응답: { "sessions": [ … ] }
```

---

### `sessions.preview`

세션 최근 메시지 미리보기.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 조회할 세션 키 |
| `limit` | — | 메시지 수 (기본: 20) |

응답: `{ "messages": [ … ] }` — 각 줄은 `chat.history` 의 대화 줄과 같은 모양입니다(도구 호출 줄은 빠집니다).

---

### `sessions.reset`

세션을 새로 시작합니다 — `sessionKey`는 유지하고 `sessionId`만 새로 발급해 새 transcript
파일로 갈아탑니다. **이전 대화의 기록·통계(`totalRuns`·토큰)·`label`·`tags` 는 옛 대화 항목에 그대로 남고**(`sessions.history` 로 되돌아갈 수 있습니다), 이 세션 키는 통계 0·이름표 없는 새 대화를 가리킵니다.
지워지는 것은 이 자리의 대화 맥락이지 세션 키가 아닙니다 (완전 삭제는 `sessions.delete`).

이 자리가 시작한 run 은 **중단되고 부분 결과는 버려집니다** — 늦게 끝난 응답이 새 대화에 붙지 않습니다. 같은 대화를 보는 다른 자리(예: Telegram 1:1)가 시작한 run 은 계속 돕니다. CLI `/clear`가 이 RPC를 씁니다.

```json
{ "type": "req", "id": "12", "method": "sessions.reset",
  "params": { "sessionKey": "project:daily:cli:main" } }
// 응답: { "ok": true }
```

폴더 승인 창에서 **이 세션**으로 허용했던 것과 `/bypass`로 켠 상태도 함께 끝납니다(영구 승인은 그대로). `sessions.delete`도 같습니다.

---

### `sessions.history`

그 `sessionKey` 자리가 고를 수 있는 대화 전부를 돌려줍니다(`/resume` 이 보여 주는 목록) — 개수 상한은 없습니다. `sessions.reset` 으로 닫은 대화뿐 아니라 지금 보는 대화와 다른 채널에서 시작한 본인 대화도 들어가고, 턴이 없는 대화는 지금 대화만 남기고 빠집니다. 고를 것이 없으면 빈 배열입니다. 항목의 `preview` 는 그 대화의 첫 사용자 줄을 줄인 것이고(`/project new` 직후 sponge 가 보내는 시작 지시문은 건너뜁니다 — 그 뒤에 친 글이 없으면 빈 문자열일 수 있습니다), 선택 필드 `channel`(시작한 자리의 채널)·`current`(지금 보는 대화)·`closed`(닫힌 대화) 가 더 있습니다. 모르는 필드는 무시하세요.

```json
{ "type": "req", "id": "14", "method": "sessions.history",
  "params": { "sessionKey": "project:daily:cli:main" } }
// 응답: { "sessions": [ { "sessionId": "…", "closedAt": "2026-10-19T03:00:00.000Z", "preview": "…" } ] }
```

---

### `sessions.resume`

닫힌 대화 하나로 되돌아갑니다 — 지금 대화는 목록에 들어가고 `sessionId` 만 고른 것으로 바뀝니다. 세션 종료가 아니므로 진행 중 run 을 중단하지 않고 폴더 승인·bypass 도 건드리지 않습니다. 다음 run 에서 runtime 이 그 대화의 기록을 다시 읽습니다. 응답의 `messages` 는 화면 복원용으로 최근 10턴(도구 호출 포함)입니다. 그 대화 기록에서 더 새 빌드가 쓴 줄을 건너뛰었으면 응답에 `newerLines`(1 이상의 정수, 건너뛴 줄 수)가 함께 옵니다 — 없으면 0 으로 읽으세요. 같은 값이 `sessionSwitched`(`resumed`)와 `session.init` 의 `recentNewerLines` 에도 실립니다.

실패는 오류가 아니라 `ok:false` 와 `reason` 입니다: `busy`(그 세션에 끝나지 않은 run 이 있음), `not_found`(목록에 없는 `sessionId`, 또는 이미 이 자리가 보는 대화).

```json
{ "type": "req", "id": "15", "method": "sessions.resume",
  "params": { "sessionKey": "project:daily:cli:main", "sessionId": "…" } }
// 응답: { "ok": true, "messages": [ … ], "newerLines": 2 }   또는   { "ok": false, "reason": "busy" }
```

---

### `sessions.delete`

세션 파일을 완전히 삭제합니다. 이 자리가 시작한 run 은 `sessions.reset`과 같이 중단되고, 같은 대화를 보는 다른 자리가 시작한 run 은 계속 돕니다.

```json
{ "type": "req", "id": "13", "method": "sessions.delete",
  "params": { "sessionKey": "project:daily:cli:main" } }
// 응답: { "ok": true }
```

---

### `sessions.patch`

세션 메타데이터를 고칩니다. 고칠 수 있는 것은 `label`(문자열)과 `tags`(문자열 배열)뿐이며, 둘 중 하나는 있어야 합니다.

```json
{ "type": "req", "id": "13", "method": "sessions.patch",
  "params": { "sessionKey": "project:daily:cli:main", "label": "배포 점검", "tags": ["ops"] } }
```

응답: 갱신된 세션. 없는 `sessionKey`면 `INVALID_REQUEST`(`unknown sessionKey`)입니다.

---

### `sessions.compact`

세션을 수동으로 압축합니다. **같은 sessionKey 위에서(in-place)** 일어납니다 — AI 요약을
user→assistant 쌍으로 삼아 그 세션의 in-memory transcript를 교체합니다. 키가 바뀌지 않으므로
호출자는 세션을 갈아탈 필요가 없고, 재접속해도 압축 상태가 유지됩니다.

```json
{ "type": "req", "id": "14", "method": "sessions.compact",
  "params": { "sessionKey": "project:daily:cli:main" } }
// 응답: { "ok": true, "compacted": true, "summary": "..." }
```

- 압축할 대화가 없거나 컨텍스트가 이미 창 안에 들어오면 `{ "ok": true, "compacted": false, "reason": "…" }` — 실패가 아닙니다.
- 요약이 비거나, 압축이 설정되지 않았거나, 압축 도중 세션이 바뀌면 `{ "ok": false, "reason": "…" }` — 대체할 내용 없이 지우면 순손실이라 원본을 보존합니다.
- 압축은 그 대화의 대기열에서 **이미 진행 중인 run 뒤에** 실행됩니다(어느 채널의 run 이든). 그 run 의 줄이 사라지지 않고 요약에 들어가게 하기 위해서이고, 그래서 응답이 그 run 길이만큼 늦을 수 있습니다. 기다렸으면 세 응답 중 어느 것에든 `notice`(그 사실을 알리는 한 줄, Gateway 언어)가 실립니다 — CLI 는 결과 앞에 이 줄을 보여 줍니다.
- 디스크 jsonl transcript는 건드리지 않습니다(감사·디버깅용 append-only). 요약 쌍이 파일에
  append돼 압축 경계 마커가 됩니다.
- 자동 압축(컨텍스트 80% 도달, 또는 대화 공간이 차서 답이 잘린 때)은 RPC 없이 서버가 수행하고, `agent` 이벤트의
  `stream: "compaction"`으로 클라이언트에 알립니다.

---

### `context.set` · `context.list` · `context.clear`

세션 한정 임시 메모(CLI `/context`)를 다룹니다. 메모는 그 세션에서만 유효합니다.

`context.*`(아래 `context.inspect` 포함)는 파라미터가 틀려도 에러 프레임이 아니라 성공 응답의 `{ "error": { "message": "…" } }`로 답합니다 — `payload.error`를 확인하세요.

| 메서드 | params | 응답 |
|--------|--------|------|
| `context.set` | `sessionKey`, `key`, `value` (모두 문자열, 필수) | `{ "ok": true, "entries": […] }` — 거절되면 `{ "error": { "message": "…" } }` |
| `context.list` | `sessionKey` | `{ "entries": […] }` |
| `context.clear` | `sessionKey` | `{ "ok": true }` |

---

### `context.inspect`

세션의 컨텍스트 창을 섹션별로 얼마나 차지하는지 잰 결과를 돌려줍니다(CLI `/usage`의 컨텍스트 구성 챕터).
본문은 돌려주지 않고 섹션 이름과 정수(토큰 추정치)만 담습니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `sessionKey` | ✅ | 세션 키 (빈 문자열 불가) |

응답:

| 필드 | 설명 |
|------|------|
| `sessionKey` | 정규화한 세션 키 |
| `trust` | `{ reach, trust }` — `reach`: `owner-only`·`third-party`, `trust`: `live-owner`·`deferred-owner`·`third-party`. 아직 실행이 없던 세션은 가장 좁은 값(`third-party`) |
| `toolCount` | 이 세션에 주어지는 도구 수 |
| `messageCount` | 대화 기록의 메시지 수 |
| `sections` | `[{ id, group, label, tokens, percentOfTotal }]` — `group`: `stable`·`variable`·`tools`·`history`, `percentOfTotal` 은 0~100 |
| `totalTokens` | 섹션 합계 |
| `windowTokens` | 마지막으로 쓴 모델의 컨텍스트 창 크기 — `0` 은 모름 |
| `percentOfWindow` | `totalTokens` 가 창에서 차지하는 비율(0~100, `windowTokens` 가 0 이면 0) |

---

### `project.list`

등록된 프로젝트 목록과 현재 바인딩을 반환합니다.

```json
{ "type": "req", "id": "15", "method": "project.list" }
```
응답: `{ "projects": ["daily", "stocks"], "current": "daily", "archiveDir": "<보관 폴더>", "text": "…" }` — `current`는 `channelKey`(선택, 기본 `cli:default`)에 바인딩된 프로젝트이고 없으면 `null`입니다. `channelKey` 가 창 키(`cli:w-…`)면 그 창이 지금 보는 프로젝트입니다. `archiveDir`은 프로젝트를 지울 때 옮겨지는 보관 폴더의 실제 경로입니다(CLI 삭제 확인창이 보여 줌). `entries` 는 프로젝트별 한 줄입니다 — `name` · `current`(이 `channelKey` 가 바인딩된 프로젝트인지) · `description?` · `lastActiveAt?`(ISO 시각) · `scheduledJobs`(예약 건수) · `deletable` · `deleteRefusal?`(`deletable` 이 `false` 일 때 `in-use`: 이 요청이 쓰는 프로젝트 / `open-elsewhere`: 다른 CLI 창이 열어 둠). 모르는 필드는 무시하세요.

---

### `project.current`

채팅방(channelKey, 기본 `cli:default`)에 바인딩된 프로젝트와 sessionKey를 반환합니다.

응답: `{ "current": "daily", "sessionKey": "project:daily:cli:main", "text": "…" }` — 바인딩이 없으면 `current`·`sessionKey`가 `null`입니다.

---

### `project.use`

바인딩을 전환합니다. 응답의 `sessionKey`로 대화가 이어집니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `name` | ✅ | 전환할 프로젝트 이름 |
| `channelKey` | — | 채팅방 키 (기본 `cli:default`). CLI 바인딩 키만 받습니다 — 다른 채널(예: Telegram)의 키는 거부됩니다. 창 키로 전환하면 새 창이 열릴 프로젝트(`cli:default`)도 함께 바뀝니다 |

응답: `{ "ok": true, "current": "<name>", "sessionKey": "project:<name>:cli:main", "text": "…" }`

---

### `project.new`

프로젝트를 생성하고 즉시 바인딩합니다.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `name` | ✅ | 프로젝트 이름 (소문자·숫자, 사이에 `_` 하나, 최대 64자) |
| `channelKey` | — | 채팅방 키 (기본 `cli:default`). CLI 바인딩 키만 받습니다 |
| `tone` | — | 프로젝트 매니페스트의 어조 설정 |
| `purpose` | — | 하는 일 — `PROJECT.md`의 Identity로 들어갑니다. 없으면 비워 둡니다 |

```json
{ "type": "req", "id": "16", "method": "project.new",
  "params": { "name": "my_project" } }
// 응답: { "ok": true, "current": "my_project", "sessionKey": "project:my_project:cli:main", "text": "…", "kickoff": "…" }
```

생성 후 `channelKey`가 이 프로젝트에 **즉시 바인딩**되므로 별도 `project.use`가 필요 없습니다.
`kickoff`는 새 프로젝트의 첫 실행 메시지입니다 — 대화를 가진 클라이언트가 `sessionKey`로 `chat.send`해 에이전트가 설정 초안을 쓰게 합니다. 이 지시는 프로젝트 파일에 저장되지 않습니다.

---

### `project.delete`

프로젝트를 삭제합니다. 폴더는 지우지 않고 보관 위치로 옮깁니다.
`channelKey`가 지금 바인딩된 프로젝트와, 지금 연결된 다른 CLI 창이 열어 둔 프로젝트는 지울 수 없습니다 — 먼저 `project.use`로 옮기거나 그 창을 닫아야 하고,
없는 이름이거나 사용 중이면 오류로 답합니다. 그 프로젝트에서 run·사용자 예약·시스템 작업(증류 등)이 돌고 있을 때도 거절합니다 — 끝난 뒤 다시 부르세요.

| 필드 | 필수 | 설명 |
|------|:----:|------|
| `name` | ✅ | 삭제할 프로젝트 이름 |
| `confirmed` | ✅ | `true` — 사용자가 삭제를 확인했다는 표시. 없거나 다른 값이면 지울 수 있는 프로젝트도 지우지 않고 오류로 답합니다 |
| `channelKey` | — | 채팅방 키 (기본 `cli:default`) |

응답: `{ "ok": true, "deleted": "<name>", "archivedTo": "<보관 경로>", "text": "…" }` (`archivedTo`는 있을 때만)

`project.*`·`grants.*`·`bypass.*`의 성공 응답에는 사용자에게 그대로 보여 줄 수 있는 `text`(설정 언어의 문장)가 함께 옵니다.

---

### `structure.show` · `structure.apply` · `structure.reject` · `structure.undo` · `structure.rename`

주간 구조 점검의 대기 제안을 보고 적용·거절·되돌립니다 (`/structure` 명령의 RPC). 소유자의 CLI 세션 키만 받으며 프로젝트는 키에서 정해집니다. 응답은 모두 `{ "text": "…" }` 한 필드입니다.

| 메서드 | 파라미터 | 설명 |
|--------|----------|------|
| `structure.show` | `sessionKey` | 대기 중인 계획 표시 |
| `structure.apply` | `sessionKey`, `numbers`(선택, 번호 배열) | 확인한 계획 적용 — `numbers`를 주면 그 항목만 |
| `structure.reject` | `sessionKey` | 제안 거절 |
| `structure.undo` | `sessionKey` | 마지막 적용 되돌리기 |
| `structure.rename` | `sessionKey`, `number`(계획 번호), `to`(새 경로) | 적용 전에 그 이동의 목적지를 바꿈 — 아무것도 옮기지 않는다 |

---

### `browser.login` · `browser.clear` · `browser.history`

프로젝트 브라우저의 로그인 창을 띄우고, 로그인 상태를 지우고, 접속 기록을 봅니다 (`/browser` 명령의 RPC). `structure.*` 와 같이 소유자의 CLI 세션 키만 받으며 프로젝트는 키에서 정해집니다. 승인 창은 뜨지 않습니다.

| 메서드 | 파라미터 | 응답 |
|--------|----------|------|
| `browser.login` | `sessionKey`, `url`(비어 있지 않은 문자열) | `{ "host": "…", "text": "…" }` — 이 기계·사설망 주소는 `INVALID_REQUEST` |
| `browser.clear` | `sessionKey` | `{ "text": "…" }` |
| `browser.history` | `sessionKey` | `{ "text": "…" }` — 그 프로젝트의 접속 기록 최근 30줄, 새것부터 |

---

### `grants.list` · `grants.revoke`

프로젝트 밖 폴더 승인과 브라우저 사이트·웹 주소 승인(`/grants`)을 보고 해제합니다. 승인을 **만드는** 메서드는 없습니다 — 승인은 승인 창에서만 생깁니다.

| 메서드 | params | 응답 |
|--------|--------|------|
| `grants.list` | `sessionKey`(필수) | `{ "grants": [ … ], "text": "…" }` — 폴더 행은 `{ "n", "path", "mode", "scope", "applied", "reason"? }`(`applied: false` 이면 `reason` 이 `stale`·`sealed`), 사이트 행은 `{ "n", "kind": "browser", "site", "domain", "window", "scope", "press"?, "applied": true }`(`domain` 은 그 사이트 아래 모든 호스트를 승인했는지의 boolean, `press: true` 는 로그인한 창의 누르기를 이 세션 동안 묻지 않는 행 — 늘 `scope: "session"`·`window: "logged-in"`), 웹 주소 승인 행은 `{ "n", "kind": "web", "site", "domain", "scope", "applied": true }`(`web_fetch`·셸·예약에만 열리고 브라우저는 열지 않습니다). `scope`는 `persistent`(영구)·`session`(이 세션)이고 폴더 행 안에서 영구가 먼저 나옵니다. 사이트 행과 웹 주소 승인 행은 모든 폴더 행 뒤에 번호가 매겨집니다 |
| `grants.revoke` | `sessionKey`(필수), `n`(필수, 1부터 시작하는 양의 정수 — `grants.list`의 번호) | `{ "revoked": { … }, "text": "…" }` |

없는 번호이거나 저장에 실패하면 `INVALID_REQUEST`로 답합니다.

---

### `bypass.get` · `bypass.set`

세션의 bypass(밖 폴더 승인 건너뛰기, `/bypass`) 상태를 보고 바꿉니다.

| 메서드 | params | 응답 |
|--------|--------|------|
| `bypass.get` | `sessionKey`(필수) | `{ "on": true\|false, "text": "…" }` |
| `bypass.set` | `sessionKey`(필수), `on`(필수, boolean) | `{ "on": true\|false, "text": "…" }` |

켜는 쪽(`on: true`)은 서버가 직접 본 **CLI(WS) 세션 키**만 받습니다. Telegram 세션 키로는 켤 수 없고, 서버가 모르는 세션도 거부합니다.
허용되지 않으면 `FORBIDDEN` 또는 `INVALID_REQUEST`로 답합니다.

---

### `config.get`

현재 `sponge.config.json` 내용 전체를 반환합니다. **설정 파일에 API 키·봇 토큰이 남아 있으면 그대로** 나오므로 인증된(또는 loopback) 연결에서만 부르세요. `sponge setup`·`sponge secret` 으로 보관한 값은 설정 파일에 없으므로 여기에도 없습니다.
파일이 없거나 읽을 수 없으면 빈 객체 `{}`를 돌려줍니다.

```json
{ "type": "req", "id": "17", "method": "config.get" }
```

---

### `config.patch`

설정을 부분 수정하고 `sponge.config.json`에 영구 저장합니다. **`params` 자체가 수정할 내용**입니다(`patch` 같은 래퍼 필드는 없습니다).
병합은 **JSON Merge Patch(RFC 7396)** 규칙을 따릅니다.

- 값이 객체면 안쪽까지 병합합니다 — 넘긴 칸만 바뀌고 같은 객체의 다른 칸은 그대로 남습니다.
- 배열·문자열·숫자·불리언은 값 전체가 통째로 교체됩니다(배열 안 원소를 병합하지 않습니다).
- `null` 은 그 키를 지웁니다.
- 넘기지 않은 키는 그대로 남습니다.

아래 예는 `historyLimit` 를 30 으로 바꾸고, `agents` 아래 `defaults.model` 만 바꾸고(`agents.list` 는 그대로), `theme` 키를 지웁니다.
응답은 병합이 끝난 설정 전체입니다.

```json
{ "type": "req", "id": "18", "method": "config.patch",
  "params": { "historyLimit": 30, "agents": { "defaults": { "model": "my-model" } }, "theme": null } }
```

파일은 소유자만 읽고 쓸 수 있는 권한(0600)으로 저장됩니다. 설정 파일이 깨져 있으면(JSON 문법 오류) 덮어쓰지 않고 오류로 답합니다.

---

### `skills.status`

활성화 조건(필수 바이너리·환경변수)을 통과해 **로드된 스킬**의 목록을 반환합니다. 조건을 통과하지 못한 스킬은 목록에 나오지 않습니다.

```json
{ "type": "req", "id": "19", "method": "skills.status" }
// 응답: { "total": 1, "skills": [{ "name": "github", "description": "…", "source": "…", "eligible": true }] }
```

---

### `skills.bins`

로드된 스킬별로 아직 비어 있는 필수 바이너리·환경변수 목록을 반환합니다.

```json
{ "type": "req", "id": "20", "method": "skills.bins" }
// 응답: { "skills": [{ "name": "github", "missingBins": [], "missingEnvs": [] }] }
```

---

### `skill.list` · `skill.show` · `skill.approve` · `skill.delete` · `skill.trash` · `skill.restore`

스킬 **관리** 메서드 6종. 위의 `skills.status`/`skills.bins`가 활성 스킬 조회라면,
이쪽은 초안(`.pending/`)의 생성·검토·승격과 삭제 보관(`.trash/`)의 복구를 다룹니다.

이 그룹은 Gateway 조립에 `skillLoader`와 `skillDraftService`가 모두 주입됐을 때만 등록됩니다 —
없으면 호출 시 `unknown method`가 돌아옵니다.

모두 `sessionKey`를 받습니다 — 이 키가 가리키는 프로젝트의 스킬을 다룹니다. 생략하면 기본 프로젝트의 CLI 메인 세션으로 봅니다.
`list`·`trash`를 제외하면 `name`(또는 `restore`의 `entry`)도 필요합니다.

```json
{ "type": "req", "id": "21", "method": "skill.list", "params": { "sessionKey": "project:demo:cli:main" } }
// 응답: { "active": ["github"], "pending": ["deploy-check"],
//         "entries": [{ "name": "github", "tier": "active", "description": "..." },
//                     { "name": "deploy-check", "tier": "pending", "description": "..." }],
//         "needsReapproval": [], "approvalRecordNewer": false,
//         "catalog": [{ "name": "github", "description": "...", "source": "project" }, { "name": "web-access", "description": "...", "source": "bundled" }],
//         "unmet": [{ "name": "release-notes", "source": "user", "missingBins": ["gh"], "missingEnvs": [] }],
//         "builtin": [{ "name": "weather", "description": "...", "enabled": true, "missingBins": [], "missingEnvs": [] }] }
// catalog는 이 세션의 모델이 보는 스킬 전부입니다 — 프로젝트·공용(shared/skills)·내장 중 게이팅을 통과한 것,
// 같은 이름은 하나(프로젝트 층 우선). source 는 읽은 층(project·user=shared/skills·bundled)입니다.
// CLI의 /help 스킬 목록과 / 자동완성이 이것을 쓰고, /skills list·Telegram /skills 는 user·bundled 를 읽기 전용 줄로 덧붙입니다.
// 나머지 필드는 /skills 가 다루는(승인·삭제) 프로젝트 층만 담습니다.
// needsReapproval은 승인 기록에 이름이 없어 로드되지 않는(꺼진) 활성 폴더의 스킬 이름입니다.
// 승인(skill.approve)하면 빠집니다.
// approvalRecordNewer 는 더 새 sponge 가 쓴 승인 기록이면 true 입니다 — 그때 활성 스킬은 전부 꺼져 needsReapproval 에 들고,
// 승인·삭제·되돌리기는 거절됩니다. 목록은 /skills approve 를 권하지 않고 그 이유를 알립니다.
// unmet 은 필요한 실행 파일·환경 변수가 없어 catalog 에서 빠진 프로젝트·공용 스킬입니다(source: project·user). 내장은 builtin 에 있습니다.
// name 은 프로젝트 스킬이면 폴더 이름, 공용이면 스킬 이름이고, missingBins·missingEnvs 는 없는 것의 이름만 담습니다(값은 싣지 않음).
// builtin 은 상태와 무관하게 내장 스킬 전부입니다. enabled 는 소유자가 껐으면 false, missingBins·missingEnvs 는 없는
// 실행 파일·환경 변수의 이름(값은 싣지 않음), shadowedBy("project"·"user")는 같은 이름으로 대신 쓰이는 스킬의 층입니다.
// 그 스킬도 조건이 맞지 않아 쓰이지 않으면 함께: "shadowUnmet": { "missingBins": [], "missingEnvs": ["WEATHER_KEY"] }
// entries는 CLI 스킬 피커용. frontmatter를 못 읽는 항목도 description 없이 남는다 —
// 깨진 초안도 사용자가 show로 봐야 하기 때문. active/pending 배열은 텍스트 목록용으로 유지.
// list 호출마다 만료(TTL 7일)된 .pending 초안을 지연 스윕합니다 — 별도 정리 명령 불필요.

{ "type": "req", "id": "22", "method": "skill.show",
  "params": { "sessionKey": "...", "name": "deploy-check" } }
// 응답: { "name": "deploy-check", "content": "---\nname: deploy-check\n...", "tier": "pending" }
// tier: pending(초안) | active(활성) | user(공용)·bundled(내장). 마지막 둘은 목록에 보이는 스킬의 읽기 전용 원문입니다.
// 쓰이지 않는 내장 스킬(꺼짐·조건 미충족)이나 조건이 맞지 않는 프로젝트·공용 스킬(이때 enabled 는 true)이면 함께: "unused": { "enabled": false, "missingBins": [], "missingEnvs": [] }

{ "type": "req", "id": "23", "method": "skill.approve",
  "params": { "sessionKey": "...", "name": "deploy-check", "toUser": false } }
// 응답: { "skillName": "deploy-check" }
// toUser: true 면 project 활성화 직후 user 티어(~/.sponge/shared/skills/)로도 복사합니다 —
// 다른 프로젝트에서도 이 스킬을 쓰게 하려는 명시적 승격입니다. 이미 활성인 스킬에 toUser만
// 뒤늦게 적용하는 것도 가능합니다(초안 불필요). 응답에 userPromoted?: boolean,
// userPromotionError?: string이 추가로 실립니다 — project 승인과 user 승격은 독립적으로
// 실패할 수 있어(user 동명 충돌 등), user 승격이 실패해도 이 요청 자체는 실패로 보고되지
// 않습니다(project 승인은 이미 끝났으므로).

{ "type": "req", "id": "24", "method": "skill.delete",
  "params": { "sessionKey": "...", "name": "deploy-check" } }
// 응답: { "skillName": "deploy-check" }   — .trash 로 이동, 복구 가능

{ "type": "req", "id": "25", "method": "skill.trash", "params": { "sessionKey": "..." } }
// 응답: { "entries": ["deploy-check-2026-08-22T10-30-00-000Z"] }

{ "type": "req", "id": "26", "method": "skill.restore",
  "params": { "sessionKey": "...", "entry": "deploy-check-2026-08-22T10-30-00-000Z" } }
// 응답: { "skillName": "deploy-check" }
// active에 동명 스킬이 이미 있으면(삭제 이후 같은 이름으로 재생성된 경우) 거부합니다 —
// 조용한 덮어쓰기를 하지 않습니다.
```

`skill.approve`는 **초안이 활성 스킬이 되는 유일한 경로**입니다. 승인 시점에 본문이
인젝션 스캔을 통과해야 하며, 이는 스킬 로더가 쓰는 것과 같은 검사입니다. `toUser` 승격은
project 승인과 별개로 **다시 스캔**합니다 — 노출 범위가 프로젝트 1개에서 전체로 넓어지는
지점에서 검사를 건너뛸 이유가 없습니다.
모델이 쓰는 `skill_create`·`skill_update` 도구는 `.pending/`에만 쓸 수 있고,
로더가 점 접두 디렉토리를 스캔하지 않으므로 승인 없는 초안은 카탈로그에 진입할 수 없습니다.

#### `skill.setEnabled`

내장 스킬 하나를 켜거나 끕니다. 설정 파일의 `skills.disabled` 에 저장되고, 재시작 없이 다음 턴부터 모든 프로젝트에 적용됩니다.

```json
{ "type": "req", "id": "28", "method": "skill.setEnabled",
  "params": { "sessionKey": "...", "name": "weather", "enabled": false } }
// 응답: { "name": "weather", "description": "...", "enabled": false, "missingBins": [], "missingEnvs": [], "changed": true }
// skill.list 의 builtin 항목과 같은 모양에 changed 가 붙습니다 — 이미 그 상태였으면 false 입니다.
// enabled 는 불리언이어야 하고, 내장 스킬이 아닌 이름은 거부합니다. 설정 파일이 파손됐거나 더 새 sponge 가 쓴 것이면
// 저장하지 않고 오류를 냅니다.
```

삭제·복구에 대응하는 **도구는 모델에게 제공하지 않습니다** — 둘 다 이 RPC(사람의
`/skills delete`·`/skills restore`) 전용입니다.

---

### `health`

시스템 상태를 반환합니다 — 가동 시간(초, `uptime`), Node 버전(`nodeVersion`), 메모리 MB(`memoryMb`), 저장된 세션 수(`activeSessions` — 이름과 달리 지금 도는 세션이 아니라 모든 프로젝트에 저장된 세션 합계), 등록된 provider 이름(`registeredProviders`), 세션 줄(레인) 상태(`lanes`), 로그 파일 쓰기 실패 횟수(`logWriteErrors`), 채널별 수신 연결 상태(`channels`).

```json
{ "type": "req", "id": "27", "method": "health" }

// 응답 payload: { "uptime": 120, "nodeVersion": "v22.12.0", "memoryMb": 180,
//                 "activeSessions": 1, "registeredProviders": ["anthropic"],
//                 "lanes": { "running": 1, "queued": 2, "maxQueued": 2 } }
```

`lanes` 는 세션마다 하나씩 있는 실행 줄(한 세션의 턴은 한 번에 하나만 돌고 나머지는 차례를 기다린다)의 **수만** 담습니다 — 어느 세션인지(세션 키)는 싣지 않습니다.

| 필드 | 설명 |
|------|------|
| `lanes.running` | 지금 턴을 실행 중인 세션 수 |
| `lanes.queued` | 모든 세션에서 차례를 기다리는 작업 합계(실행 중인 것은 세지 않음) |
| `lanes.maxQueued` | 한 세션에서 기다리는 작업의 최댓값 — `running` 이 그대로인데 이 값이 계속 늘면 한 세션의 턴이 끝나지 않고 뒤 메시지가 쌓이는 중입니다 |

`logWriteErrors` 는 Gateway 가 뜬 뒤 자기 로그 파일(`gateway.log`)에 쓰다 실패한 횟수입니다. 로그 쓰기 실패는 실행을 멈추지 않고 넘어가므로, 디스크가 차거나 권한이 막혀 로그가 더 이상 늘지 않아도 이 숫자만이 알려 줍니다. 로그 sink 가 파일이 아닌 Gateway(테스트 조립)이면 빠집니다.

`channels` 는 수신 연결 상태를 보고하는 채널만 이름을 키로 담습니다(현재 Telegram). 보고하는 채널이 없으면 빈 객체 `{}` 입니다.

```json
// "channels": { "telegram": { "polling": "restarting", "restarts": 2, "lastError": "409: Conflict" } }
```

| 필드 | 설명 |
|------|------|
| `channels.<이름>.polling` | `starting`(시작 중) · `running`(수신 중) · `restarting`(실패 뒤 간격을 늘려 다시 시작하는 중) · `failed`(재시작 상한을 넘겨 포기 — 사람이 봐야 함) · `stopped`(정상 종료) |
| `channels.<이름>.restarts` | 지금까지 다시 시작한 횟수 |
| `channels.<이름>.lastError` | 마지막 실패 메시지(있을 때만) |

---

### `status`

시스템 상태 요약을 반환합니다 (uptime 초, 저장된 세션 수(`activeSessions` — `health`와 같은 값), 기본 모델, pid, 상주 사유).

```json
{ "type": "req", "id": "28", "method": "status" }
```

```json
{ "type": "res", "id": "28", "ok": true,
  "payload": { "ok": true, "uptime": 120, "activeSessions": 0, "defaultModel": "claude-sonnet-5",
               "pid": 4321, "keepAlive": [ { "kind": "cron", "jobs": 2 } ] } }
```

| 필드 | 설명 |
|------|------|
| `pid` | Gateway 프로세스 ID |
| `keepAlive` | 마지막 CLI 연결이 끊긴 뒤에도 Gateway가 살아 있는 사유 배열. 빈 배열이면 연결이 끊기는 순간 스스로 종료합니다 |
| `build` | 선택 필드: Gateway 의 빌드 식별(`hello-ok` 의 `server.version` 과 같은 값). 배포판은 패키지 버전, 소스 체크아웃은 버전·실행되는 파일(코드·런타임 자원·가이드 문서·의존 선언)을 마지막으로 바꾼 커밋에 그 파일들의 커밋하지 않은 수정의 지문까지 담습니다. 그 파일들을 바꾸지 않은 커밋만 받아서는 값이 달라지지 않습니다. `sponge chat` 등은 자기 식별과 다르면 다른 빌드의 Gateway 로 보고, 한가하면 지금 빌드로 다시 시작합니다. 자기 식별을 읽지 못한 Gateway 는 싣지 않으며, 이 필드가 없으면 빌드를 비교하지 않고 프로토콜 번호로만 가립니다 |
| `activity` | 선택 필드: 교체하면 끊길 것 — 끝나지 않은 run 수(`activeRuns`)와 붙어 있는 인증된 연결 수(`clients` — `mode: "probe"` 연결은 세지 않으므로 `sponge gateway status` 같은 probe 조회는 자기를 세지 않고, 일반 연결이 부르면 자기도 셉니다). [프로토콜 불일치](#자주-보는-에러-프레임) 오류의 `activity` 와 같은 모양입니다 |
| `systemJobs` | sponge 가 스스로 하는 작업의 상태 — (작업, 프로젝트)마다 한 항목: `job` · `projectId`(전역 작업은 없음) · `running` · `lastRunAt`(마지막 성공) · `lastResult`(`outcome`·`at`·`reason`) · `consecutiveFailures` · `nextRunAt`. `sponge gateway status` 의 시스템 작업 줄이 이것을 작업당 한 줄로 묶습니다 |
| `logWriteErrors` | `health` 의 같은 이름 필드와 같은 값. 0 보다 크면 `sponge gateway status` 가 경고 줄과 로그 경로를 보여 줍니다 |
| `channels` | `health` 의 같은 이름 필드와 같은 값. 채널의 `polling` 이 `restarting`·`failed` 이면 `sponge gateway status` 와 `sponge chat` 접속 안내가 경고 한 줄을 보여 줍니다 |
| `projectRegistryUnreadable` | 프로젝트 목록 파일(`state/projects.json`)을 읽지 못할 때만 실리는 선택 필드(값은 항상 `true`). 이때는 모든 프로젝트의 증류·보존 정리·놓친 알림 보관이 멈춰 있습니다. `sponge gateway status` 가 경고 줄과 파일 경로를 보여 줍니다. 읽히면 필드가 없습니다 |
| `newerFormatFiles` | 선택 필드: 형식 때문에 읽기 전용으로 두는 파일이 하나라도 있을 때만 실리는 목록(설정 파일이 맨 앞). 부를 때마다 새로 확인합니다. 항목은 `path`(파일 경로) · `kind`(`version` 더 새 판 · `fields` 이 버전이 모르는 칸 · `older` 옮기지 못한 옛 판) · `consequence`(선택 — `project_skills_off`: 그 프로젝트의 스킬이 전부 꺼져 있음). `sponge gateway status` 와 `sponge chat` 접속 안내가 Gateway 기동 알림과 같은 문장으로 보여 줍니다. 없으면 필드가 없습니다 |
| `transcriptWriteErrors` | 선택 필드(1 이상의 정수): Gateway 가 뜬 뒤 디스크에 쓰지 못한 대화 기록 줄 수. 쓰기 실패는 실행을 멈추지 않고 넘어가므로, 디스크가 차거나 권한이 막혀 기록이 사라지고 있다는 것을 이 숫자만이 알려 줍니다. `sponge gateway status` 와 `sponge chat` 이 경고 줄과 로그 경로를 보여 줍니다 — 어느 파일인지는 로그에 있습니다. 잃은 것이 없으면 필드가 없습니다 |
| `sessionStoreWriteErrors` | 선택 필드(1 이상의 정수): 뜬 뒤 실패한 세션 파일(대화 목록·좌석) 쓰기 수 — 깨진 파일을 옆으로 옮기지 못해 거부된 쓰기도 셉니다. 그 변경은 메모리에만 있어 재시작하면 사라집니다. 표시는 `transcriptWriteErrors` 와 같고, 실패가 없으면 필드가 없습니다 |
| `profileStoreWriteErrors` | 선택 필드(1 이상의 정수): 뜬 뒤 실패한 모델 프로필 상태(`profiles.json` — 모델마다 오류 횟수·쿨다운) 쓰기 수 — 읽을 수 없는 파일이라 거부된 쓰기도 셉니다. 그 상태는 메모리에만 있어 재시작하면 사라집니다. 표시는 `transcriptWriteErrors` 와 같고, 실패가 없으면 필드가 없습니다 |
| `notices` | 선택 필드(1개 이상의 `{ "id", "text" }` 목록): Gateway 가 알리는 건강 문제를 `sponge gateway status` 가 그리는 문장 그대로 담습니다 — 읽지 못한 저장소·더 새 형식의 파일·디스크에 쓰지 못한 기록 등. 클라이언트는 이 목록이 있으면 위의 개별 필드를 하나씩 읽지 않고 이 줄들을 보이면 됩니다. 개별 필드도 함께 실립니다. 문제가 없으면 필드가 없습니다 |

`keepAlive` 항목의 `kind`: `service`(상시 모드 — 서비스가 띄운 Gateway) · `telegram`(Telegram 채널 동작 중) · `cron`(`jobs`: 사용자 예약 건수) · `run`(`runs`: 실행 중인 작업 수) · `maintenance`(`jobs`: 진행 중인 시스템 작업 수 — 증류·구조 점검 등). `defaultModel`은 기본 모델이 없거나, 모델 목록 조회가 실패하거나 1초 안에 끝나지 않아 알 수 없으면 빠집니다.
시스템 작업 한 번이 시작하고 끝날 때 서버는 연결된 모든 클라이언트에 `systemJobActivity` 이벤트를 보냅니다 — `payload`: `job` · `projectId`(전역 작업은 없음) · `status`(`started`·`finished`). 사용자 예약의 `cronActivity` 와는 다른 이벤트입니다. CLI 상태바는 자기 프로젝트와 전역 작업만 표시합니다.

사용자 예약은 `cronActivity` 이벤트로 알립니다 — 연결된 모든 클라이언트에 보내며 `payload`: `jobId` · `name` · `projectId`(예약을 등록한 프로젝트) · `status`(`running`·`idle`) · `nextRunAtMs`(`idle`일 때 다음 회차, 없으면 예정된 회차가 없음). `running`은 실행이 접수될 때, `idle`은 **그 실행이 실제로 끝났을 때** 나갑니다(세션이 바빠 건너뛰었거나 접수가 실패하면 바로 `idle`). 예약을 등록·복원하면 `nextRunAtMs`를 단 `idle`, 지우면 `nextRunAtMs` 없는 `idle`이 나갑니다. CLI 상태바는 자기 프로젝트 예약만 예약별로 들고, 하나라도 실행 중이면 `⟳ 예약 실행 중`, 아니면 10분 안 가장 이른 회차를 `⟳ 예약 Nm`으로 보입니다. `projectId`가 없는 이벤트(예약을 등록한 프로젝트를 알 수 없는 경우)는 어느 프로젝트 창에서나 보입니다.

---

## 에러 코드

| 코드 | 설명 |
|------|------|
| `INVALID_REQUEST` | 파라미터 검증 실패, 지원하지 않는 채널, 알 수 없는 메서드 |
| `UNAVAILABLE` | 서버 내부 오류, 에이전트 실행 실패 |
| `FORBIDDEN` | 인증되지 않은 연결의 메서드 호출, 또는 소유자 명령이 대상을 거부한 경우 — `bypass.set`(`on: true`)·`structure.*`·`browser.*`를 CLI 세션이 아닌 키에, `project.use`·`project.new`를 CLI가 아닌 `channelKey`에 쓸 때 |
| `CONFIG_WRITE_REFUSED` | 설정 파일 자체 때문에 저장을 거부한 경우(더 새 sponge 가 쓴 파일·깨진 파일) — `model.set`. `message` 는 설정 언어의 사유 문장으로, 화면에 그대로 보여도 됩니다 |

### 자주 보는 에러 프레임

아래 예시는 `type`·`id` 를 생략한 축약형입니다 — 실제 프레임은 `{ "type": "res", "id": "<요청 ID>", "ok": false, "error": … }` 입니다.

**핸드셰이크 실패** — 연결 후 첫 요청이 `connect`가 아닌 경우:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "invalid handshake: first request must be connect" } }
```

**프로토콜 불일치** — `connect`의 `minProtocol`~`maxProtocol` 범위에 서버의 프로토콜이 없는 경우. 연결은 닫힙니다:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "protocol mismatch",
  "details": { "expectedProtocol": 47, "activity": { "activeRuns": 0, "clients": 0 } } } }
```
`expectedProtocol`은 서버의 프로토콜 번호입니다. `activity`는 선택 필드로, 서버가 끝나지 않은 run 수(`activeRuns`)와 이 연결을 뺀 다른 연결 수(`clients`)를 알려 줍니다 — 거부된 연결은 `status`를 부를 수 없으니 교체해도 안전한지 판단하는 값입니다. 이 오류의 모양은 프로토콜 번호와 무관하게 고정이며, `activity`는 인증되지 않은 연결(토큰이 맞지 않는 원격 연결)에는 오지 않습니다.

**알 수 없는 메서드** — 등록되지 않은(또는 조립에서 빠진) 메서드를 호출한 경우:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "unknown method: foo" } }
```
지원 메서드 목록은 `hello-ok` payload의 `features.methods`에서 확인한다 — 등록된 메서드는 모두 광고된다.

**채널 미가용** — `send`에서 등록되지 않은 채널을 지정한 경우:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "channel \"telegram\" not available" } }
```
