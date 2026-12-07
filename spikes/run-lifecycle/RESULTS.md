# WP0: 기준 결과와 숨긴 턴 스파이크

## 1. 기준 e2e

명령(워크트리의 `node_modules` 링크를 쓴다. `npm ci` 대신):

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
E2E_WORK_ROOT=<짧은 작업 루트> E2E_KEEP=1 npm run e2e:all -- --port-offset 1000
```

`E2E_KEEP=1`은 초록 스위트도 작업 폴더를 남겨 `runs.jsonl`을 읽기 위한 것이다. 결과: **41개 중 34개 통과, 7개 실패**, 스위트 시간 2020.1s, 벽시계 1164.5s. 실패한 스위트는 모두 `--alone` 재시도에서도 같은 결과였다(`auto`만 병렬 실행에서 실패했다가 단독에서 통과).

| 스위트 | 결과 | 시간 |
|---|---|---|
| `tui` | pass | 234.7s |
| `late-async-item` | pass | 54.5s |
| `late-permit-unplanned` | pass | 47.3s |
| `implementer-team` | FAIL | 49.4s |
| `same-turn-reopen` | pass | 26.7s |
| `spend-close` | pass | 26.3s |
| `planless-auto` | pass | 23.2s |
| `wiring-limits` | FAIL | 17.2s |
| `handle-collision` | pass | 28.6s |
| `read-batch` | pass | 16.8s |
| `citation-aliases` | pass | 11.5s |
| `host-facts` | pass | 165.6s |
| `run` | FAIL | 136.1s |
| `follow-up-job-snapshot` | pass | 128.1s |
| `director-edit` | pass | 118.0s |
| `acceptance` | pass | 48.2s |
| `admission` | pass | 92.0s |
| `follow-up-ledger` | pass | 77.7s |
| `hardening-writers` | FAIL | 120.9s |
| `auto` | pass (alone) | 73.5s |
| `session-scope` | pass | 25.0s |
| `decisions` | pass | 22.1s |
| `isolation` | pass | 22.8s |
| `integration-pin` | FAIL | 4.0s |
| `integration` | FAIL | 7.5s |
| `hardening-pins` | pass | 27.7s |
| `read-shell` | pass | 23.1s |
| `wait-evidence` | pass | 9.5s |
| `result-direction` | pass | 27.1s |
| `proof-channel` | pass | 15.3s |
| `rework` | pass | 36.7s |
| `unplanned` | pass | 17.8s |
| `plan-mode` | pass | 14.7s |
| `hub-intervention` | FAIL | 157.7s |
| `checkpoint-resume` | pass | 14.6s |
| `continue` | pass | 13.6s |
| `early-start` | pass | 9.8s |
| `director-reads` | pass | 11.8s |
| `plugin-layout` | pass | 8.0s |
| `worker-authority` | pass | 14.0s |
| `worker-authority-unauth` | pass | 40.9s |

알려진 환경 실패 다섯은 그대로 재현됐다: `integration-pin`(0.32.2 고정값 대 0.35.2), `integration`(19.2.1 게이트), `hardening-writers`(팀 설정 대화상자), `hub-intervention`(모델 변경 뒤 재전송 작업 없음), `run`(oversized session history 1건).

이번 실행에서 그 목록에 없던 실패가 둘 더 나왔다. 둘 다 단독 재시도에서도 같았고, 실행 기록이 `no-progress`를 보인다.

- `implementer-team`: `turns=3` `no-progress` 두 건과 `unreviewed`·`no-declared-results` 실행. 격리 레인 결과가 확정되기 전에 실행이 닫혀 "결과가 확정되기 전에 실행이 종료되었습니다"로 남는다.
- `wiring-limits`: `turns=3` `no-progress` 여러 건. capture-unknown·취소된 시도의 신원 확인 단언이 같은 이유로 실패한다.

`auto`는 병렬 실행에서만 실패했고(`no-progress` 실행 4건) 단독에서는 통과했다. 이 셋은 조정자 기준표의 "기준부터 실패" 다섯과 구분해 적는다.

## 2. 실행별 기록

`scripts/e2e/harness.ts`가 스위트 작업 폴더의 `<work>/runs.jsonl`에 실행마다 한 줄씩 남긴다.

```json
{"runId":"run-…","status":"stopped","endReason":"no-progress","turns":3}
```

`StormFiles.finishedRun`이 기다린 실행은 그 자리에서, 스위트 종료(`Suite.finish`)의 전수 조사가 나머지를 쓴다. 아래 수치는 초기 실행과 `--alone` 재시도를 합친 것이다(총 226 실행, 37개 스위트가 기록을 남겼다).

### `no-progress`·`interrupted`로 끝난 실행

| 스위트 | `no-progress` | `interrupted` |
|---|---:|---:|
| `acceptance` | 1 | 0 |
| `admission` | 6 | 0 |
| `auto` | 8 | 0 |
| `citation-aliases` | 1 | 0 |
| `director-edit` | 0 | 3 |
| `director-reads` | 1 | 0 |
| `handle-collision` | 3 | 0 |
| `hub-intervention` | 4 | 0 |
| `implementer-team` | 4 | 0 |
| `isolation` | 2 | 0 |
| `late-async-item` | 0 | 1 |
| `planless-auto` | 0 | 1 |
| `run` | 16 | 0 |
| `tui` | 1 | 1 |
| `wiring-limits` | 6 | 0 |
| `worker-authority-unauth` | 1 | 0 |

### `turns >= 2`인 채 `unreviewed`·`no-declared-results`로 끝난 실행

| 스위트 | runId | 사유 | turns |
|---|---|---|---|
| `handle-collision` | `run-20261207-081636-0aodbsu34noo1` | `unreviewed` | 3 |
| `implementer-team` | `run-20261207-081539-1vuhaebhi13e1` | `unreviewed` | 3 |
| `implementer-team` | `run-20261207-082534-2z4itgaewxbhv` | `unreviewed` | 3 |
| `late-permit-unplanned` | `run-20261207-081516-084q2ytd5ob2n` | `unreviewed` | 3 |
| `planless-auto` | `run-20261207-081609-1s17h1rb4zgfg` | `unreviewed` | 3 |

`no-declared-results` 실행은 넷이었지만 모두 `turns=1`이었다. 위 다섯은 10.2절의 "확인"에서 `no-progress`·`interrupted`가 아닌 새 사유로 걸리는 각본이다. `implementer-team`은 두 시도 모두에서 같은 실행을 남겼다.

## 3. 숨긴 턴 스파이크

```sh
node_modules/.bin/bun spikes/run-lifecycle/hidden-turn.ts
```

`plugin/`을 프로필에 링크하고 RPC 세션에서 `fake-llm.ts`로 돌린다. 포트 18559, 프로필·작업 폴더는 `storm-hidden-turn`/`/tmp/storm-hidden-turn`이며 지우고 다시 만든다. `HT_WORK`·`HT_PORT`·`OMP_BIN`으로 바꿀 수 있다. 원자료는 `/tmp/storm-hidden-turn/{llm,ext,results}.jsonl`에 남는다. `cacheControlFormat: "anthropic"`인 모델을 써서 캐시 지점을 실제로 관찰한다.

| # | 물음 | 결과 | 근거 |
|---|---|---|---|
| 1 | 유휴에서 보낸 `display:false` + `nextTurn` + `triggerTurn`이 턴을 여는가 | **참** | 보낸 뒤 `agent_start`→`turn_start`→`message_*`→`turn_end`→`agent_end`가 왔고 가짜 모델이 `hidden-ack`으로 답했다 |
| 2 | 그 턴의 시스템 프롬프트가 직전 준비된 턴과 같은가 | **조건부 참** | 도구 목록이 그대로면 시스템 파트가 같고 `HT-SYSTEM-BLOCK`이 남는다. 턴 사이에 `setActiveTools(["read"])`를 부르면 같지 않고 블록도 사라진다(활성 도구 `["read","report_issue"]`) |
| 3 | 가짜 모델이 그 글을 마지막 사용자 차례로 받는가 | **참** | 요청의 마지막 메시지가 `role=user`, 본문이 보낸 글 그대로다. 스트리밍 경로에서도 같다 |
| 4 | 표시되는 프레임으로 나오지 않고 세션 기록에는 남는가 | **참** | RPC에 `message_start`/`message_end` 두 프레임이 오지만 `message_end`의 `display`는 `false`이고 `display=true` 프레임은 0이다. 세션 파일에는 `custom_message` 1건(`display:false`)이 남는다 |
| 5 | `before_agent_start`가 유휴 경로에서는 오지 않고, 스트리밍 중에 보낸 경우에는 그 글을 프롬프트로 받는가 | **참** | 유휴 숨긴 턴의 `before_agent_start` 증가 0. `tool_call` 중에 보낸 경우에는 `promptHead`가 그 글이고, 그 턴의 요청도 그 글을 마지막 사용자 차례로 받는다 |
| 6 | 요청 끝에 붙인 저장되지 않는 `developer` 메시지를 둘째 요청이 캐시로 읽는가 | **부분** | 두 요청 모두 캐시 지점이 마지막 메시지였다. 둘째 요청은 3개 중 2개 메시지, 3221 중 3205 토큰을 읽었다. 즉 붙임 앞의 접두는 읽고, 16토큰짜리 붙임 자체는 읽지 못한다 |

### 6.5절 결정에 주는 것

- **2번(시스템 프롬프트).** 도구 목록이 바뀌지 않는 유휴 숨긴 턴에서는 직전 준비 턴의 시스템 프롬프트가 그대로 남는다. `setActiveTools`가 턴 사이에 돌면 호스트가 기본 프롬프트를 다시 적용해 `before_agent_start`가 덧붙인 블록이 빠진다. G1–G4는 훅 거절이 지키므로 잃는 것은 안내 문구와 그 턴의 프롬프트 캐시다. `HIDDEN_ROUNDS`를 참으로 두려면 턴 사이에 도구 목록을 바꾸지 않는다는 조건을 함께 두거나, 이 경우를 감수할지 조정자가 정한다.
- **3번(마지막 사용자 차례).** 참이므로 `WP14a`·`WP14b`가 TUI 각본의 단계 조건을 바꿀 필요가 없다.
- **6번(붙임의 캐시).** 캐시 지점이 마지막 메시지에 놓이므로 붙임 자체는 그 턴의 다음 요청이 읽지 못한다. 붙임을 턴의 첫 요청과 블록이 낡은 요청에만 보내는 쪽으로 줄일지는 `WP10`이 정한다.
