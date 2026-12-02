# OMP Storm 작업 모델 재설계 (v2)

이 문서는 OMP Storm(호스트 `omp` 19.2.1 기준)의 작업 단위를 레인·시도 중심에서 **결과(`Task`)와 배정(`Dispatch`: `Attempt` / `Activity`) 중심**으로 재설계한다. 기존 `docs/design.md`가 정의한 네 가지 안전 보장(G1–G4)과 증거 기반 수용 원칙은 그대로 유지하고, 감독 직접 편집과 보조 작업(검증·커밋·푸시)이 섞일 때 드러나는 역할 추측 묶기·시도 직전 기준선·실패 및 미정산 시도의 이전 판정 덮어쓰기 문제를 제거한다.

---

## 1. 목표와 비목표

### 1.1 왜 바꾸는가

파일 1개를 고치는 공식 결과 1건(`kind: "change"`)과 구현 레인 1개·리뷰 레인 1개만 있는 단순한 계획에서도, 감독이 대상 파일을 직접 편집한 뒤 검증·커밋·푸시 같은 보조 작업을 워커에게 맡기면 불필요한 재스폰과 수용 번복 위험이 연쇄적으로 발생한다. 코드에서 확인한 직접 원인은 세 가지다.

1. **역할로 추측한 레인 묶기**: `src/runtime/lanes.ts:509-561`의 `resolveTaskLanes`(특히 `:545-554`)와 레거시 `plannedTaskLanes`(`:374-438`, 특히 `:409-415`), 후속 지시 경로인 `src/extension.ts:4701-4708`은 항목 이름이 어떤 계획 레인과도 맞지 않아도 그 역할의 비정형 레인이 하나뿐이면 자동으로 그 레인에 묶는다. 커밋·푸시·읽기 검증 같은 보조 배정이 공식 결과의 새 시도가 된다.
2. **시도 직전 기준선(`ResultBaseline`) 비교**: `src/runtime/controller.ts:2338-2346`(`prepareAttempt` 내부)이 매 시도가 열릴 때마다 `captureSharedBaseline`(`src/runtime/result-evidence.ts:576-649`)을 찍고, `evaluateChange`(`src/runtime/result-evidence.ts:752-903`)가 그 시도 직전 기준선과만 비교한다. 실행 시작 전 더티 파일을 배제하려는 T01 규칙(`src/runtime/result-evidence.ts:11-17`)이 시도 경계에 걸려 있어, 실행 시작 **뒤** 감독이나 앞선 시도가 이미 만든 정당한 변경까지 "이번 시도에서 바뀐 내용이 없다"며 `unmet`으로 떨어진다.
3. **후속 실패·미정산 시도에 의한 이전 판정 덮어쓰기**: 무변경 정상 완료는 `#applyEvaluated`(`src/runtime/controller.ts:3529-3545`)가 이미 기존 `accepted`·`reviewable`을 보존하고, 캡처 불능 정산인 `#applyUnusableAttempt`(`:3641-3684`)도 `:3666-3667`에서 `accepted`는 유지한다(`reviewable`만 `unmet`으로 강등). 그러나 (a) 시도가 실패·취소·스키마 오류로 끝날 때 부르는 `#applyBlockedAttempt`(`:3592-3638`)와 (b) 실행 종료나 미전달 종료 시 열린 시도를 닫는 `#closePendingAttempts` / `#reopenRows`(`:6008-6052`)는 디스크의 파일 내용이 그대로여도 기존 `accepted`·`reviewable` 행을 무조건 `unmet`으로 덮어쓰고 `contentVersion`·`reviewTree`·`proof`를 지운다. 여기에 시도 순서 번호 `PreparedAttempt.epoch`(`src/runtime/controller.ts:495`)와 레인 단위 순서 울타리 `laneAttempt`(`:1056`, `:2376`, `:2526`)가 레인 전체를 한 덩어리로 선점한다.

### 1.2 목표

- **Task와 Dispatch의 분리**: 해야 할 일과 완료 기준(`Task` = `RunResult`)을 워커 한 차례 실행 배정(`Dispatch`)과 분리한다. 계획 레인(`PlanLane`)은 완료 단위가 아니라 배치·권한·쓰기 예약 템플릿이 된다.
- **명시적 결과 지명(`Attempt`)과 보조 활동(`Activity`) 분리**: 배정이 결과 보유 계획 레인 이름 또는 결과 ID를 명시적으로 지명할 때만 `Attempt`가 되고, 지명하지 않은 배정은 결과 판정에 영향을 주지 않는 `Activity`로 기록한다.
- **실행 시작·계획 선언 기준선 대비 현재 상태 판정**: 공유 파일 변경(`change`)과 공유 산출물(`artifact`)은 시도 직전이 아니라 **실행 시작(또는 계획 선언) 기준선(`runBaseline`)** 대비 현재 트리 바이트와 독립 리뷰로 판정한다. 실행 전부터 있던 내용은 계속 불인정한다(T01 유지). 감독의 직접 경로 편집도 그 메시지의 턴이 끝날 때 관측되어 필수 검사·독립 리뷰를 거쳐 수용에 이른다.
- **내용 버전(`contentVersion`) 및 트리 결속(`reviewTree`) 기준 취소**: 이미 `reviewable` 또는 `accepted`인 결과는 대상 내용 변경, 리뷰 귀속 트리 이탈, 소비한 선행 입력 버전 변경 등 실제 근거가 변했을 때만 다시 열린다. 새 배정의 시작·실패·중단만으로 수용이 뒤집히지 않는다.
- **후속 지시 기본 경로와 비거절 기록**: 같은 결과의 보완은 살아 있는 워커에 `write agent://<id>`로 이어 가는 것을 기본으로 안내하되, 새 워커 스폰(교체)은 거절하지 않고 기록·알림으로 남긴다.
- **침묵과 정산의 구분**: 무응답·유휴 추정은 종료 증거가 아니며, 호스트의 종결 봉투와 실행 작업 소멸이 확인될 때만 배정을 정산한다.

### 1.3 비목표 (바꾸지 않는 것)

- **G1–G4 불변**: `docs/design.md:7-28`의 G1(쓰기 순서와 범위), G2(승인된 팀과 모델), G3(예산과 한도), G4(세션과 파일 소유권)는 어느 하나도 완화하지 않는다.
- **기록·수용 불변식 유지**: "평가를 거치지 않은 결과는 수용으로 적히지 않는다"(`docs/design.md:20-26`)와 워커 제출·Storm 수용의 분리는 그대로 둔다.
- **새 거절 추가 금지**: G1–G4 중 되돌릴 수 없는 손실을 지목하지 못하는 새 거절은 두지 않는다. 특히 이전에 검토했다가 폐기한 "같은 레인 재스폰은 근거 없으면 거절", 역할 불일치 이름 거절, 계획 교차 이름 거절은 채택하지 않는다.
- **모델별 규칙·수준 스위치·자체 스케줄러 금지**: 모델 이름이나 크기에 따라 달라지는 분기, 엄격도 스위치, `omp` 바깥의 자체 작업 큐·스케줄러를 두지 않는다. 워커 실행은 계속 `omp`가 소유한다.
- **사용자 표면 고정**: `/storm` 명령, `storm` 도구의 최상위 액션 집합(`src/tool/storm-tool.ts:88`), TUI 오버레이·마무리 카드 화면 구성을 늘리지 않는다.
- **호스트 능력 가장 금지**: `omp` 19.2.1이 제공하지 않는 별도 `worker_done` IPC 채널이나 동기 질문 대기 프로토콜을 흉내 내지 않고, 호스트가 실제로 주는 수단(`yield`, 최종 응답 봉투, `[storm:계약]`)과 그 한계를 명시해 쓴다.
- **저장 기록 호환성 유지**: 기존 `schema: "storm.run/v1"` 실행 JSON은 마이그레이션 없이 계속 읽힌다.

---

## 2. 개념 모델: Task · Dispatch · Attempt · Activity

### 2.1 네 개념의 정의와 관계

| 개념 | 대응 코드·영속 구조 | 정의 | 판정·예산·권한에서의 위치 |
|---|---|---|---|
| **Task** (결과) | `RunResult` (`src/types.ts:893-941`), 계약 원본은 `PlanLaneResult` (`src/types.ts:1225-1244`) | 실행이 달성하고 증명해야 하는 공식 결과 단위(`id`, `kind`, `criterion`, `path?`, `contains?`, `check?`) | 완료 판정과 수용(`accepted`)의 단위. 결과가 선언된 레인은 소속 `Task`가 닫혀야 완료된다 |
| **PlanLane** (레인) | `PlanLane` (`src/types.ts:1259-1282`) | 역할(`role`), 파일 범위(`files`), 격리 사유(`isolationReason`), 선행 의존(`dependsOn`), 정형 작업(`job`)을 묶은 **배치·권한·쓰기 예약 템플릿** | 결과를 담는 선언 그릇이자 쓰기 예약(`lane:<name>`)·동시 중복 방지(`lane-busy`)의 단위 |
| **Dispatch** (배정) | 런타임 생애주기 공통 단위(`Attempt`는 `RunRecord.dispatches` + `spawns`, `Activity`는 `RunRecord.spawns` + `unplanned`) | 워커에게 실행 권한을 열어 한 차례 턴을 수행하게 하는 최소 실행 단위(`task` 스폰 항목 1건, 작업성 `write agent://<id>` 1건, 허브 사용자 입력 턴 1건) | 모든 `Dispatch`는 G1–G4 검사와 비용 합산을 거치며, 호스트 종결 신호 전까지 침묵만으로 닫히지 않는다 |
| **Attempt** (시도) | `Dispatch` 중 `targetResults.length > 0` (`RunRecord.dispatches`에 이력 기록) | 하나 이상의 `Task`(`result.id`)를 명시적으로 지명해 수행하는 배정 | 소속 레인의 쓰기 예약과 선행 입력 버전을 결속하고, 정산 시 지명된 `targetResults`의 증거 평가를 실행한다 |
| **Activity** (활동) | `Dispatch` 중 `targetResults.length === 0` (`SpawnRecord.dispatchKind = "activity"` 및 `RunRecord.unplanned`에 기록) | 어떤 `Task`도 지명하지 않은 배정(커밋·푸시, 단발 확인, 사전 탐색, 독립 리뷰 게이트 실행, 계획 없는 실행의 모든 배정) | G1–G4와 예산은 동일하게 적용되나, 시작·실패·미정산이 어떤 `Task`의 상태도 직접 덮어쓰지 않는다 |

관계 요약은 다음과 같다.

```mermaid
flowchart LR
    Plan["PlanLane (배치·예약 템플릿)"] -->|선언| Task["Task = RunResult (완료·수용 단위)"]
    Dispatch["Dispatch (워커 1회 배정)"] -->|"targetResults ≥ 1"| Attempt["Attempt (결과 시도)"]
    Dispatch -->|"targetResults = 0"| Activity["Activity (보조·리뷰·탐색 활동)"]
    Attempt -->|후보 증거 제출| Task
    Director["감독 경로 편집 (turn_end)"] -->|공유 트리 바이트 변경| Task
    Reviewer["storm-reviewer (Activity)"] -->|현재 트리·패킷 검증| Task
```

- 하나의 `Task`는 0개 이상의 `Attempt`를 가질 수 있다. 감독이 직접 경로 편집으로 공유 파일을 고치고 승인된 리뷰어(`Activity`)가 검증하면, 그 `Task`는 **0개의 `Attempt`**로도 `accepted`에 도달한다.
- 하나의 워커(`agentId`)는 수명 동안 여러 `Dispatch`를 순서대로 수행할 수 있다(`task` 스폰으로 첫 `Dispatch` 수행 후 `write agent://<id>`로 후속 `Dispatch` 수행).
- 독립 리뷰어(`storm-reviewer`)의 실행은 특정 `Task`를 생산하는 시도가 아니라 현재 작업 트리(`treeFingerprint`)와 검증 패킷(`receipt`)을 심판하는 배정이므로 `Activity`다. 그 구조화 `yield` 판정은 `#refreshResultReviews`와 `#refreshAnswerReviews`(`src/runtime/controller.ts:3929-4049`)를 통해 `reviewable` 상태인 `Task`들을 `accepted`로 승격시킨다.

### 2.2 상태 전이

#### (1) `Task` (`RunResult`) 상태 전이

상태 집합은 기존 `RunResultState`(`pending` | `unmet` | `reviewable` | `accepted`, `src/types.ts:875`)와 사용자 제외 표지(`scope: "excluded-by-user"`)를 그대로 유지하여 화면·카드를 늘리지 않는다.

```mermaid
stateDiagram-v2
    [*] --> pending: storm plan 등록
    pending --> unmet: 단독·전체 미진전 평가 / 선행 미충족 / check 실패
    pending --> reviewable: S1 충족 (리뷰 또는 지연 검사 대기)
    pending --> accepted: S1 + 기계적 기준(contains/check) 즉시 충족
    unmet --> reviewable: 후속 변경·제출로 S1 충족
    unmet --> accepted: 후속 변경·검사 통과로 즉시 충족
    reviewable --> accepted: 독립 리뷰 통과 및 선언된 check 통과
    reviewable --> unmet: 대상 바이트 원복·손상 / check 실패 / 선행 입력 변경 / 인용 원문 변경
    accepted --> reviewable: 대상 파일 재수정(새 유효 바이트) 또는 리뷰 수용 행의 트리 이동(reviewTree ≠ treeNow)
    accepted --> unmet: 대상 바이트 원복·소실 / check 실패 / 선행 입력 변경 / 인용 원문 변경
    pending --> pending: 계약 변경 재계획 시 재초기화
```

레인 완료 판정(`#planLanes`, `src/runtime/controller.ts:5104-5124`; `#projectLaneReadiness`, `:2084`, `:2151`)과 관련된 핵심 불변식은 세 가지다.
1. `reviewable`과 `accepted` 상태는 새 `Attempt`나 `Activity`가 시작·실패·취소·미정산 종료되었다는 이유만으로 `unmet`이나 `pending`으로 내려가지 않는다(5절).
2. **결과가 선언된 레인(`(lane.results?.length ?? 0) > 0`)**의 완료 여부는 워커 스폰 이력이 아니라 소속 미제외 `Task`들이 모두 `reviewable` 또는 `accepted`인지로만 판정한다. 감독 직접 편집으로 모든 `Task`가 `reviewable`이 되면 구현 워커 미스폰(`gate.cause === "lanes"`)으로 막히지 않고 곧장 리뷰 단계로 넘어간다.
3. **결과가 없는 레인(`(lane.results?.length ?? 0) === 0`)**은 다음과 같이 판정한다:
   - **리뷰 레인(`lane.kind === "review" || lane.role === "reviewer"`)**: `#planLanes`에서 그 레인 이름으로 묶인 워커 정산이 있거나, **또는 이 실행에서 승인된 무변경 리뷰어(`usableRole(config, "reviewer")`, `(agent.changes ?? 0) === 0`)의 리뷰 판정(`(agent.review?.reviews ?? 0) > 0`)이 하나 이상 도착했으면 `done`으로 판정**한다. 이렇게 하면 (a) 감독이 리뷰어를 레인 이름 없이 `Activity`로 띄워도 판정 도착 즉시 리뷰 레인이 `done`이 되어 재스폰을 강제하지 않고, (b) 아직 리뷰어가 한 번도 돌지 않은 무변경 코드 감사 계획(`src/runtime/rounds.ts:585-590`)이 리뷰 전에 `no-changes`로 조기 종료되는 일도 없으며, (c) 다른 레인이 리뷰 레인을 `dependsOn`으로 참조할 때도(`#projectLaneReadiness` `:2084`, `:2151`) 실제 리뷰 판정 도착 전에는 대기하고 도착 후에만 통과한다.
   - **그 밖의 결과 없는 레인**(예: `results` 없는 레거시 `explore`·`code`·`design`·`run` 레인 및 정형 `job` 레인): 지금처럼 레인 이름으로 묶인 정산(또는 `RunJob` 통과 영수증)을 그대로 요구한다. 따라서 결과가 하나도 없는 이전 형식 계획의 완료 판정은 바뀌지 않는다.

#### (2) `Dispatch` 생애주기와 기록

```mermaid
stateDiagram-v2
    [*] --> prepared: G1-G4 통과 + 쓰기 예약(hold) 획득
    prepared --> discarded: 전달 전 도구 거절 / 전송 오류(#dropAttempt)
    prepared --> running: 호스트 워커 턴 시작(prepareAttempt 수락)
    running --> running: 열린 턴에 write 메시지 합류(injected)
    running --> settled: 호스트 종결 봉투 관측(settleAttempt) + 실행 작업 소멸(#reaped)
    prepared --> unsettled: 실행 종료(#closePendingAttempts) / 미전달 종료(closeUndeliveredAttempt)
    running --> unsettled: 실행 종료(#closePendingAttempts) / 미전달 종료(closeUndeliveredAttempt)
```

- **침묵 규칙**: 워커 출력이 한동안 없거나 `AgentRegistry` 상태가 유휴로 보여도 호스트 종결 봉투(`SingleResult`, `async-result`, `wait` 종결 행, `managed_worker_end`)가 확인되기 전에는 정산하지 않고 G1 쓰기 예약(`hold`)도 해제하지 않는다(`src/runtime/lanes.ts:1664-1675`).
- **영속 기록 분리(중복 저장 방지)**: 결과를 지명한 `Attempt` 배정(초기 스폰과 후속 지시 모두)은 `RunController`의 `prepareAttempt` → `#dropAttempt` / `settleAttempt`(구버전 열린 배정 정리 루프 포함) / `closeUndeliveredAttempt` / `#dropUnchangedEndedTurns`·`#closePendingAttempts` 수명주기를 따라 `RunRecord.dispatches`에 상태(`running` | `discarded` | `settled` | `unsettled`)와 하위 `outcome`(`completed` | `failed` | `cancelled` | `stopped`)을 남긴다. 결과를 지명하지 않은 `Activity`는 별도 중복 배열을 만들지 않고 기존의 `RunRecord.spawns`(`dispatchKind: "activity"`)와 `RunRecord.unplanned`에 그대로 기록한다(8.2절).

---

## 3. 묶기 규칙 (`task` 항목과 후속 지시)

### 3.1 호스트(`omp` 19.2.1) 제약과 지명 채널

`node_modules/@oh-my-pi/pi-coding-agent/src/task/types.ts:59-68`, `:146-235`에 정의된 `omp` 19.2.1의 네이티브 `task` 항목 스키마는 `name?`, `agent`, `task`(설정에 따라 `steps`), `solutionSpace`, 조건부 `outputSchema?`·`schemaMode?`, `tools?`, `isolated?`, `effort?`, `model?`만 선언하며, ArkType의 `"+": "delete"` 설정이 스키마에 선언되지 않은 모든 추가 키를 삭제한다. 또한 호스트는 같은 `task` 호출 안의 중복 `name`을 대소문자 무시로 거절한다(`node_modules/@oh-my-pi/pi-coding-agent/src/task/index.ts:312-322`).

따라서 호스트 스키마에 새 필드를 추가하지 않고 **기존 `item.name`의 정확한 문자열 일치**만으로 묶기를 결정한다. Storm의 `RunLanes.place`가 호스트로 넘기기 전에 모든 항목의 `name`을 고유 핸들로 치환하므로(`src/runtime/lanes.ts:1732`, `:1745`), 결과 ID에 허용된 점(`.`) 등의 문자(`RESULT_ID_RE`, `src/plan/validate.ts:71`)도 호스트 에이전트 이름 제약과 부딪히지 않는다.

### 3.2 계획 실행 중 `task` 항목 묶기 규칙 (`resolveTaskLanes`)

계획(`RunPlan`)이 활성화된 상태에서 각 `task` 항목의 이름 `name = typeof item.name === "string" ? item.name.trim() : undefined`를 다음 단일 우선순위로 해석한다.

1. **우선순위 1 — 레인 이름 일치 (`name === lane.name`)**:
   - 현재 계획의 `PlanLane.name`과 정확히 일치하면:
     - 정형 작업 레인(`lane.job !== undefined`)이거나 에이전트의 역할이 `lane.role`과 다르면: **거절하지 않고** 지금 코드(`src/runtime/lanes.ts:532-539`, `docs/design.md:145`) 그대로 `jobLaneNote` 또는 `roleMismatchNote`(`PlacementNote`, `[storm:무계획] ...`)를 붙인 뒤 **`Activity`**(`lane: undefined`)로 배치한다.
     - 역할이 일치하고 `lane.results`에 미제외 결과가 1개 이상 있으면: 그 미제외 결과 전체(`targetResults = lane.results.filter(inScope).map(r => r.id)`)를 지명한 **`Attempt`**가 된다.
     - 역할이 일치하고 `lane.results`가 없으면(리뷰 레인, 레거시 무결과 레인): 해당 `lane`의 배치·권한 정책 아래 실행하되 `targetResults = []`인 **`Activity`**(레인 귀속 활동)가 된다.
2. **우선순위 2 — 결과 ID 직접 지명 (`name === result.id`)**:
   - 어떤 `lane.name`과도 일치하지 않지만 현재 계획의 미제외 결과 `result.id`와 정확히 일치하면, 그 결과를 소유한 `lane`을 찾는다:
     - 그 `lane`이 정형 작업 레인이거나 에이전트의 역할이 `lane.role`과 다르면: 1번과 동일하게 거절하지 않고 결과 ID 전용 안내 문구(`resultJobLaneNote` / `resultRoleMismatchNote` — `cause`는 기존 `"job-lane"` / `"role-mismatch"`를 그대로 써서 `boundedPlacementNotes` `src/runtime/lanes.ts:473` 상한 집계를 공유하되, 문장은 `'${name}' 결과가 속한 '${lane.name}' 레인은 ...`으로 표기)를 붙인 뒤 **`Activity`**(`lane: undefined`)로 배치한다.
     - 역할이 일치하면: 그 `lane`의 배치·권한·예약 정책 아래에서 **`targetResults = [result.id]` 단일 결과만 지명한 `Attempt`**가 된다.
3. **교차 이름 무거절 원칙**:
   - 신규 계획 검증(`validatePlan`)이나 체크포인트 계획 복원(`normalizeCheckpointPlan`, `src/runtime/checkpoint-import.ts:615-642`)에 교차 이름 거절을 넣지 않는다. 만약 어떤 `result.id`가 다른 레인의 `lane.name`과 같으면 위 1 → 2 우선순위(레인 이름 우선)로 결정론적으로 해석하고, `storm plan` 적용 응답(`submitPlan`, `src/tool/storm-tool.ts:659`)에만 안내 경고 1줄을 덧붙인다.
4. **지명하지 않은 항목 (`name`이 비어 있거나 어느 `lane.name`·`result.id`와도 일치하지 않음)**:
   - 거절하지 않고 **`Activity`**(`lane: undefined`)로 분류한다. 권한·격리는 `classifyUnplannedItem`(`src/policy/unplanned-spawn.ts:92-155`)이 결정한다.
5. **쓰기 예약 키와 동시 실행(`lane-busy`) 규칙**:
   - 결과 ID로 단일 결과를 지명했더라도 쓰기 예약 키(`lane:${lane.name}`, `src/runtime/lanes.ts:2058`, `:2887`), 실행 중 중복 차단(`lane-busy`, `:2028-2037`, `:2848-2856`), 예약 해제 시점(`#pruneWrites` / `#reaped`, `:1664-1675`, `:2133-2141`)은 **모두 지금처럼 레인 단위**로 유지한다.
   - 따라서 한 배치 안에서 같은 레인의 두 결과(`r1`, `r2`)를 함께 보내면 기존 배치 중복 검사(`:540`)가 막고, 한 레인의 `r1`이 실행 중인 동안 별도 `task` 호출로 같은 레인의 `r2`(또는 `r1`)를 보내면 기존 `lane-busy`가 막아 `write agent://<id>` 후속 지시나 순차 실행으로 안내한다. 결과 ID 지명은 오직 `targetResults`와 `[storm:계약]` 표시 범위만 좁힌다.
6. **사용자가 제외한 결과가 있는 레인의 스폰**:
   - 레인 이름을 지명한 배치는 그 레인의 미제외 결과 전체를 `targetResults`로 묶는다. `prepareAttempt`(`src/runtime/controller.ts:2398-2445`)는 지명된 결과 가운데 원장에서 `scope: "excluded-by-user"`인 행이 하나라도 있으면 그 레인 스폰을 기존처럼 거절하고, "사용자가 범위에서 제외한 결과의 레인"이라는 사유를 남긴다. 제외는 복원된 계획이나 재전송된 계획보다 우선한다.
   - 제외되지 않은 남은 결과의 ID를 직접 지명하면 그 결과만으로 `Attempt`를 열 수 있다. 레인 이름 지명과 결과 ID 지명의 이 차이는 배치(`resolveTaskLanes`)가 아니라 시도 준비(`prepareAttempt`)의 권한 판정이다.

### 3.3 후속 지시(`write agent://<id>`) 주소 해석과 묶기 규칙

1. **주소 해석 순서와 대소문자·예약어 규칙 (`src/extension.ts:4591`, `:4621-4628`, 결과 수신부 `:5573-5578`)**:
   - 호스트 예약 주소(`all`, `parent`, `peers`, 대소문자 무시)는 레인 이름이나 결과 ID로 치환하지 않는다.
   - 그 밖의 `agent://<target>`은 `tool_call` 전송 시점(`:4621-4628`)과 `tool_result` 수신 시점(`:5573-5578`) 양쪽에서 동일한 헬퍼로 다음 순서에 따라 해석한다:
     1. **활성 에이전트 ID**: `followUpAgent(agentsNow, target)` (정확 일치 우선, 없으면 대소문자 무시 일치).
     2. **레인 이름**: 이 실행이 승인한 비차단 스폰 중 `spawn.lane?.toLowerCase() === target.toLowerCase()`인 최신 워커.
     3. **결과 ID (정확 일치 우선)**: 결과 ID는 대소문자를 구분해 유일성이 검증되므로(`src/plan/validate.ts:71`, `:279`), 먼저 이 실행의 비차단 스폰 중 `spawn.targetResults?.includes(target)`인 최신 워커를 찾고, 정확 일치가 없을 때만 현재 계획에서 `id.toLowerCase() === target.toLowerCase()`인 결과 ID가 **유일(1개)**한 경우에 한해 그 결과의 최신 워커를 찾는다(`Fix`와 `fix`가 함께 있으면 모호하므로 대소문자 무시 치환을 하지 않음).
   - 시도 없이 트리 관측(`"tree:<runId>"`)만으로 충족된 결과 등 대응하는 워커가 없을 때는 치환하지 않고 원문 주소를 그대로 두어 호스트가 미존재 수신자 오류를 반환하게 한다.
2. **이 실행 워커와 이전 실행 워커의 묶기 규칙**:
   - **이 실행이 배치한 워커 (`frozenThisRun === true`)**:
     - 계획 밖 `Activity`로 배치된 워커(`unplanned === true`)에 대한 후속 지시는 계속 `Activity`다.
     - 레인에 배치된 워커(`laneName !== undefined`)는 현재 계획에 그 `laneName`이 남아 있으면 그 레인을 유지한다. 상속할 `targetResults`는 메모리의 직전 승인 배정(`SpawnRecord.targetResults`)에서 현재 계획에 동일 계약으로 남아 있는 결과 ID들을 가져오고, 프로세스 재시작 뒤 디스크의 워커 승인 기록(`readWorkerAdmission`, `lane` 이름만 저장됨, `src/extension.ts:4675-4689`)만 읽힌 경우에는 그 레인의 미제외 결과 전체로 돌아간다. 재계획으로 그 레인이 현재 계획에서 빠졌으면 지금 코드(`:4712-4714`) 그대로 거절된다.
   - **이전 실행에서 살아남은 워커 (`frozenThisRun === false`)**:
     - `src/extension.ts:4701-4708`의 단일 역할 추측(`byRole.length === 1 ? byRole[0] : undefined`)을 제거한다.
     - 대신 그 워커의 디스크 승인 기록(`readWorkerAdmission`)에 적힌 `frozenLane`이 **현재 계획의 비정형(`job === undefined`) 레인 이름과 정확히 같고 역할도 일치하면(`candidate.name === frozenLane && candidate.role === followAgent.role`)** 그 레인(미제외 결과 전체)에 묶고 현재 팀 설정으로 `authorityFor`(`:4724-4738`)를 재계산한다. 이것은 역할 추측이 아니라 기록된 레인 이름의 정확한 일치다.
     - 일치하는 레인이 없으면(이전 실행의 계획 밖 워커이거나 이전 레인 이름이 현재 계획에 없음) 새 거절을 만들지 않고 기존의 거절 경로(`PRIOR_RUN_UNPLANNED` `:4643-4645`, `:4717-4719` 및 미소속 레인 거절 `:4712-4714`)를 그대로 따른다.
3. **열린 턴 합류와 진행 조회**: 이미 실행 중인(`running`) 턴에 합류하는 메시지(`deliveryOutcome === "injected"`, `src/policy/followup.ts:89-99`)와 `?progress` 조회는 기존처럼 새 `Dispatch`를 열지 않는다.

### 3.4 역할 추측 묶기 제거 지점과 영향

제거할 코드는 세 곳이다.
1. `src/runtime/lanes.ts:545-554` (`resolveTaskLanes` 내부 `eligible.length === 1` 분기).
2. `src/runtime/lanes.ts:409-415` (`plannedTaskLanes` 내부 `byRole.length === 1` 분기).
3. `src/extension.ts:4701-4708` (후속 지시에서 `laneName === undefined`일 때 `byRole.length === 1`로 귀속하던 분기).

**영향과 완충 장치**:
- 커밋 보조(`CommitHelper`)나 푸시·단발 점검 워커가 구현 레인이 하나라는 이유만으로 그 레인의 `Attempt`로 묶이지 않고, 리뷰어를 레인 이름 없이 띄워도 리뷰 판정 도착 즉시 리뷰 레인이 완료된다(2.2절).
- 감독이 계획 결과를 만들려는 워커에 `name`을 빠뜨려 `Activity`가 된 경우:
  - **공유 `change` · 공유 생성 `artifact`**: 4절의 현재 트리 상태 판정이 다음 점검에서 바이트 변경을 관측해 그대로 `reviewable`/`accepted`로 올리므로 작업이 유실되지 않는다.
  - **`answer` · 격리 보존 `artifact` · 비리뷰 무결과 레인**: 명시적 지명이 필요하므로, 해당 역할에서 지명 없는 `Activity`가 정산될 때 `pending`/`unmet`인 항목이 있으면 거절 대신 **1줄 이름 지정 안내 알림**(7.2절)을 보낸다.

### 3.5 계획 없는 실행(`plan === undefined`)에서의 동작

`docs/design.md:142-160`("계획 없는 실행(0.29.0)")과 완전히 동일하다. 선언된 `Task`가 없으므로 모든 배정은 `Activity`이며, 트리가 바뀌지 않았으면 라운드 1 종료 시 바로 닫히고(`noDeclaredResults: true`, `src/runtime/controller.ts:5081`), 트리가 바뀌었으면 `reviewGate`가 독립 리뷰와 필수 검사를 요구한다.

---

## 4. 판정 규칙

### 4.1 실행 시작·계획 선언 기준선(`runBaseline`)과 T01 보존

T01 불변식(`src/runtime/result-evidence.ts:11-17`, `tests/result-evidence.test.ts:147-164`)은 **"실행 시작 전부터 작업 트리에 이미 있던 파일 내용이 아무 변경 없이 `change`(및 공유 산출물 생성) 요구를 충족하지 못하게 하는 것"**이다. 수동 시작(`/storm <요청>`) 뒤 `setPlan`으로 들어오는 계획, 새로 만드는 미추적 파일, `.gitignore` 무시 경로, `.gitattributes` 필터(`eol`, `autocrlf`, LFS/smudge), `skip-worktree`/`assume-unchanged` 표시, 대규모 더티 트리의 상한 초과에서도 T01과 감독 편집 경로가 모두 정확히 성립하도록 `runBaseline`을 다음 규칙으로 포착·조립한다.

1. **경로별 원시 상태 캐시(`pathStates`)와 결과별 `ResultBaseline` 조립 분리**:
   - `ResultBaselineEntry`(`src/runtime/result-evidence.ts:80-92`)는 `resultId`와 계약 `identity`를 포함하며 `evaluateChange`(`:784`)가 이를 대조한다. 한 파일을 여러 결과(예: 경로 없는 `change`와 같은 파일의 다른 결과)가 참조할 수 있으므로, `RunBaselineSnapshot`의 캐시는 **경로(`path`) → 원시 파일 상태(`BaselinePathState`: `state`·`bytes`·`digest`·`truncated`·`detail`)**로 보관하고, 평가·시도 준비 시 `ensureBaselineForLane`(`artifactMode`를 받아 공유 `artifact` 경로 포함 여부를 지금 `captureSharedBaseline` `src/runtime/result-evidence.ts:587`과 동일하게 결정)이 각 `(result.id, identity, path)`에 맞는 `ResultBaselineEntry`와 `ResultBaseline`을 조립한다.
   - 파일 읽기는 경계 규칙(루트 밖·심볼릭 링크 `O_NOFOLLOW` 거절, `RESULT_EVIDENCE_LIMITS.fileBytes` 접두 다이제스트·`truncated` 비교)을 중복 구현하지 않도록 `src/runtime/result-evidence.ts:556`의 `readContained`(`FileState`·`ReadBudget` 포함)를 export하여 그대로 재사용한다.
2. **실행 시작 시점 포착 (`captureRunBaseline`, `RunController.#begin` `src/runtime/controller.ts:1628` 부근)**:
   - **시작 시 계획이 이미 있는 경우**: 계획의 모든 선언 경로(`result.path` 및 `lane.files`)를 `readContained`로 디스크에서 직접 읽어 `pathStates`에 즉시 고정한다.
   - **Git 저장소(`own.base !== undefined` 및 `deps.exec !== undefined`)의 시작 상태 요약**: 모든 Git 호출은 `.git/index` 재작성·잠금을 막기 위해 `src/runtime/tree.ts:51-52`와 동일하게 `["-c", "diff.autoRefreshIndex=false", "-C", root, ...]` 인자로 부른다. `deps.exec` 포트가 주입되지 않은 환경(비-Git 시험 하네스 등)은 즉시 `truncated = true`로 두어 폴백한다. 계획 없는 자동 시작의 훅 기한인 `PlanlessStart.deadline`(`src/runtime/controller.ts:263-264`, `:1495`)을 넘기지 않도록 짧은 시간 예산(`deadlineMs`)과 항목 수 상한(256개) 안에서:
     - `git -c diff.autoRefreshIndex=false -C <root> diff <base> --name-only -z` + `ls-files --others --exclude-standard -z`로 `dirtyPaths`를 수집하고,
     - `git -c diff.autoRefreshIndex=false -C <root> ls-files -t -z`에서 **상태 태그가 대문자 `'H'`(표준 추적 파일)가 아닌 모든 경로**(`'S'` skip-worktree, `'h'`/`'s'` assume-unchanged 등 — `-v` 소문자만 보면 `'S'`가 빠지므로 `'H'`가 아닌 모든 태그를 수집)를 `nonStandardTrackedPaths`로 모은다.
     - 시간 예산이나 항목 상한을 넘기면 `truncated = true`로 표시한다.
   - `runBaseline`은 이 실행의 메모리 상태(`OwnRun.runBaseline`)로만 유지하고 이어 가기(`continue`)에서 승계하지 않는다(8.3절).
3. **계획 선언·재계획 직후 포착 (`captureDeclaredPaths`, `RunController.setPlan` `src/runtime/controller.ts:4497` 직후)**:
   - 수동 시작(`/storm <요청>`)이나 계획 없는 시작에서는 계획이 항상 `setPlan`으로 들어온다. 감독이 계획을 낸 뒤 대상 파일을 만들거나 고치기 **전에** 기준선이 고정되어 있어야 하므로, **`setPlan`이 계획을 적용한 직후(`own.baselineCapture` 단일 비행 프로미스로 직렬화하여 `await`) 아직 `pathStates`에 없는 모든 신규 선언 경로 `p`를 그 자리에서 다음 순서로 포착**한다:
     1. **선언 시점까지 `own.base` 대비 여전히 깨끗한 표준 추적 파일**: `deps.exec !== undefined`, `own.base !== undefined`, `!truncated`, `!dirtyPaths.has(p)`, `!nonStandardTrackedPaths.has(p)`, 추적 태그 `'H'`이고 `git -c diff.autoRefreshIndex=false -C <root> diff --quiet <base> -- <p>`의 종료 코드가 `0`(변경 없음)이면, 시작 시점과 현재 디스크 바이트가 동일하므로(`core.autocrlf` 변경 전 체크아웃된 LF 파일 포함) `--filters` 복원 없이 **`readContained`로 현재 디스크 파일을 직접 읽어** 캐시한다(종료 코드 `1`은 `<base>` 이후 변경됨을 뜻하므로 아래 2번으로 넘기고, 그 밖의 오류·시간 초과는 3번 폴백으로 넘긴다).
     2. **시작 시점에는 깨끗한 표준(`'H'`) 추적 파일이었으나 선언 시점(`setPlan`)에 이미 바뀐 파일**: 위 양의 증거(`deps.exec !== undefined`, `own.base !== undefined`, `!truncated`, `!dirtyPaths.has(p)`, `!nonStandardTrackedPaths.has(p)`, `git -c diff.autoRefreshIndex=false -C <root> cat-file -e <base>:<p>`)가 성립하면 실행 시작 후 계획 선언 전에 바뀐 추적 파일이므로 `git -c diff.autoRefreshIndex=false -C <root> cat-file --filters --path=<p> <base>:<p>` 바이트(동일 `fileBytes`·`truncated` 규칙 적용)로 시작 상태를 복원해 캐시한다.
     3. **그 밖의 모든 경로(단일 fail-closed 폴백)**: 새로 만들 미추적 파일, `.gitignore` 무시 경로, 시작 전 더티 경로, 태그가 `'H'`가 아닌 경로(`skip-worktree`/`assume-unchanged`), `truncated === true`(`deps.exec` 미주입 포함), 비-Git 폴더는 모두 **`setPlan` 선언 시점의 현재 디스크 상태를 `readContained`로 읽어(`absent` 또는 현재 파일 바이트)** 그대로 캐시한다.
4. **포착 실패 및 포착 진행 중 경합 처리**:
   - `#begin` 또는 `setPlan`에서 레인의 경로 수 한도 초과(`src/runtime/result-evidence.ts:608`, `:625`)나 읽기 오류로 특정 레인의 기준선 포착이 실패하면 `runBaseline.laneErrors`에 사유를 남긴다.
   - `setPlan`의 비동기 포착(`own.baselineCapture`)이 끝나기 전에 `prepareAttempt`가 먼저 진입하면 `own.baselineCapture`를 먼저 `await`하고, 그래도 대상 경로 중 `pathStates`에 없는 경로가 남아 있거나 `laneErrors`가 있는 레인은 `#refreshTreeResults` 트리 관측에서 건너뛰며 워커 시도 시작(`prepareAttempt`)은 지금 코드(`src/runtime/controller.ts:2347`)의 거절 문구(`필수 결과의 사전 기준선을 만들지 못해 작업을 시작하지 않았습니다: ...`)를 그대로 반환한다.

### 4.2 종류별(`change` · `artifact` · `answer`) 판정과 독립 리뷰 결합

| 종류 (`kind`) | 기준선 | S1 기계적 판정 조건 | `reviewable` → `accepted` 조건 | 관측 계기(`observedAfter`) |
|---|---|---|---|---|
| **`change`** (공유) | `runBaseline` (대상 `path`, 생략 시 `lane.files`) | 대상 경로 중 최소 1개가 `runBaseline` 대비 변경(수정·신규·삭제 `absent: true`), 정규 파일·경로 경계 충족, `contains` 일치 | `contains` 또는 통과한 `check`가 선언된 행은 행 단위로 즉시 `accepted`(단 트리가 바뀐 실행의 최종 `verified` 종료는 `reviewGate`가 항상 현재 트리 독립 리뷰를 요구, `src/runtime/result-evidence.ts:894-902`). 둘 다 없으면 `reviewable` → 현재 `treeFingerprint`에 대한 승인된 `storm-reviewer`의 `correct`(열린 P0 없음) 판정 시 `#refreshResultReviews`에서 `accepted` | `attempt` / `director-edit` / `round-check` 기록(작성자 증명 아님) |
| **`change`** (격리) | `runBaseline` + 격리 캡처 후보 | 기존 규칙 유지(`src/runtime/controller.ts:7666-7750`): 부모 트리가 아닌 격리 후보를 `storm integrate`로 통합해 `WriteReceipt`가 생겼을 때 `runBaseline` 대비 판정 | 공유 `change`와 동일 | 통합된 후보의 `attemptId`·`candidateId` |
| **`artifact`** (공유 생성·갱신) | `runBaseline` (`result.path`) | `result.path`가 비어 있지 않은 정규 파일이고 `runBaseline` 대비 생성·변경되었으며 `contains` 일치 (`src/runtime/result-evidence.ts:1644-1646`) | `contains` 또는 통과한 `check`가 있으면 `accepted`. 둘 다 없으면 `reviewable`이 되고, `#refreshResultReviews`(`src/runtime/controller.ts:3965` 확장)에서 비격리 공유 `artifact`도 공유 `change`와 동일하게 현재 `treeFingerprint` 독립 리뷰 통과 시 `accepted` (`src/runtime/contract-text.ts:130`, `:148`과 정합) | `attempt` / `director-edit` / `round-check` 기록 |
| **`artifact`** (기존 공유 파일 채택) | 기존 파일 다이제스트 (`observeExistingArtifact`, `src/runtime/result-evidence.ts:908-986`) | 실행 전부터 있던 파일을 바이트 변경 없이 채택할 때는 정확한 `sha256` 제시 필요(T01 우회 방지) | 항상 `reviewable`(`adoptedAt` 기록) → 리뷰어가 `[storm:결과]` 패킷(`id`, `receipt`, `citation`)을 개별 `correct`로 판정해야 `#refreshAnswerReviews`에서 `accepted` | 제출한 `attemptId` |
| **`artifact`** (격리 보존) | 세션 `artifactsDir` 하위 호스트 보존 경로 | 지명된 격리 `Attempt`의 보존 파일·디렉터리·패치가 비어 있지 않고 `contains` 일치 (`evaluateArtifact`, `src/runtime/result-evidence.ts:1177-1305`) | 지금 동작 그대로 유지(`src/runtime/contract-text.ts:144-145`): `path`와 `contains`가 선언되어 일치하면 `accepted`(`check`가 있으면 통과 후), `contains`가 없으면 `reviewable`까지만 도달(`dependsOn: { need: "reviewable" }` 충족용) | 해당 격리 `Attempt` |
| **`answer`** | 작업 트리 내 인용 원문 파일 (`citation.path` + `citation.digest`) | 지명된 `Attempt`의 비어 있지 않은 응답 본문 + 존재하는 정규 파일 인용(`result.path` 일치) + `contains` 일치 (`evaluateAnswer`, `src/runtime/result-evidence.ts:1395-1505`) | 항상 `reviewable` → 승인된 `storm-reviewer`가 `[storm:결과]` 패킷에 정확한 `{ id, receipt, citation, verdict: "correct" }`를 반환하고 원문 다이제스트가 유지될 때 `accepted` | 해당 `Attempt` |

### 4.3 감독 직접 편집(`turn_end`)·비시도 트리 관측(`#refreshTreeResults`)·지연 검사 구동·커밋 이후 판정

1. **감독 편집 예약 해제 시점(`turn_end`)과 `#refreshTreeResults` 안전 규칙**:
   - 감독의 경로 편집 예약(`director-path`)은 개별 도구 호출이 끝날 때(`tool_result`)가 아니라 **그 어시스턴트 메시지의 턴이 끝날 때(`turn_end` `src/extension.ts:3305` 및 백스톱 `message_end` `:3331`에서 `releaseDirectorHolds` `:3968-3972`가 `releaseDirectorCalls` `:2658`을 부를 때)** 풀린다(`src/runtime/lanes.ts:85-86`, `:2581-2585`). 호스트 형식 편집기가 메시지 끝에서 앞선 파일을 다시 쓸 수 있기 때문이다.
   - 따라서 감독 편집 관측(`runs.refreshDirectorTree`)은 **`turn_end`(및 백스톱 `message_end`)에서 `releaseDirectorHolds`가 예약을 푼 직후**에 호출한다(대화 종료·전환 해제는 제외). 형식 편집기가 다시 쓴 최종 바이트를 읽게 되며, 라운드 점검(`#roundDecision`) 초입에서도 관측 계기 `"round-check"`로 `#refreshTreeResults`를 호출한다.
   - **단일 비행 직렬화(`own.treeRefresh`)와 예외 격리**: `turn_end` 직후 이어지는 `agent_end` → `#roundDecision`의 `"round-check"` 관측과 겹쳐 같은 행을 두 번 평가하거나 `observedAfter.kind`가 순서에 흔들리지 않도록, 컨트롤러는 진행 중인 트리 관측 프로미스 하나(`own.treeRefresh`)를 들고 뒤따르는 관측 호출이 앞선 관측 완료를 먼저 기다린 뒤 실행되게 직렬화한다. `extension.ts` 호출부는 `.catch`로 경고 알림만 남겨 미처리 거부를 막고, 시험은 `await runs.refreshDirectorTree(...)`로 관측 완료 시점을 결정론적으로 기다린다.
   - **쓰기 중·미포착 파일 건너뛰기(예외 없음)**: 다음 중 하나라도 해당하면 그 행은 평가하지 않고 건너뛴다:
     - 레인 기준선 포착에 오류가 있거나(`runBaseline.laneErrors.has(lane.name)`), 대상 경로 중 아직 `runBaseline.pathStates`에 포착되지 않은 경로가 있거나, 그 `row.id`를 `targetResults`에 포함한 열린 `Attempt`가 `own.attempts`에 있을 때.
     - 평가 대상 경로(`result.path` 또는 `lane.files`)와 겹치는 활성 쓰기 예약(`RunLanes.hasConflictingLiveWrite` — `paths` 겹침 또는 `unknown` 예약; `director-path` 예외 없음)이 살아 있을 때.
   - **관측 대상에서 제외하는 행**: 트리 관측은 `job` 레인의 결과(영수증 경로가 판정), 격리 레인의 결과(통합 영수증·리뷰 경로가 판정), `answer`(정확한 제출 영수증과 답변 리뷰가 판정), 채택(`adopted`) 산출물(등록된 바이트 범위 리뷰가 판정)을 건너뛴다. 이들은 각자의 영수증·리뷰 경로가 맡고, 트리 관측이 같은 행을 다른 라벨로 덮지 않는다.
   - **비동기 읽기 후 경합 보호(`rowWitness`)**: 디스크 읽기 직전에 `const before = rowWitness(row)`(`src/runtime/controller.ts:986`)를 캡처하고, 읽기가 끝난 뒤 `this.#own !== own || rowWitness(row) !== before`이거나 그 사이 해당 결과를 지명한 열린 `Attempt` 또는 충돌 쓰기 예약이 생겼으면 그 행에 아무것도 쓰지 않고 건너뛴다(`:4010`, `:4028`, `:5911`과 동일 패턴).
   - **선행 입력(`dependsOn`) 결속**: 소속 레인에 `dependsOn`이 선언되어 있으면 `ledgerInputSatisfaction`과 `inputSnapshot`(`src/runtime/requirements.ts:42`, `:74`)을 확인해 선행이 미충족(`missing` 또는 `need` 미달)이면 `unmet`(선행 미충족 사유)으로 두고, 충족 시 `row.consumed`를 결속한다.
   - **C4로 다시 열린 후행의 같은 바이트**: C4(`#invalidateConsumers`)가 후행을 `unmet`으로 다시 열 때 컨트롤러는 메모리 맵(`own.c4Reopened`)에 그 행의 직전 `contentVersion`을 남긴다. 바이트가 그 버전 그대로인 동안은 트리 관측이 그 행을 재평가하지 않고, 감독이 새로 편집해 바이트가 그 버전에서 벗어나면 관측해 새 선행 버전에 다시 결속한다. 이 맵은 저장하지 않으며, 이어 간 실행에서는 새 기준선 때문에 같은 바이트가 제출로 보이지 않아 빈 맵이 stale 작업을 수용하지 않는다.
   - **`check` 선언 결과의 필수 검사 자동 구동**: 트리 관측 행이 파일 조건은 충족했으나 승인된 `check` 근거가 아직 없어 `item.checkDeferred === true`로 평가되면 행을 `reviewable`(`"승인된 필수 검사 근거를 기다립니다."`)로 두고 `own.treeCheckDeferred` 집합에 등록한다. `#hasDeferredCheck`(`src/runtime/controller.ts:3886`)가 이 집합도 참으로 보고하면 `#roundDecision`(`:5053-5058`)이 `#maybeRunChecks`를 실행하며, **`#maybeRunChecks` 직후 `#refreshTreeResults`를 한 번 더 호출**해 방금 확보된 검사 근거로 해당 행을 즉시 `accepted`(검사 실패 시 `unmet`)로 확정한다.
   - **지연 검사 행의 두 출처**: 시도(정산)에서 나온 지연 검사 행은 `#refreshCheckedResults`가 검사 보고서가 생긴 뒤 재평가해 확정한다. 트리 관측이 만든 지연 행(`own.treeCheckDeferred`)만 위의 `#maybeRunChecks` 직후 두 번째 관측에서 확정한다. 두 경로는 서로의 행을 대신 확정하지 않는다.
   - **이미 성립한 행의 같은 바이트**: `accepted`·`reviewable` 행의 현재 바이트가 그 행의 증명(`contentVersion`·`proof`)과 같으면 트리 관측은 그 행을 쓰지 않는다(관측 라벨·사유·`contentVersion`을 새로 적지 않는다). 같은 바이트에서 판정이 바뀌는 경우는 선언된 검사 판정뿐이다(C5, 트리 지연 행의 통과). 이어 간 실행의 새 기준선만으로는 이미 성립한 행을 강등하지 않는다.
   - **실행 중 성립 행의 기준선 원복**: 실행 중에 성립했던 `accepted`·`reviewable` 행이 현재 바이트에서 `runBaseline`으로 되돌아간 경우는 트리 관측이 아니라 실행 종료·근거 재확인의 `#revokeUnlocatedAccepted`가 `"reverted"` 사유로 처리한다. 트리 관측은 이 강등을 대신하지 않는다.
   - **관측 라벨과 `directorEdit` 보호**: 비시도 트리 관측 행은 `attemptId: "tree:<runId>"`, `origin: "tree"`, `observedAfter: { kind: "director-edit" | "round-check" }`를 기록한다. `own.directorEdit`가 참이면 `reviewGate`(`src/runtime/rounds.ts:564-565`, `:594-595`)는 항상 현재 트리 독립 리뷰를 요구하며, 이어 간 실행에서도 `origin === "tree"` 또는 `observedAfter?.kind === "director-edit"` 복원 행이 있으면 `own.directorEdit = true`로 세운다.
2. **`git commit` · `git push` 이후 판정**:
   - `evaluateChange`·`locateResult`는 작업 트리의 실제 파일 바이트만 비교하고, `treeAgainst(exec, root, own.base)`(`src/runtime/tree.ts:91-107`)는 시작 커밋 `own.base` 대비 비교하므로 실행 중 커밋·푸시를 수행해도 `contentVersion`, `treeFingerprint`, `reviewTree` 결속이 그대로 유지된다.

---

## 5. 취소 규칙 (수용 재개방, 보존, 결과 단위 순서 울타리)

### 5.1 수용(`accepted`) 및 검토 가능(`reviewable`)을 다시 여는 조건 (C1–C7)

| 번호 | 취소·강등 원인 | 감지 지점 | 전이 결과 |
|---|---|---|---|
| C1 | **공유 대상 파일의 내용 바이트 변경** (`currentDigest !== row.proof.item.digest`) | `#revokeUnlocatedAccepted` (`src/runtime/controller.ts:5881`), `#refreshTreeResults`, 후속 `Attempt` 정산 | 변경된 파일이 여전히 `runBaseline`과 다르고 기계적 기준·선행 입력을 만족하면 새 `contentVersion`으로 갱신(`contains`/`check` 없는 변경은 `reviewTree`를 비우고 `reviewable`로 이동). `runBaseline`으로 원복되었거나 삭제 불가능 계약에서 사라졌거나 `contains`에 실패하면 `unmet` |
| C2 | **보존 산출물(`artifact`) 소실·변조 또는 `answer` 인용 원문 변경** | `#revokeUnlocatedAccepted` (`locateResult` retained / `revalidateAnswer`), `#refreshAnswerReviews` | `unmet` (기존 `proof`·`contentVersion` 제거) |
| C3 | **같은 `answer` / 격리 `artifact`에 대한 더 높은 `resultEpoch`의 새 유효 제출** (`newItem.contentVersion !== row.contentVersion`) | 지명된 후속 `Attempt`의 `#applyEvaluated` | 새 제출이 유효(`reviewable` 또는 `accepted`)할 때만 새 `contentVersion`·`attemptId`로 교체(새 리뷰 패킷 발행). 새 `Attempt`가 빈 출력·오류·취소로 실패하면 기존 성립 답변·산출물을 유지하고 실패는 `DispatchRecord`와 알림에만 기록 |
| C4 | **선행 입력(`consumed`)의 `contentVersion` 변경 또는 상실** | `#invalidateConsumers` (`src/runtime/controller.ts:3449-3487`, `src/runtime/requirements.ts:276-345`) | 구버전 입력을 소비했던 후행 `Task`(`Attempt` 산출 행과 `#refreshTreeResults` 산출 행 모두 포함)만 연쇄적으로 `unmet` 재개방. 선행 `Task`에 새 배정이 돌았더라도 선행의 `contentVersion`이 그대로면 후행은 열리지 않음 |
| C5 | **필수 검사(`check`)가 새 트리에서 실패** | `#refreshCheckedResults` (`src/runtime/controller.ts:3897-3922`), `#refreshTreeResults` | 해당 `check`를 선언한 `Task`가 `unmet`으로 전이 |
| C6 | **재계획(`storm plan`)으로 계약 정체성(`resultContractIdentity`) 변경** | `#syncResults` (`src/runtime/controller.ts:3023-3100`) | 계약 자체가 달라졌으므로 `pending`으로 초기화 |
| C7 | **리뷰로 수용된(`origin === "review"`) 공유 `change`·공유 `artifact` 행의 트리 이동** (`row.reviewTree !== treeNow`) | `#refreshResultReviews` (`src/runtime/controller.ts:3951-3960`), `#revokeUnlocatedAccepted` (`:5906-5925`) | 지금 코드와 동일하게 **`reviewable`로 강등**(`unmet` 아님, 제출 바이트·`proof` 유지), `reviewTree` 삭제, 사유 `"리뷰 이후 트리가 바뀌어 새 판단이 필요합니다."` 기록. 이때 `origin`은 **`row.observedAfter?.kind === "director-edit" || row.observedAfter?.kind === "round-check" ? "tree" : "attempt"`**로 복원하여 `observedAfter`가 없는 이전(`v1`) 기록 행이 `"tree"`로 바뀌지 않게 한다 |

### 5.2 새 배정이 시작·종료되어도 뒤집히지 않는 것

다음 사건들은 대상 내용과 트리 지문(`origin === "review"`인 경우)이 그대로인 한 이미 성립한 `accepted`·`reviewable` 행을 **`unmet`이나 `pending`으로 되돌리지 않는다**.

1. 파일을 바꾸지 않는 `Activity`(커밋, 푸시, 읽기 점검, 리뷰)의 시작·실행·실패·취소·미정산 종료.
2. 같은 `Task`를 지명한 새 `Attempt`가 `prepared` 또는 `running` 상태로 열리는 것.
3. 같은 `Task`를 지명한 `Attempt`가 대상 파일을 바꾸지 않은 채 **무변경 완료**되는 것(기존 `#applyEvaluated` `src/runtime/controller.ts:3529-3545` 보존 동작 유지; 다중 결과 레인에서 `name: lane.name`으로 띄운 `Attempt`가 최소 1개 결과를 성립시키고 다른 미접촉 `pending` 결과는 바이트 변경 없이 남겨 둔 경우, 그 미접촉 행은 `pending`을 유지한다).
4. 같은 `Task`를 지명한 `Attempt`가 **실패·취소(`#applyBlockedAttempt`, `:3592-3638`), 캡처 불능(`#applyUnusableAttempt`, `:3641-3684`), 전달 실패(`closeUndeliveredAttempt`, `:2461-2482`), 또는 실행 종료 시 미정산(`#dropUnchangedEndedTurns` · `#closePendingAttempts` / `#reopenRows`, `:6008-6064`)**으로 끝나는 것:
   - **판정용 기준선과 시도 시작 스냅샷(`attemptSnapshot`) 분리**: `prepareAttempt`는 판정용 기준선(`ensureBaselineForLane` → `prepared.baseline`)과 별도로 시도 시작 직전 스냅샷을 지금처럼 한 번 찍어 `PreparedAttempt.attemptSnapshot`에 둔다. `#writePlaceUnchanged`(`:2485-2500`)는 오직 이 `attemptSnapshot`과만 비교하여 "이 시도가 파일을 바꿨는가"를 판별하고 수용 판정에는 쓰지 않는다.
   - **동기 함수 무읽기 및 성립 행 보존 규칙**:
     - 미전달 종료(`closeUndeliveredAttempt`)와 실행 종료 전 정리(`#dropUnchangedEndedTurns` — `prepared.turnEnded === true`이거나 지명 행이 모두 성립 상태인 열린 시도)에서 `attemptSnapshot` 대비 무변경이면 배정을 드롭해 **어떤 행도 건드리지 않는다**.
     - 바이트가 바뀌었거나 정산에서 실패·취소·캡처 불능으로 끝난 경우(`#applyBlockedAttempt`, `#applyUnusableAttempt`, `#reopenRows`)에는 동기 파일 읽기를 넣지 않고 **`pending`·`unmet` 행만 `unmet`(재시도 소진 시 `remedy: "retry"`, 실행 종료 중도 절단 시 `finalized: "unsettled"` — `tests/controller.test.ts:3965`, `:4026`, `tests/real-run-replay.test.ts:755` 불변식 유지)으로 쓰며, 이미 `accepted` 또는 `reviewable`인 성립 행은 그대로 둔 채 다음 비동기 트리 관측(`#refreshTreeResults` C1 및 실행 종료 `:6148` `#revokeUnlocatedAccepted`)에 맡긴다**.
5. **실패·취소된 시도가 남긴 바이트의 후속 관측**: 4.2절(작성자를 묻지 않고 현재 트리와 독립 리뷰로 판정) 원칙에 따라, 실패·취소된 시도가 디스크에 남긴 바이트도 다음 관측(`#refreshTreeResults`)에서 현재 트리로 판정한다(행 단위 수용은 선언된 기계 기준 `contains`·`check`, 트리가 바뀐 실행의 최종 `verified`는 독립 리뷰가 결정).

### 5.3 레인 키 순서 울타리(`laneAttempt` · `settledEpoch` · `own.settled`) 전수 대조와 결과 단위 전환

`src/runtime/controller.ts`에서 `laneAttempt`가 쓰이는 13개 구역(17회 매칭)과, `laneAttempt`라는 이름을 쓰지 않지만 레인 이름을 키로 삼아 시도 대체·보류·정산을 다루는 8개 지점을 모두 합쳐 아래 표로 확정한다. `OwnRun`에는 `resultEpoch: Map<string, number>`와 `settledResultEpoch: Map<string, number>`를 추가하고, `own.settled` 맵의 키는 레인 이름에서 **`dispatch` ID**로 바꾼다.

| 위치 (`src/runtime/controller.ts`) | 소속 함수·필드 | 현재 역할 | v2 처리 (유지 / 결과·디스패치 단위 전환) |
|---|---|---|---|
| `:1056`, `:1774` | `OwnRun.laneAttempt` / `settledEpoch` 선언·초기화 | 레인별 최신·정산 epoch 저장 | **병설**: `laneAttempt`·`settledEpoch` 유지 + `resultEpoch`·`settledResultEpoch` 맵 추가 |
| `:2376` | `prepareAttempt` | 새 시도 시작 시 `laneAttempt` 갱신 | **병설**: `own.laneAttempt.set(lane.name, epoch)` 유지 + `prepared.results` 각 `r.id`에 `own.resultEpoch.set(r.id, epoch)` 기록 |
| `:2422-2427` | `#dropAttempt` (`retryTaken` 승계) | 폐기된 배정의 1회 재시도 권한을 같은 레인의 후속 열린 배정으로 이관 | **유지**: 재시도 권한(`RetryGrant`)은 레인 경로(`route`) 단위이므로 같은 레인 이관 유지 |
| `:2429`, `:2432-2433` | `#dropAttempt` (`laneAttempt` 롤백) | 전달 전 폐기 시 `laneAttempt` 롤백 | **병설**: `laneAttempt` 롤백 유지 + 각 `r.id`에 대해 남은 열린 `Attempt`와 `settledResultEpoch` 기준 `fenceAfterDiscard` 롤백 |
| `:2466`, `:2476` | `closeUndeliveredAttempt` | 미전달 종료 시 상위 시도 대체 확인 및 `settledEpoch` 기록 | **전환 (`WP12a`)**: `#writePlaceUnchanged`는 `attemptSnapshot`과 비교(`WP11`)하고, `prepared.results.every(r => prepared.epoch < (own.resultEpoch.get(r.id) ?? 0))`일 때만 대체로 간주; 미전달 변경 시 `settledEpoch`와 각 `r.id`의 `settledResultEpoch` 함께 갱신 |
| `:2517-2519` | `settleAttempt` (구버전 열린 배정 삭제 루프) | 같은 레인의 더 낮은 `epoch` 열린 배정을 일괄 삭제 | **전환 (`WP12a`)**: `older.lane === prepared.lane && older.epoch < prepared.epoch`이면서 **`older.results`의 모든 결과 ID가 `prepared.results`에 포함될 때만** 삭제(`r2` 정산이 아직 열려 있는 `r1` 배정을 지우지 않게 보호)하고, 지운 구버전 배정의 `DispatchRecord`는 `unsettled`로 전이 |
| `:2526`, `:2529`, `:2530` | `settleAttempt` (입구 울타리 및 `settledEpoch`) | 구버전 시도 정산 차단 | **전환**: `prepared.results` 중 `prepared.epoch >= (own.resultEpoch.get(r.id) ?? 0)`인 최신 결과 부분집합이 하나라도 있으면 그 결과들만 정산 진행하고 `settledResultEpoch` 갱신(모두 구버전일 때만 반환) |
| `:2586`, `:3796`, `:3801` | `settleAttempt` · `#evaluateAttempt` (`own.settled` 저장·삭제) | 레인 이름 키로 마지막 정산 시도 1개만 보관 | **전환**: `own.settled` 키를 `prepared.lane`에서 **`prepared.dispatch`**로 변경하여 같은 레인의 `r2` 정산이 지연 검사 대기 중인 `r1` 정산을 덮어쓰지 않게 함 |
| `:2609` | `#noteLedgerChange` | 구버전 시도의 정산 알림 억제 | **전환**: `prepared.results` 중 최신 `resultEpoch`를 유지한 결과들에 대해서만 미수용 알림 생성 |
| `:2627` | `#unstartedLanes` | `own.settled.has(candidate.name)`로 시작 이력 확인 | **전환**: `[...own.settled.values()].some(s => s.prepared.lane === candidate.name)`으로 조회(`own.settled` 키 전환과 같은 묶음에서 변경) |
| `:3794` | `#evaluateAttempt` | 비동기 증거 읽기 도중 새 시도 진입 차단 | **전환**: 증거 읽기 후 최신 `resultEpoch`를 유지한 결과 항목만 `#applyEvaluated`에 전달 |
| `:3891`, `:3905` | `#hasDeferredCheck` · `#refreshCheckedResults` | 지연 검사 대기·재평가 시 구버전 차단 | **전환**: `own.settled`(디스패치 키) 항목 중 최신 `resultEpoch`를 유지한 결과가 하나라도 있으면 재평가 수행(모두 구버전/만료면 해당 `dispatch` 키 삭제) + `own.treeCheckDeferred` 함께 확인 |
| `:6741`, `:6784` | `prepareAdmission` · `#admissionCurrent` (격리 통합) | 스폰 직후 동기 통합 수락 시 현재 디스패치 확인 | **유지**: 같은 레인은 `lane-busy`로 한 번에 하나만 열리므로 `laneAttempt` 그대로 정확히 동작 |
| `:6959` | `#sealStale` (격리 후보 신선도) | 더 새 시도가 나온 격리 후보를 `stale`로 표시 | **전환**: `subject.results.length > 0`이면 소속 결과들의 `resultEpoch` / `settledResultEpoch`와 비교하여 같은 레인의 다른 결과 시도가 앞선 후보를 `stale`로 만들지 않게 함(무결과 레인은 기존 `laneEpoch` 유지) |
| `:7692-7693`, `:7785` | `#evaluateIntegrated` · `#onIntegrationReceipt` | 격리 후보 통합 영수증 반영 시 정산 조회 및 구버전 차단 | **전환**: `own.settled.get(admitted.admission.key.dispatch)`로 해당 디스패치 정산을 정확히 찾고, 대상 `changes` 각 결과의 `resultEpoch` 기준으로 최신 여부를 확인 |

---

## 6. 후속 지시와 교체

### 6.1 기본 경로: 같은 워커에 후속 지시 (`write agent://<id>`)

- 워커가 제출한 결과가 `unmet`이거나 리뷰어로부터 수정 지적이 나왔을 때, 해당 워커가 살아 있고 정리·중지되지 않았으면(`cleanedAt === undefined`, `stop === undefined`) **새 `task` 스폰 대신 `write agent://<id>`(또는 `agent://<laneName>`, `agent://<resultId>`)로 수정 지시를 보내는 것이 기본 경로**다.
- 워커는 이미 읽은 코드 맥락과 도구 출력을 세션에 유지하므로 탐색 비용을 다시 쓰지 않으며, 3.3절 규칙에 따라 직전 `targetResults` 계약이 이어진다.
- `[storm:계약]` 블록은 `contractDigests`(`src/extension.ts:4898-4904`)가 같은 워커에 동일 다이제스트로 이미 전달했으면 다시 붙이지 않고, 계약이 바뀌었을 때만 재첨부한다.

### 6.2 새 워커 스폰(교체)이 필요한 경우

1. 이전 워커가 G2 모델 불일치·G3 예산 초과·호스트 오류로 중지(`stopped`)되었거나, 이전 실행 종료 정리(`cleanedAt`)로 깨울 수 없을 때(`src/policy/followup.ts:47-55`).
2. 긴 시행착오로 워커 컨텍스트가 잘못된 가설에 오염되어 깨끗한 세션에서 새로 시작하는 편이 나을 때.
3. 격리 모드에서 서로 다른 구현 후보를 별도 체크아웃으로 만들어 비교(`storm candidates` / `storm integrate`)하려 할 때.
4. 구현은 끝났고 **다른 역할·성격의 일**(독립 리뷰어 스폰, 커밋·푸시용 보조 `Activity` 스폰)을 맡길 때 — 이는 교체가 아니라 별개의 `Activity`다.

### 6.3 기록과 알림 규칙 (거절 없음)

- 같은 `result.id`를 수행했던 이 실행의 미정지·미정리 유휴 워커(`prevAgentId` — 스폰 수락이 `RunLanes.#admit` `src/runtime/lanes.ts:1869`에서 먼저 레인 핸들을 덮어쓰므로 `agentForLane`이 아니라 **`RunRecord.dispatches`의 같은 결과 직전 배정 기록**과 `deps.agents` 생존 상태에서 읽음)가 있는데 감독이 같은 `result.id`(또는 그것을 포함한 레인)를 지명해 **새 워커(`newAgentId`)를 `task`로 스폰**하더라도, G1–G4 위반이 아니므로 **거절하지 않는다**.
- 대신 `prepareAttempt`가 다음 두 가지를 남긴다.
  1. **장부 기록**: 새 `DispatchRecord`에 `replacedAgentId: prevAgentId`를 적고, `RunRecord.replacements` 카운터를 1 올린다.
  2. **감독 알림 한 줄(`own.notices`, `own.replacementNoticed`로 결과당 1회)**:
     `[storm:결과] 결과 '<resultId>'에 기존 워커(agent://<prevId>) 대신 새 워커(agent://<newId>)를 배정했습니다. 이어 가는 보완은 write agent://<id>가 맥락과 비용을 아낍니다.`

---

## 7. 감독과 워커가 받는 문구 변경

### 7.1 `omp` 19.2.1에서 `worker_done`을 대신하는 구조와 한계

| Orca 요소 | Storm (`omp` 19.2.1) 대응 수단 | 한계와 보완 |
|---|---|---|
| 배정 범위·완료 조건 전달 | `Attempt` 시작·계약 변경 시 주입하는 `[storm:계약]` 블록 (`src/runtime/contract-text.ts:263-301`) | `Activity`에는 결과 계약을 붙이지 않아 허위 의무 부여를 막음 |
| 리뷰어 완료 보고 | `storm-reviewer`의 `structured: true` + `yield` 페이로드 (`agents/storm-reviewer.md:5-80`, `src/extension.ts:5501-5506`) | 호스트가 스키마를 강제하므로 `overall_correctness`·`findings`·패킷 `results`를 결정론적으로 파싱 가능 |
| 일반 워커 완료·막힘 보고 | 호스트 종결 봉투(`SingleResult` / `async-result` / `wait` 종결 행)의 최종 응답 `rawOutput` + 호스트 아티팩트(`patchPath`, `outputPath`) (`src/runtime/attempt-collector.ts`, `attempt-report.ts`) | 일반 워커에 전역 `structured: true`를 걸면 자유 도구 루프나 부분 보고가 스키마 오류로 유실될 수 있어 강제하지 않음. `[storm:계약]` 말미에 보고 항목을 지시하되, 수용 여부는 응답 문구가 아니라 실제 파일·검사·독립 리뷰로 판정함 |
| 실행 중 질문·조향과 침묵 구분 | 워커가 막힌 점을 최종 응답에 적어 턴을 마치면 감독이 `write agent://<id>`로 답해 재개; 실행 중 여부는 `RunLanes`와 `AttemptCollector`가 호스트 job 생존 여부로 추적 | `omp` 호스트에는 워커가 부모에게 보내는 비동기 `write agent://parent` 메시지가 있으나(`docs/design.md:84`), 이는 턴 종결 보고가 아니므로 Storm은 완료·수용 근거로 세지 않고 호스트 종결 봉투만 정산 근거로 쓴다(`worker_done` 전용 채널은 호스트에 없음). 또한 호스트 job이 살아 있는 동안의 무출력(침묵)은 종료가 아니다 |

### 7.2 감독이 받는 문구 변경

1. **`storm plan` 응답 및 계획 보기 힌트 (`LANE_ADDRESS_HINT`, `src/runtime/contract-text.ts:82`; 참조처 `src/tool/storm-tool.ts:659`, `src/tool/plan-view.ts:101`)**
   - 변경 전 (`src/runtime/contract-text.ts:82` 원문):
     `레인 이름은 이 실행이 그 레인을 스폰한 뒤 agent://<레인 이름>으로 부를 수 있습니다. 호스트가 붙인 실제 핸들은 결과의 agent와 storm status에 나옵니다.`
   - 변경 후:
     `결과를 만들거나 고치는 task는 name에 레인 이름(또는 개별 결과 id)을 그대로 적으세요(미지정·다른 이름은 판정과 무관한 보조 활동으로 기록됨). 스폰한 뒤 보완·후속 지시는 새 스폰 대신 write agent://<레인 이름>(또는 agent://<결과 id>, 실제 핸들은 결과의 agent와 storm status에 표시)으로 이어 가세요.`

2. **정산·라운드 상태 알림 한 줄 (`src/runtime/lanes.ts:740` `ledgerNotice`, `src/runtime/rounds.ts` `buildRoundMessage`, `src/runtime/unplanned.ts`)**
   - **미충족 결과 안내 (`ledgerNotice`)**: 결과 행이 `unmet`로 남아 있을 때 `ledgerNotice`가 이미 인자로 받는 `input.lane`을 그대로 써서 `새 워커를 띄우지 말고 write agent://<레인 이름>으로 보완 지시를 보내 이어 가세요.`를 덧붙인다(별도 핸들 배선 불필요).
   - **감독 편집·비시도 트리 관측 안내 (`buildRoundMessage` / `#refreshTreeResults`)**:
     - 라운드 메시지(`<storm-run>` 블록)는 기존 줄처럼 영어로 쓴다.
     - 감독 편집 리뷰 안내(`directorReview`): 사용자 제외가 아닌 선언 결과가 모두 `reviewable`·`accepted`이고, 그중 `reviewable` 행이 하나 이상이며, 그 가운데 하나 이상이 `observedAfter.kind === "director-edit"`이면 `#directorReviewReady`가 참이 된다. 이때 `Every declared result is reviewable in the current tree (from the director's own edit). No implementation worker rerun is needed; have an approved reviewer verify the current tree.`를 덧붙인다.
     - 시도 밖 변경 관측(`treeObserved`): 이번 라운드의 `round-check` 관측이 새로 `reviewable`·`accepted`로 세운 결과 id(`own.treeObserved`)를 최대 3개까지 결과마다 한 줄씩 적는다. 문구는 ``Result `<id>` changed in the current tree (observed outside any attempt; author unknown).``이다. 그 밖의 id는 적지 않고 라운드 판정에만 쓴다. `director-edit` 관측분은 넣지 않는다.
   - **보조 활동(`Activity`) 정산 시 이름 지정 힌트 (`activitySettlementNotice`)**:
     지명 없는 `Activity`가 정산되었을 때, 같은 역할에 아직 `pending`/`unmet`인 `answer`·격리 `artifact` 결과가 있거나 `pending` 상태인 비리뷰 무결과 계획 레인이 있으면 1줄 안내를 덧붙인다:
     `공식 결과 '<resultId>' 제출이나 계획 레인 '<laneName>' 완료가 목적이면 task의 name에 그 이름을 정확히 적어 보내세요.`
   - **쓰기 순서 대기 안내 (`WRITE_ORDER_CHECK`, `src/runtime/lanes.ts:1057`)**:
     기존 문장(`끝났는지는 wait 도구나 완료 알림으로 먼저 확인하고, 그 전에 같은 호출을 되풀이하지 마세요.`) 뒤에 `응답이 아직 없어도 호스트에서 실행 중이면 종료된 것이 아닙니다.`를 보강한다.

- **표시 원칙 (0.35.0 후속):** 이름 없이 배치된 보조 활동은 정상 작업이므로 `/storm status`와 종료 카드가 `보조 활동 N건`으로 사실 줄에 적고, 위험 목록(`▲ 주의`)이나 카드 톤에 넣지 않는다. 아무도 시키지 않은 도착과 사용자 지시·정지는 지금처럼 주의로 남긴다. 승인된 리뷰어의 배치가 결과를 지명하지 않았더라도 그 판정은 레인 이름과 무관하게 리뷰로 세며, 배치가 정한 격리 여부는 스폰 기록의 `isolated` 사실로 남겨 변경 위치(`shared`/`outside`/`unknown`)와 계획 밖 배치 경고를 기록대로 판정한다. 내부 기록 값 `"out-of-plan"`과 필드 이름은 호환을 위해 그대로 둔다.

### 7.3 워커가 받는 계약 블록 변경 (`src/runtime/contract-text.ts`)

- **적용 대상**: `targetResults.length > 0`인 `Attempt`에만 `[storm:계약]` 블록을 붙인다. 지명 없는 `Activity`와 결과 없는 레인(`review` 등)에는 붙이지 않는다(사적 격리 `Activity`에만 기존 격리 배치 안내 1줄 유지, `src/extension.ts:4513`, `:4908`).
- **내용 변경**:
  1. `LaneContractOptions`에 `targetResults?: readonly string[]`를 추가해, 단일 결과 지명 시 레인 전체가 아니라 **지명된 그 결과만** 렌더링한다.
  2. 블록 마지막에 완료 보고 규칙 상수(`CONTRACT_REPORT_NOTE`) 1줄을 추가한다:
     `보고: 마칠 때 바꾼 파일(path:줄), 실행한 확인 명령과 종료 코드, 못 한 부분(막힌 이유)을 첫머리에 적으세요. 완료 선언만으로는 수용되지 않으며 Storm이 파일·검사·독립 리뷰로 판정합니다.`

---

## 8. 기록 스키마 변경과 이전 기록 읽기 방침

### 8.1 가산적(Additive) 스키마 확장 원칙

`RunRecord.schema` 값은 `"storm.run/v1"`을 그대로 유지한다(`src/types.ts:959`, `src/runtime/controller.ts:1737`). `readRun`(`src/runtime/run.ts:75-83`, `:179-184`)을 비롯한 모든 기존 리더가 파일을 거부하지 않도록 **선택 필드만 추가**하고 `workModel?: 2`로 구분한다.

### 8.2 추가·변경되는 타입 정의 (`src/types.ts`)

```ts
export type DispatchState = "prepared" | "discarded" | "running" | "settled" | "unsettled";
export type DispatchOutcome = "completed" | "failed" | "cancelled" | "stopped";

/** 결과를 지명한 Attempt 배정(초기 스폰·후속 지시·허브 턴)의 수명 기록. */
export interface DispatchRecord {
	dispatchId: string;
	kind: "attempt";
	state: DispatchState;
	/** state === "settled"일 때의 하위 종결 결과. */
	outcome?: DispatchOutcome;
	agentId: string;
	role?: RoleId;
	lane: string;
	/** 이 배정이 명시적으로 지명한 결과 ID 목록(1개 이상). */
	targetResults: string[];
	/** 후속 지시로 이어받은 직전 dispatchId. */
	inheritedFrom?: string;
	/** 같은 결과에 살아 있는 유휴 워커가 있었는데 새 스폰으로 교체한 경우 이전 워커 ID. */
	replacedAgentId?: string;
	startedAt: string;
	settledAt?: string;
	/** 호스트 정산 시도 ID(있는 경우). */
	attemptId?: string;
}

/** 이 내용 버전이 어떤 점검 직후 처음 관측되었는가(작성자의 증명이 아님). */
export interface ResultObservationSource {
	kind: "attempt" | "director-edit" | "round-check";
	dispatchId?: string;
	agentId?: string;
}
```

기존 레코드에 추가·확장되는 선택 필드는 다음과 같다.
- `RunRecord` (`src/types.ts:959`):
  - `workModel?: 2`
  - `dispatches?: DispatchRecord[]` (`Attempt` 전용 배정 이력, 상한 최대 256개; 초과 시 가장 오래된 종결 항목부터 정리하고 `dispatchesOmitted?: number`에 누락 수 기록. `prepareAttempt`에서 `running`으로 생성하고 `#dropAttempt`에서 `discarded`, `settleAttempt` 본 처리에서 `settled` + `outcome`, `settleAttempt` 구버전 삭제 루프(`:2517-2519`)·`closeUndeliveredAttempt`·`#dropUnchangedEndedTurns`·`#closePendingAttempts`에서 `unsettled`로 전이한다. `Activity`는 중복 저장 없이 기존 `spawns`·`unplanned`가 담당한다.)
  - `replacements?: number` (같은 결과에 살아 있는 유휴 워커 대신 새 워커를 스폰한 누적 횟수)
- `SpawnRecord`:
  - `dispatchKind?: "attempt" | "activity"`
  - `targetResults?: string[]` (같은 프로세스 안에서 후속 지시 `write agent://<id>` 및 `agent://<resultId>`가 상속·역참조하는 근거)
- `RunResult` (`src/types.ts:893`):
  - `origin?: "plan" | "attempt" | "review" | "tree"` (`"tree"` 추가: `Attempt` 없이 트리 관측으로 `reviewable` 또는 기계적 `accepted`가 된 상태; 리뷰 통과 시 `"review"`가 되고, C7 트리 이동 강등 시 `observedAfter?.kind === "director-edit" || observedAfter?.kind === "round-check"`일 때만 `"tree"`, 그 밖에는 기존과 동일하게 `"attempt"`로 복귀)
  - `observedAfter?: ResultObservationSource` (관측 계기만 기록하며 실제 작성자의 증명으로 쓰지 않는다)
  - **시도 없는 관측의 `attemptId` 규칙**: `#acceptedLocation`(`src/runtime/controller.ts:2192`)과 `checkpoint-import.ts`(`:133-134`, `:365-366`), `ATTEMPT_REF`(`src/runtime/attempt-report.ts:37`)를 그대로 통과하도록 비시도 트리 관측 행은 **`"tree:<runId>"`**를 `attemptId`에 기록한다.

### 8.3 이전 기록(`v1`) 이중 읽기와 이어 가기(`continue`) 방침

1. **`v1` 기록 읽기 (`workModel` 미존재)**:
   - `readRun`, `closeoutHandoff`, `summarizeRun`, `revalidateCheckpointProof`는 새 선택 필드가 없어도 기존 필드만으로 동일하게 동작하며, 디스크의 이전 JSON은 다시 쓰지 않는다.
   - `observedAfter`가 없는 `v1` 기록의 행은 C7 트리 이동 강등 시 기본값 `"attempt"`로 복귀하므로 거짓 `directorEdit`를 세우지 않는다.
2. **이어 가기(`continue` / `#restoreCheckpoint`)에서 `runBaseline` 미승계**:
   - 이전 실행 종료와 이어 가기 사이에 사용자가 직접 파일을 고쳤거나 `git pull`로 새 커밋이 들어올 수 있고, 새 실행의 `own.base`는 현재 `HEAD`를 가리킨다(`src/runtime/controller.ts:1628`).
   - 따라서 **`runBaseline`은 승계하지 않는다**. 이전 실행이 이미 입증해 둔 `reviewable`·`accepted` 행은 지금처럼 행의 `proof`를 현재 트리 바이트와 대조해 복원(`revalidateCheckpointProof`, `src/runtime/checkpoint-import.ts:350`; `restoredChange`, `src/runtime/controller.ts:5316`)하고, `pending`·`unmet`이던 행은 새 실행의 시작 기준선에서 다시 출발한다.

---

## 9. 일반 회귀 시나리오를 새 모델로 걸어 보기

전제 조건은 다음과 같다.
- 계획 구성: 구현 레인 `UpdateGuide`(`role: "implementer"`, `files: ["docs/guide.md"]`, 공식 결과 `update-guide` 1건 — `kind: "change"`, `path: "docs/guide.md"`, `contains`/`check` 없음) 1개 + 리뷰 레인 `ReviewGuide`(`role: "reviewer"`, 결과 없음) 1개.
- 작업 흐름: 감독이 먼저 `docs/guide.md`를 직접 편집한 뒤, 검증·커밋 준비·커밋·독립 리뷰·푸시를 워커에게 차례로 맡긴다.

### 9.1 같은 감독 행동 순서에서 지금 모델과 새 모델 비교

| 단계 | 감독 행동 | 지금 모델 (기존 Storm) | 새 모델 (v2) 배정 분류와 판정 |
|---|---|---|---|
| 1 | 감독이 `docs/guide.md`를 직접 편집하고 그 메시지 턴이 끝남 | 편집은 허용되나 결과 행은 계속 `pending` | 그 메시지의 `turn_end`에서 `releaseDirectorHolds`가 예약을 푼 직후 `refreshDirectorTree`가 `runBaseline` 대비 최종 바이트 변경을 관측 → `update-guide`가 **`reviewable`** (`origin: "tree"`, `observedAfter.kind: "director-edit"`) |
| 2 | 감독이 고친 문서를 "수정하지 말고" 검증하도록 워커 배정 | 역할 추측으로 `UpdateGuide`의 **`Attempt`**로 묶임 → 시도 직전 기준선과 바이트가 같아 **`unmet`("바뀐 내용이 없습니다")** | 레인·결과 이름을 지정하지 않았으면 읽기 **`Activity`**; 설령 `UpdateGuide`나 `update-guide`를 지정해 **`Attempt`**가 되었더라도 `runBaseline` 대비 이미 변경된 상태이므로 **`reviewable` 유지** |
| 3 | 리뷰어 후속 `bash`가 실행 중일 때 커밋 보조(`CommitHelper`, 레인 이름과 다름) 배정 | 역할 추측으로 `UpdateGuide`에 자동 귀속 + G1 쓰기 순서로 거절 | 레인·결과 이름과 다르므로 **`Activity`**로 분류(구현 레인 미귀속). 리뷰어 `bash`가 실행 중이므로 **G1 쓰기 순서 거절은 정당하게 그대로 동작**하되, 결과 행에는 영향 없음 |
| 4 | 커밋 워커 배정 | 역할 추측으로 `UpdateGuide`의 새 **`Attempt`**가 됨 → 커밋은 끝나지만 시도 중 파일 바이트가 바뀌지 않아 결과는 계속 **`unmet`** | **`Activity`**로 실행·정산. 커밋은 작업 트리 바이트와 `own.base` 대비 `treeFingerprint`를 바꾸지 않으므로 **`reviewable` 그대로 유지** |
| 5 | 게이트가 변경을 보도록 구현 워커를 띄워 문장을 다시 수정 | 시도 직전 기준선을 넘기기 위해 이 추가 **`Attempt`**가 강제된 뒤에야 `reviewable` 도달 | **불필요(생략됨)** — 1단계 감독 편집 턴 종료 시점부터 이미 `reviewable` 상태임 |
| 6 | 독립 리뷰어 배정 (`ReviewGuide` 이름 지정 또는 이름 생략) | 이름 생략 시 역할 추측으로 묶여 통과 → `accepted` | 두 경우 모두 **`Activity`**. 승인된 무변경 리뷰어의 판정이 도착하는 즉시 `ReviewGuide` 레인도 `done`으로 판정되어 이름을 생략해도 `lanes` 미완료에 걸리지 않으며, 현재 `treeFingerprint`에 `overall_correctness: "correct"` 판정으로 `update-guide`가 **`accepted`**(`origin: "review"`, `reviewTree` 결속)로 승격 |
| 7 | 최종 푸시 워커 배정(이 레인의 새 시도가 아님을 의도) | 역할 추측으로 `UpdateGuide`의 새 **`Attempt`**가 됨 → 열린 시도나 중단이 수용을 덮어쓸 위험(`#reopenRows` / `#applyBlockedAttempt`) 때문에 감독이 `?progress`로 중지해야 함 | 이름이 다르므로 **`Activity`**. 푸시 셸은 경로 편집 집계를 올리지 않고(`src/extension.ts:5508`) `treeFingerprint`도 그대로이므로 C7에 걸리지 않으며, 설령 레인 이름을 적었더라도 5.2절에 따라 파일 바이트가 그대로인 한 **`accepted`가 절대 뒤집히지 않음** |

### 9.2 수용에 필요한 워커 수 비교

- **지금 모델**: 감독이 이미 파일을 고쳤음에도 검증·커밋·억지 재수정·리뷰·푸시 배정이 모두 구현 레인 시도로 얽히며 5개 이상의 워커가 소모되고, 수용 이후의 보조 푸시조차 판정을 위협한다.
- **새 모델 — 경로 A (감독이 직접 편집한 뒤 검증·커밋·푸시를 맡기는 경우)**:
  1. 감독 경로 편집 턴 종료(`turn_end`) → `update-guide = reviewable` (`Attempt` 0개). 결과 보유 레인의 유일한 결과가 `reviewable`이므로 `#planLanes`가 구현 워커 스폰을 요구하지 않는다.
  2. `storm-reviewer` (**`Activity`** 1개, `ReviewGuide` 이름 유무 무관) → 현재 트리 독립 리뷰 통과만으로 **`update-guide = accepted`** (**수용까지 필요한 워커 1개**).
  3. 그 앞뒤로 검증·커밋·푸시 워커를 맡기더라도 모두 **`Activity`**로 돌며 `reviewable`/`accepted` 판정과 `treeFingerprint`를 흔들지 않는다.
- **새 모델 — 경로 B (감독이 직접 편집하지 않고 구현부터 워커에 맡기는 경우)**:
  1. `update-guide` (`storm-implementer`, **`Attempt`** 1개): 파일 수정 후 `reviewable` 도달. 커밋·푸시가 필요하면 새 스폰 대신 같은 워커에 `write agent://update-guide` 후속 지시로 이어 간다.
  2. `storm-reviewer` (**`Activity`** 1개): 독립 리뷰 통과 → `accepted` → `verified` 종료.
  - **수용 및 마무리까지 총 워커 2개 (`Attempt` 1 + 리뷰 `Activity` 1)**.

---

## 10. G1–G4와의 상호작용 점검표

| 보장 | 기존 코드 근거 | v2 변경과 맞물리는 지점 | 보장이 그대로 유지되는 이유 |
|---|---|---|---|
| **G1. 쓰기 순서와 범위** | `src/runtime/lanes.ts:1009-1032` (`writeScope`), `:1664-1675` (`#reaped`), `:1693-1786` (`place`), `:2026-2143` (`lane-busy` · `#reserveWrite` · `#pruneWrites`), `:2765-2901` (`checkFollowUp`), `src/runtime/arbiter.ts` (`directorEditWait`), `src/policy/unplanned-spawn.ts:92-219` | 보조 배정이 `Activity`가 됨; 결과 ID 단일 지명 `Attempt` 추가; `#refreshTreeResults` 추가 | `Activity`는 `classifyUnplannedItem`을 통해 `RunLanes`의 동일한 쓰기 예약 테이블에 들어가며 독점 `unknown` 예약을 `#reaped`까지 유지한다. 결과 ID로 지명한 `Attempt`도 쓰기 예약 키(`lane:<name>`), `lane-busy` 차단, `#reaped` 해제 시점을 레인 단위로 그대로 유지한다. `#refreshTreeResults`는 `director-path` 예외 없이 활성 쓰기 예약이 겹치는 경로를 건너뛰며 감독 편집은 `turn_end` 예약 해제 직후에 관측한다 |
| **G2. 승인된 팀과 모델** | `src/policy/spawn.ts` (`decideSpawn`, `usableRole`), `src/policy/model-check.ts` (`checkChildModelAgainst`), `src/extension.ts:4722-4738`, `:5089-5094` | `Attempt` / `Activity` 분리, 이전 실행 워커의 정확한 레인 이름 일치 재수용, `agent://<resultId>` 별칭 | 모든 `Dispatch`는 승인된 역할·에이전트·모델과 동시 상한 검사를 통과해야 하며, 이전 실행 워커가 동일 이름 계획 레인으로 들어올 때도 현재 팀 설정으로 `authorityFor`를 새로 계산한다 |
| **G3. 예산과 한도** | `src/runtime/ledger.ts`, `src/runtime/paid-attempt-adapter.ts`, `src/policy/spend-close.ts`, `src/runtime/rounds.ts` (`decideRound`) | `Activity` 분리, 기존 워커 후속 지시 유도 | `Activity`의 모든 모델·사이드 호출 비용도 동일한 `LedgerRun` 예산에 합산되며, 예산 초과 시 `block-spawns` / `stop`과 라운드·시간·무진전 한도가 동일하게 작동한다 |
| **G4. 세션과 파일 소유권** | `src/runtime/lease.ts` (`acquireRunLease`), `src/runtime/result-evidence.ts:556` (`readContained`), `src/tool/storm-tool.ts:605` (`planPreviewReply`), `src/runtime/planless.ts` (`stoppedInTurn`) | `#begin`·`setPlan`에서의 `runBaseline` 포착, 이어 가기 시 `runBaseline` 미승계 | 실행 쓰기 잠금(`RunLease`), 프로젝트 루트 밖·심볼릭 링크 차단(`readContained`, `retainedArtifact`), `omp` 계획 모드 미리 보기 무부작용, 중단 후 같은 턴 자동 재개 금지, 실행 간 외부 변경 비승계가 모두 유지된다 |
| **기록 규칙 및 레거시 계획 호환** | `docs/design.md:20-26`, `src/runtime/result-evidence.ts:894-902`, `src/runtime/controller.ts:3951-3960`, `:5881-5960`, `src/runtime/rounds.ts:564-565` | 실행 시작·선언 기준선, 감독 편집 관측, C7 트리 결속, 리뷰 레인 완료 판정 | `contains`·`check` 같은 기계 기준이 없는 행은 독립 리뷰 없이 `accepted`가 되지 않으며, 기계 기준으로 행이 `accepted`가 되더라도 트리가 바뀐 실행의 최종 `verified` 판정은 항상 현재 트리 독립 리뷰를 요구한다(이어 간 실행에서도 감독·트리 관측 행 복원 시 `directorEdit: true` 유지). 리뷰로 수용된 공유 `change`·공유 `artifact`는 트리가 바뀌면 C7에 의해 즉시 `reviewable`로 내려가고, 리뷰 레인도 실제 리뷰 판정 도착 전에는 `pending`이며 그 밖의 무결과 레거시 레인은 기존 정산 요구를 그대로 유지하므로 결과가 하나도 없는 이전 형식 계획(무변경 감사 계획 포함)의 완료 판정도 바뀌지 않는다 |

---

## 11. 테스트 계획

모든 테스트는 `node_modules/.bin/bun test --preload ./tests/native-profile.ts <파일들>`로 실행하며, 각 항목은 12.2절의 작업 묶음에 1:1로 배정한다.

### 11.1 묶기 규칙·후속 지시·무결과 레인 시험 (`WP2`, `WP4`, `WP8`, `WP10`, `WP14a`)

- **우선순위와 단일 결과 지명 (`WP4`, `WP2`)**: `name === lane.name`이 미제외 결과 전체 `Attempt`로, `name === result.id`가 `targetResults: [result.id]` 단일 결과 `Attempt`로 묶이며, 교차 이름 충돌 시 거절 없이 `lane.name`이 우선하고 `storm plan` 응답에 알림이 붙음을 검증한다.
- **역할 불일치·정형 레인 무거절 유지 (`WP4`)**: 다른 역할의 레인 이름이나 `result.id`(결과 전용 안내 문구), 또는 `job` 레인 이름을 적은 항목은 거절되지 않고 `[storm:무계획]` 알림과 함께 `Activity`(`lane: undefined`)로 배치됨을 검증한다.
- **역할 추측 제거와 `CommitHelper` (`WP4`)**: 구현 레인이 1개뿐인 계획에서 `name: "CommitHelper"` 또는 `name` 생략으로 `storm-implementer`를 스폰하면 `Activity`로 분류되고 새 `Attempt`를 열지 않음을 검증한다.
- **이전 실행 워커 후속 지시 (`WP8`)**: 이전 실행 워커의 디스크 승인 기록 `lane`이 현재 계획 레인 이름과 정확히 일치하면 그 레인에 묶여 통과하고, 일치하는 레인이 없거나 이전 실행 계획 밖 워커이면 기존 거절 코드(`[storm:lane]`)가 그대로 반환됨을 검증한다.
- **`agent://<resultId>` 주소 해석과 대소문자·예약어 규칙 (`WP8`)**: `tool_call`과 `tool_result` 모두에서 `에이전트 ID → 레인 이름 → 정확 일치 결과 ID → 유일 대소문자 무시 결과 ID` 순서를 따르고, 동소문자 모호성(`Fix`·`fix`), `all`·`parent`·`peers` 예약어, `"tree:<runId>"` 무워커 결과는 치환하지 않음을 검증한다.
- **결과 없는 레인 완료 판정 (`WP14a`, `WP10`)**: (a) 트리가 바뀐 계획에서 이름 없는 `storm-reviewer` `Activity` 판정만으로 리뷰 레인이 `done`이 됨(`WP14a`), (b) 트리가 바뀌지 않는 리뷰 전용 감사 계획은 리뷰 판정 도착 전까지 조기 종료(`no-changes`)되지 않음(`WP14a`), (c) 비리뷰 무결과 레거시 레인은 레인 이름 정산 전까지 `pending`을 유지하고(`WP14a`) 같은 역할 `Activity` 정산 시 이름 지정 알림 1줄이 나옴(`WP10`)을 검증한다.

### 11.2 실행 시작·선언 기준선과 T01 경계 시험 (`WP3`, `WP9`, `WP14b`, `WP14c`)

- **T01 기본 유지 및 커밋 일관성 (`WP3`)**: 실행 시작 전 더티 파일(`report.json`)을 실행 도중 수정하지 않으면 `unmet`이 유지되고, 실행 시작 뒤 수정한 파일은 `git commit` 후에도 `runBaseline` 대비 변경과 `treeFingerprint`가 유지됨을 검증한다.
- **수동 시작 뒤 `setPlan` 선언 시점 포착과 감독 파일 생성 (`WP9`, `WP14b`, `WP14c`)**: 수동 시작(`/storm <요청>`)으로 실행을 연 뒤 `storm plan`(`setPlan`)으로 새 파일 경로를 선언하고 감독이 그 파일을 생성해 `turn_end`가 시작시킨 트리 관측이 끝나면 `reviewable`에 도달하며, 포착 실패·미포착 레인은 관측 건너뜀 및 시도 시작 거절이 유지됨을 검증한다.
- **B3·R2-m4 경계 4종 회귀 시험 (`WP3`)**:
  1. **`.gitignore` 무시 경로**: 실행 전부터 존재하던 무시 파일(`dist/report.json`, `contains` 일치 내용 보유)이 `setPlan`에 선언되었을 때 선언 시점 디스크 바이트로 찍혀 무변경 시 `unmet`이 됨을 검증한다.
  2. **깨끗한 추적 파일의 디스크 직접 읽기 및 변경된 추적 파일의 `--filters` 복원**: 선언 시점까지 깨끗한 파일(`git diff --quiet` 종료 코드 `0`)은 `readContained`로 읽은 디스크 바이트 그대로 기준선이 되어 `autocrlf` 불일치 거짓 변경이 일어나지 않고, 시작 후 선언 전에 바뀐 표준(`'H'`) 추적 파일(종료 코드 `1`)만 `--filters`로 시작 바이트를 복원함을 검증한다.
  3. **태그 `'H'`가 아닌 추적 파일(`skip-worktree` 대문자 `'S'`, `assume-unchanged` 소문자 `'h'`)**: 양의 증거에서 제외되어 선언 시점 디스크 스냅샷으로 폴백됨을 검증한다.
  4. **상한·시간 초과(`truncated: true`)**: 사전 더티 목록이 256개 또는 `deadlineMs`를 넘으면 선언 시점 디스크 스냅샷으로 폴백됨을 검증한다.

### 11.3 취소 규칙·보존·`resultEpoch`·소비 입력·지연 검사 시험 (`WP10`, `WP11`, `WP12a`, `WP12b`, `WP13`, `WP14b`)

- **유휴 워커 교체 시 비거절과 기록 (`WP10`)**: 살아 있는 유휴 워커가 있는 결과에 새 워커를 `task`로 스폰하면 거절되지 않고 `DispatchRecord.replacedAgentId`(`dispatches` 직전 기록 기준), `RunRecord.replacements`, 1회성 감독 알림이 남음을 검증한다.
- **시도 스냅샷(`attemptSnapshot`) 분리·성립 행 보존·다중 결과 형제 `pending` 유지 (`WP11`)**: `attemptSnapshot` 대비 무변경인 미전달·종료 시도는 어떤 행도 건드리지 않고, 성립한 `accepted`·`reviewable` 행은 `#applyBlockedAttempt`, `#applyUnusableAttempt`, `closeUndeliveredAttempt`, `#closePendingAttempts` 이후에도 덮어써지지 않으며, 다중 결과 레인에서 일부만 성립시킨 `Attempt`는 미접촉 형제 `pending` 행을 `pending`으로 유지함을 검증한다.
- **결과 단위 `resultEpoch`와 `own.settled` 디스패치 키 (`WP12a`, `WP12b`)**: 한 레인의 `r1`·`r2`를 차례로 개별 지명해 실행할 때 `r2` 시작·정산이 `r1`의 열린 배정·지연 검사·격리 후보 신선도를 깨뜨리지 않으면서 같은 `r1`의 구버전 제출 역전은 막고, 구버전 삭제 배정이 `unsettled`로 기록됨을 검증한다.
- **C7 리뷰 수용 트리 이동 강등·`origin` 복원·공유 `artifact` 리뷰 수용 (`WP13`)**: `origin === "review"`로 수용된 공유 `change` 및 비격리 공유 `artifact`는 다른 파일 수정으로 `treeFingerprint`가 바뀌면 `reviewable`로 내려가고 `origin`이 `observedAfter` 유무에 따라 `"tree"` 또는 `"attempt"`(`v1` 기록 포함)로 정확히 복원됨을 검증한다.
- **감독 편집 소비 결과 C4 재개방·쓰기 중 건너뜀·`rowWitness` 경합·`check` 자동 실행·실패 시도 바이트 후속 관측 (`WP14b`)**: (a) `dependsOn` 레인의 결과를 감독이 편집했을 때 선행 미충족이면 `unmet`, 선행 충족 후 반영됐다가 선행 변경 시 C4로 재개방됨, (b) `director-path`를 포함한 활성 쓰기 예약이 살아 있는 동안(턴 종료 전)에는 `#refreshTreeResults`가 건너뜀, (c) 비동기 읽기 중 `rowWitness`가 바뀌면 덮어쓰지 않음, (d) `check`를 선언한 결과를 감독이 편집하고 관측이 끝나면 라운드 점검에서 필수 검사가 실행되어 `accepted`가 됨, (e) 실패·취소된 시도가 남긴 바이트도 다음 관측에서 현재 트리로 판정됨을 검증한다.

### 11.4 일반 회귀 시나리오 고정 시험 (`tests/work-model-v2-replay.test.ts` 신규, `WP15`)

가짜 호스트·세션 하네스(`tests/fake-host.ts`의 `fakeHost`, `tests/fake-session.ts`의 `FakeSession`, `tests/fixtures.ts`의 팀·승인 픽스처, 임시 Git 작업 디렉터리) 위에 `AttemptCollector`·`RunLanes`·`RunController`를 묶어 9절의 일반 시나리오를 고정 회귀 시험으로 만든다.

1. **`director edit followed by verify, commit, review, and push keeps acceptance intact`**:
   - 픽스처 계획(`UpdateGuide` 구현 레인의 `update-guide` 변경 결과 1건 + `ReviewGuide` 리뷰 레인 1건)에서 9.1절 순서(감독 `edit` 및 해당 메시지 `turn_end` → 무변경 검증 배정 → 리뷰어 `bash` 실행 중 `CommitHelper` G1 `lane-write` 거절 확인 → 커밋 배정 → 이름 없는 또는 `ReviewGuide` 리뷰어 `yield` 통과 → 최종 푸시 배정 정산)를 재생한다.
   - 감독 편집 메시지의 `turn_end`가 시작시킨 트리 관측(`refreshDirectorTree`)이 끝난 뒤 `state === "reviewable"`(`origin === "tree"`), 검증·커밋 배정(`Activity`) 후 `"reviewable"` 유지, 리뷰 통과 후 `"accepted"`, 푸시 배정(`Activity`) 정산 후에도 `?progress` 중지 없이 `"accepted"` 및 최종 `endReason === "verified"`가 유지됨을 단언한다.
2. **`director edit reaches verified with a single reviewer worker`**:
   - 감독 `edit` 및 `turn_end` 트리 관측이 끝난 뒤 구현 워커를 띄우지 않고 리뷰어 1개만 스폰·통과시켜 워커 1개만으로 `update-guide === "accepted"` 및 실행 `verified`에 도달함을 단언한다.

### 11.5 스키마 호환 및 이어 가기 시험 (`WP1`, `WP9`)

- 기존 `storm.run/v1` 픽스처 JSON 읽기·요약·`continue` 복원이 그대로 통과함을 검증한다(`WP1`).
- `workModel: 2`, `origin: "tree"`, `attemptId: "tree:<runId>"`, `observedAfter.kind: "director-edit"` 기록 복원 시 `directorEdit` 게이트가 유지되고, 이어 가기 전 실행 사이에 수정된 미수용 파일이 새 실행에서 공짜로 인정되지 않음(`runBaseline` 미승계)을 검증한다(`WP9`).

---

## 12. 구현 작업 분할

작은 모델 워커가 한 세션에 한 묶음씩 오해 없이 완수할 수 있도록 **바꾸는 함수 6개 이하·소스 파일 1~4개 규모**의 **18개 작업 묶음(`WP1`–`WP11`, `WP12a`·`WP12b`, `WP13`, `WP14a`·`WP14b`·`WP14c`, `WP15`)**으로 나눈다. 각 묶음 첫머리의 **작업 지시 요약**, 12.1절 인터페이스 계약, 해당 묶음 본문만 읽으면 범위를 벗어나지 않고 구현할 수 있다.

### 실행 순서, 병렬 방식, 통합 시험 책임 (한눈에 보기)

- **병렬 실행 방식 (워크트리 분리)**: 병렬 갈래·트랙은 반드시 **묶음별 독립 워크트리(격리 브랜치)**에서 실행하여 `npm run check`(전체 `tsc`)가 다른 묶음의 편집 중 상태에 걸리지 않게 하고, 합류 지점(`WP9` 시작 전, `WP7` 시작 전, `WP14c` 시작 전)에서 병합한다. 단일 워크트리에서 실행할 때는 단계 순서대로 순차 실행한다(트랙 E는 `WP7`·`WP8` 두 묶음뿐이므로 단일 워크트리에서는 트랙 F 뒤에 순차 실행). **병렬 가능 묶음끼리는 소유 소스 파일과 완료 확인 시험 파일의 교집합이 `0`이다.**
- **시험 책임 원칙**:
  1. **깨뜨리는 묶음이 고친다**: 단위·모듈 시험(`tests/agents.test.ts`, `tests/controller.test.ts` 등)은 동작을 바꾼 그 묶음이 소유하고 즉시 녹색으로 맞춘다.
  2. **다중 트랙 통합 시험(`tests/extension.test.ts`)의 단계별 책임**:
     - **`WP4`**: `lanes.ts` 역할 추측 제거로 바뀌는 사례(`:780` `r-nameless`, `:2696-2700`, `:7837` 등 — 계획 배정 의도 픽스처는 레인 `name`을 명시하고 무이름 배치 시험은 `Activity` 기대로 수정)를 직접 고친다. 아직 미반영된 후속 묶음(`WP8` 후속 지시 등)에 걸리는 실패만 허용하되, **자기 변경으로 새로 실패한 사례 목록을 완료 보고에 적는다**.
     - **`WP7` · `WP8`**: 각각 배치 계약 주입·`SpawnRecord.targetResults`(`WP7`)와 후속 지시·`:3539`·`agent://<resultId>`(`WP8`) 시험을 `tests/extension.test.ts`에 추가·갱신하여 자기 변경 범위 사례 통과를 확인한다. 병렬 진행 중인 트랙 F(`WP10`–`WP14b`) 미합류로 인한 실패만 허용하며 **새로 생긴 실패 사례 목록을 보고**한다.
     - **`WP14c` (트랙 E + 트랙 F 합류)**: **`tests/extension.test.ts` 전 구간 100% 통과를 최종 책임진다(실패 허용 없음)**.

- **단계별 흐름**:
  - **1단계 (단독 시작)**: `WP1` (기초 타입·브리지·체크포인트)
  - **2단계 (`WP1` 완료 후 5갈래 완전 병렬)**:
    - 갈래 A (순수 문구·도구): `WP2`
    - 갈래 B (기준선 모듈): `WP3`
    - 갈래 C (`lanes.ts` 2단계 순차): `WP4` → `WP5`
    - 갈래 D (`attempt-collector.ts`): `WP6`
    - 갈래 F0 (`controller.ts` 선행 분리): `WP14a` (`#planLanes` 결과 기반 완료·리뷰 레인 규칙)
    - 이어 `WP3` + `WP14a` 완료 즉시 `WP9` 실행(`WP2`·`WP4`→`WP5`·`WP6`과 병렬; `src/extension.ts:1780` `exec,` 1줄 배선을 `WP7` 시작 전에 완료)
  - **3단계 (두 독립 트랙 병렬 — 소유 소스·시험 파일 교집합 0)**:
    - **트랙 E (`src/extension.ts` 2단계 순차, 선행 `WP2`·`WP5`·`WP6`·`WP9`)**: `WP7` → `WP8`
    - **트랙 F (`src/runtime/controller.ts` 6단계 순차)**: `WP10`(선행 `WP2`·`WP6`·`WP9`) → `WP11` → `WP12a` → `WP12b` → `WP13` → `WP14b`(선행 `WP5`·`WP13`)
  - **4단계 (트랙 E + 트랙 F 합류)**: `WP14c` (선행 `WP8`, `WP14b` — 감독 `turn_end`·`message_end` 배선 및 `extension.test.ts` 전 구간 녹색 확정)
  - **5단계 (마감 검증)**: `WP15` (선행 `WP14c` — 일반 회귀 시나리오 리플레이 및 전체 스위트·문서 마감)

```mermaid
flowchart LR
    WP1["WP1: 타입·체크포인트"] --> WP2["WP2: 계약·문구"]
    WP1 --> WP3["WP3: run-baseline"]
    WP1 --> WP4["WP4: lanes 묶기"]
    WP4 --> WP5["WP5: lanes 예약·알림"]
    WP1 --> WP6["WP6: collector 전달"]
    WP1 --> WP14a["WP14a: ctrl #planLanes"]

    WP3 --> WP9["WP9: ctrl 시작·setPlan·exec"]
    WP14a --> WP9

    WP2 --> WP7["WP7: ext 배치·스폰"]
    WP5 --> WP7
    WP6 --> WP7
    WP9 --> WP7
    WP7 --> WP8["WP8: ext 후속·허브"]

    WP2 --> WP10["WP10: ctrl 배정·스냅샷·교체"]
    WP6 --> WP10
    WP9 --> WP10
    WP10 --> WP11["WP11: ctrl 보존·미정산"]
    WP11 --> WP12a["WP12a: ctrl 정산 resultEpoch"]
    WP12a --> WP12b["WP12b: ctrl settled 키·격리"]
    WP12b --> WP13["WP13: ctrl C7·리뷰"]
    WP5 --> WP14b["WP14b: ctrl 트리관측·검사"]
    WP13 --> WP14b

    WP8 --> WP14c["WP14c: ext turn_end 합류"]
    WP14b --> WP14c
    WP14c --> WP15["WP15: 회귀리플레이·마감"]
```

### 12.1 묶음 간 공유 TypeScript 인터페이스 계약

```ts
// [WP1] src/runtime/attempt-bridge.ts
export interface AttemptPreparation {
	runId: string;
	lane: string;
	/** 지정 시 해당 결과 ID들만 시도 대상으로 결속; 생략 시 lane.results 미제외 전체. */
	targetResults?: readonly string[];
	spawnKey: string;
	parentId: string;
	dispatch: string;
	followUp: boolean;
	artifactMode: AttemptArtifactMode;
	startedAt: number;
	admissionPatch?: HostArtifactCapture | null;
}

// [WP2] src/runtime/contract-text.ts & src/runtime/unplanned.ts
export interface LaneContractOptions {
	isolated: boolean;
	targetResults?: readonly string[];
}
export function laneContract(lane: PlanLane, options: LaneContractOptions): { text: string; digest: string } | undefined;
export function activitySettlementNotice(input: {
	agentId: string;
	role?: RoleId;
	pendingResultIds: readonly string[];
	pendingLaneNames: readonly string[];
}): string | undefined;

// [WP3] src/runtime/result-evidence.ts (기존 내부 함수 export 전환) & src/runtime/run-baseline.ts (신규)
// result-evidence.ts에서 FileState, ReadBudget, readContained export 추가 (경계 읽기 중복 구현 금지)
export interface BaselinePathState {
	readonly state: "absent" | "file" | "unsafe";
	readonly bytes: number;
	readonly digest: string;
	readonly truncated: boolean;
	readonly detail?: string;
}
export interface RunBaselineSnapshot {
	readonly root: string;
	readonly baseCommit?: string;
	readonly dirtyPaths: ReadonlySet<string>;
	readonly nonStandardTrackedPaths: ReadonlySet<string>; // git ls-files -t 태그 !== 'H'
	readonly truncated: boolean;
	readonly pathStates: Map<string, BaselinePathState>;
	readonly laneErrors: Map<string, string>;
}
export function captureRunBaseline(input: {
	exec?: Exec; // 미주입 시 즉시 truncated: true 폴백
	root: string;
	baseCommit?: string;
	plan?: RunPlan;
	config?: StormConfig;
	deadlineMs?: number;
}): Promise<RunBaselineSnapshot>;
export function captureDeclaredPaths(
	snapshot: RunBaselineSnapshot,
	input: { exec?: Exec; plan: RunPlan; config?: StormConfig },
): Promise<void>;
export function ensureBaselineForLane(
	snapshot: RunBaselineSnapshot,
	input: { lane: PlanLane; results: readonly PlanLaneResult[]; artifactMode: AttemptArtifactMode; config?: StormConfig },
): { ok: true; baseline: ResultBaseline } | { ok: false; reason: string };

// [WP4 · WP5] src/runtime/lanes.ts (기존 PlacementNote 유지)
export interface TaskItemPlacement {
	lane?: PlanLane;
	targetResults?: readonly string[];
	note?: PlacementNote;
}
// TaskPlacementOptions.decorate?: (item: { lane: PlanLane | undefined; targetResults?: readonly string[]; isolated: boolean }) => string | undefined;
// LaneAdmission에 targetResults?: readonly string[] 추가 (WP4)
// RunLanes.prototype.hasConflictingLiveWrite(paths: readonly string[] | undefined): boolean 추가 (WP5)

// [WP6] src/runtime/attempt-collector.ts
// AttemptSpawnInput 및 AttemptFollowUpInput에 targetResults?: readonly string[] 추가

// [WP9 · WP10 · WP14b] src/runtime/controller.ts
// RunControllerDeps에 exec?: Exec 선택 포트 추가 (WP9)
// PreparedAttempt에 attemptSnapshot?: ResultBaseline 추가 (WP10 — #writePlaceUnchanged 전용, 수용 판정 사용 금지)
// RunController.prototype.refreshDirectorTree(runId?: string): Promise<void> 추가 (WP14b — own.treeRefresh 단일 비행 직렬화)
```

### 12.2 작업 묶음 상세 (`WP1`–`WP15`)

#### 묶음 1 (`WP1`): 기록·브리지 타입 확장과 체크포인트 이중 읽기

> **작업 지시 요약**
> - **바꿀 심볼**: `src/types.ts` (`RunResult`, `RunRecord`, `SpawnRecord`, `DispatchRecord`, `ResultObservationSource`, `DispatchState`, `DispatchOutcome`), `src/runtime/attempt-bridge.ts` (`AttemptPreparation.targetResults`), `src/runtime/checkpoint-import.ts` (`normalizeItem`, `revalidateCheckpointProof`)
> - **만지면 안 되는 파일·심볼**: `src/runtime/controller.ts`, `src/runtime/lanes.ts`, `src/extension.ts`, `RunRecord.schema`(`"storm.run/v1"` 고정)
> - **선행 묶음에서 받을 것**: 없음(최초 시작 묶음)
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/checkpoint-import.test.ts tests/result-facts.test.ts`

- **선행 묶음**: 없음.
- **소유 소스 파일 및 심볼 (3파일, 3심볼 구역)**:
  - `src/types.ts`: 8.2절에 따라 `RunResult` (참고 `:893` — `origin`에 `"tree"` 추가, `observedAfter`), `RunRecord` (참고 `:959` — `workModel?: 2`, `dispatches`, `dispatchesOmitted`, `replacements`), `SpawnRecord` (`dispatchKind`, `targetResults`), 신규 `DispatchRecord`·`ResultObservationSource`·`DispatchState`·`DispatchOutcome` 추가.
  - `src/runtime/attempt-bridge.ts`: `AttemptPreparation` (참고 `:17`)에 `targetResults?: readonly string[]` 추가.
  - `src/runtime/checkpoint-import.ts`: `normalizeItem` (참고 `:115`)과 `revalidateCheckpointProof` (참고 `:350`)에서 `origin: "tree"`, `attemptId: "tree:<runId>"`, `observedAfter`를 보존·통과시키고 `v1` 기록은 그대로 읽음.
- **소유 시험 파일**: `tests/checkpoint-import.test.ts` (기존), `tests/result-facts.test.ts` (기존).
- **추가할 시험**: 11.5절 `"tree:<runId>"`·`origin: "tree"` 체크포인트 재검증 및 `v1` 픽스처 이중 읽기 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/checkpoint-import.test.ts tests/result-facts.test.ts`

#### 묶음 2 (`WP2`): 계약 블록(`targetResults`)·계획 교차 이름 경고·보조 활동/라운드 문구

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/contract-text.ts` (`LANE_ADDRESS_HINT`, `CONTRACT_REPORT_NOTE`, `LaneContractOptions`, `laneContractText`, `laneContract`), `src/tool/storm-tool.ts` (`submitPlan`), `src/runtime/unplanned.ts` (`activitySettlementNotice`), `src/runtime/rounds.ts` (`buildRoundMessage`)
> - **만지면 안 되는 파일·심볼**: `src/plan/validate.ts`(교차 이름 거절 추가 금지), `src/runtime/lanes.ts`, `src/runtime/controller.ts`, `src/extension.ts`
> - **선행 묶음에서 받을 것**: `WP1`의 `src/types.ts` 확장 타입
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/contract-text.test.ts tests/plan-reply-words.test.ts tests/plan-view.test.ts tests/rounds.test.ts tests/unplanned-surfaces.test.ts`

- **선행 묶음**: `WP1` (`WP3`·`WP4`·`WP6`·`WP14a`·`WP9`와 병렬).
- **소유 소스 파일 및 심볼 (4파일, 5심볼)**:
  - `src/runtime/contract-text.ts`: 7.2·7.3절에 따라 `LANE_ADDRESS_HINT` (참고 `:82`) 교체, 신규 `CONTRACT_REPORT_NOTE`, `LaneContractOptions.targetResults`, `laneContractText`·`laneContract` (참고 `:253-301` — 지명된 결과만 렌더링, 결과 0개면 `undefined`).
  - `src/tool/storm-tool.ts`: `submitPlan` (참고 `:645-691`)에서 `result.id`가 다른 레인 `lane.name`과 겹칠 때 거절 없이 안내 경고 1줄 추가.
  - `src/runtime/unplanned.ts`: 7.2절 2번 `activitySettlementNotice` 순수 함수 추가.
  - `src/runtime/rounds.ts`: `buildRoundMessage`에 감독 편집으로 선언 결과가 모두 `reviewable`일 때 안내 문구 보강.
- **소유 시험 파일**: `tests/contract-text.test.ts` (기존), `tests/plan-reply-words.test.ts` (기존), `tests/plan-view.test.ts` (기존), `tests/rounds.test.ts` (기존), `tests/unplanned-surfaces.test.ts` (기존).
- **추가할 시험**: 11.1절 교차 이름 계획 경고 1줄 시험, 7.3절 단일 `targetResults` 계약 렌더링 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/contract-text.test.ts tests/plan-reply-words.test.ts tests/plan-view.test.ts tests/rounds.test.ts tests/unplanned-surfaces.test.ts`

#### 묶음 3 (`WP3`): 실행 시작·선언 기준선 모듈(`run-baseline.ts`)과 `readContained` 재사용·T01 복원

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/result-evidence.ts` (`FileState`·`ReadBudget`·`readContained` export 추가), `src/runtime/run-baseline.ts` (**신규**: `captureRunBaseline`, `captureDeclaredPaths`, `ensureBaselineForLane`), `src/runtime/tree.ts` (필요 시 `-c diff.autoRefreshIndex=false` 읽기 헬퍼 공유)
> - **만지면 안 되는 파일·심볼**: `fs.readFile` 직접 호출로 경계 검사 재구현 금지(`readContained`만 사용), `git diff`에 `-c diff.autoRefreshIndex=false` 누락 금지, `src/runtime/controller.ts` 편집 금지
> - **선행 묶음에서 받을 것**: `WP1`의 `src/types.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/run-baseline.test.ts tests/result-evidence.test.ts tests/tree.test.ts`

- **선행 묶음**: `WP1` (`WP2`·`WP4`·`WP6`·`WP14a`와 병렬).
- **소유 소스 파일 및 심볼 (3파일, 4함수)**:
  - `src/runtime/result-evidence.ts`: 내부 `FileState` (참고 `:461`), `ReadBudget` (참고 `:469`), `readContained` (참고 `:556`)를 export하여 `run-baseline.ts`가 루트 밖·심볼릭 링크(`O_NOFOLLOW`)·바이트 상한 규칙을 그대로 쓰게 하고, 기준선 미변경 사유 문구(참고 `:752-903`) 정합성을 점검.
  - `src/runtime/run-baseline.ts` (**신규**): 4.1절 1–4번 구현. 모든 Git 호출은 `src/runtime/tree.ts:51-52`와 동일하게 `["-c", "diff.autoRefreshIndex=false", "-C", root, ...]` 인자로 부른다. `exec`가 없으면 `truncated: true`로 두고, `git diff --quiet <base> -- <p>`는 종료 코드 `0`을 무변경(`readContained` 디스크 직접 읽기), 종료 코드 `1`을 변경(`'H'` 태그·비더티면 `cat-file --filters` 복원), 그 외를 선언 시점 디스크 폴백으로 처리한다. `ensureBaselineForLane`은 `artifactMode`를 받아 공유 `artifact` 경로 포함 여부를 정하고, `laneErrors`에 있거나 `pathStates`에 아직 없는 경로가 하나라도 있으면 `{ ok: false, reason }`을 반환한다.
  - `src/runtime/tree.ts`: Git 읽기 인자·헬퍼 공유 점검 (참고 `:47-58`).
- **소유 시험 파일**: `tests/run-baseline.test.ts` (**신규**), `tests/result-evidence.test.ts` (기존), `tests/tree.test.ts` (기존).
- **추가할 시험**: 11.2절 B3·R2-m4·R3-m3 경계 시험(`.gitignore` 무시 경로, 깨끗한 파일 종료 코드 `0` 디스크 직접 읽기 vs 종료 코드 `1` 변경 추적 파일 `--filters` 복원, 태그 `'H'` 아닌 `'S'`/`'h'` 폴백, `truncated`·`exec` 미주입 폴백, 미포착 경로 fail-closed 거절).
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/run-baseline.test.ts tests/result-evidence.test.ts tests/tree.test.ts`

#### 묶음 4 (`WP4`): `RunLanes` 명시적 결과·레인 묶기와 역할 추측 제거 (및 역할 추측 시험 갱신)

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/lanes.ts` (`plannedTaskLanes`, `resolveTaskLanes`, `resultRoleMismatchNote`·`resultJobLaneNote`, `describePlacement`, `place`, `#admit`), 기존 역할 추측 시험(`tests/agents.test.ts:548-552`, `tests/extension.test.ts:780, :2696-2700, :7837` 등)
> - **만지면 안 되는 파일·심볼**: 쓰기 예약 키(`lane:<name>`)·`lane-busy`·`#reaped` 변경 금지, `ledgerNotice`·`WRITE_ORDER_CHECK`는 `WP5` 소유이므로 편집 금지, `src/extension.ts`·`src/runtime/controller.ts` 소스 편집 금지
> - **선행 묶음에서 받을 것**: `WP1`의 `src/types.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/lanes.test.ts tests/agents.test.ts tests/task-pins.test.ts tests/unplanned-spawn.test.ts tests/table-unplanned.test.ts tests/reservation-lifetime.test.ts tests/worker-capacity.test.ts` (추가로 `tests/extension.test.ts`를 실행해 후속 묶음 미반영 외 새 실패 목록 보고)

- **선행 묶음**: `WP1` (`WP2`·`WP3`·`WP6`·`WP14a`·`WP9`와 병렬).
- **소유 소스 파일 및 심볼 (1파일, 6심볼)**:
  - `src/runtime/lanes.ts`: 3.2절·3.4절에 따라 `plannedTaskLanes` (참고 `:409-415` 역할 추측 삭제) 및 `resolveTaskLanes` (참고 `:509-561` — `:545-554` 역할 추측 삭제, `lane.name` → `result.id` 우선순위 추가, 기존 `PlacementNote` 구조를 유지한 `resultRoleMismatchNote`·`resultJobLaneNote` 추가), `describePlacement` (참고 `:1433`), `place` (참고 `:1710-1755` — `decorate`에 `targetResults` 전달 및 `#assigned` 보관), `#admit` (참고 `:1812-1881` — `LaneAdmission.targetResults` 반환).
- **소유 시험 파일**: `tests/lanes.test.ts`, `tests/agents.test.ts`, `tests/task-pins.test.ts`, `tests/unplanned-spawn.test.ts`, `tests/table-unplanned.test.ts`, `tests/reservation-lifetime.test.ts`, `tests/worker-capacity.test.ts`, `tests/extension.test.ts`(역할 추측 사례 선행 수정).
- **추가·갱신할 시험**:
  - 11.1절 단일 결과 지명, 교차 이름 우선순위, 역할 불일치(레인·결과 ID) 무거절 `[storm:무계획]` 알림, `CommitHelper` 역할 추측 제거 시험 추가.
  - "깨뜨리는 묶음이 고친다" 원칙에 따라 역할 추측에 기대던 기존 시험 일괄 갱신: `tests/agents.test.ts:548-552`(`name: "experiment"` 부여 또는 `Activity` 확인), `tests/lanes.test.ts`, `tests/worker-capacity.test.ts`, 그리고 `tests/extension.test.ts`의 `:780`(`r-nameless`), `:2696-2700`(계획 배정 시험이면 레인 `name` 명시), `:7837` 등. `tests/extension.test.ts`도 함께 실행해 후속 묶음 미합류 실패 외 자기 변경으로 남은 실패가 없음을 확인·보고한다.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/lanes.test.ts tests/agents.test.ts tests/task-pins.test.ts tests/unplanned-spawn.test.ts tests/table-unplanned.test.ts tests/reservation-lifetime.test.ts tests/worker-capacity.test.ts`

#### 묶음 5 (`WP5`): `RunLanes` 활성 쓰기 충돌 조회와 정산·대기 안내 문구

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/lanes.ts` (`hasConflictingLiveWrite` 신규 메서드, `ledgerNotice`, `WRITE_ORDER_CHECK`)
> - **만지면 안 되는 파일·심볼**: `hasConflictingLiveWrite`에 `director-path` 예외 두기 금지, `ledgerNotice`에 새 핸들 인자 추가 금지(기존 `input.lane`만 사용), `resolveTaskLanes`(`WP4` 완료분) 재변경 금지
> - **선행 묶음에서 받을 것**: `WP4`가 갱신한 `src/runtime/lanes.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/write-refusal-words.test.ts tests/dependency-words.test.ts`

- **선행 묶음**: `WP4`.
- **소유 소스 파일 및 심볼 (1파일, 3심볼)**:
  - `src/runtime/lanes.ts`: 4.3절 1번의 `hasConflictingLiveWrite(paths)` 추가(`director-path`를 포함한 모든 활성 쓰기 예약에 대해 대상 `paths` 겹침 또는 `unknown` 예약이 있으면 `true`), 7.2절 2번에 따라 `ledgerNotice` (참고 `:740`)에서 이미 받는 `input.lane`으로 `write agent://<input.lane>` 보완 안내 문구 추가(호출자 배선 변경 없음), `WRITE_ORDER_CHECK` (참고 `:1057`) 침묵 주의 문구 보강.
- **소유 시험 파일**: `tests/write-refusal-words.test.ts` (기존), `tests/dependency-words.test.ts` (기존).
- **추가할 시험**: `hasConflictingLiveWrite`(`director-path` 포함 충돌 감지) 단위 시험 및 `ledgerNotice` `write agent://<lane>` 문구 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/write-refusal-words.test.ts tests/dependency-words.test.ts`

#### 묶음 6 (`WP6`): `AttemptCollector`의 `targetResults` 전달 확장

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/attempt-collector.ts` (`TrackedAttempt`, `AttemptSpawnInput`, `AttemptFollowUpInput`, `admitSpawn`, `admitFollowUp`)
> - **만지면 안 되는 파일·심볼**: 종결 봉투 매칭·침묵 대기 규칙 변경 금지, `src/extension.ts`·`src/runtime/controller.ts` 편집 금지
> - **선행 묶음에서 받을 것**: `WP1`의 `AttemptPreparation.targetResults`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/attempt-collector.test.ts tests/follow-up-ledger.test.ts`

- **선행 묶음**: `WP1` (`WP2`·`WP3`·`WP4`·`WP14a`·`WP9`와 병렬).
- **소유 소스 파일 및 심볼 (1파일, 2함수)**:
  - `src/runtime/attempt-collector.ts`: `TrackedAttempt`, `AttemptSpawnInput`, `AttemptFollowUpInput`에 `targetResults?: readonly string[]`를 더하고 `admitSpawn`·`admitFollowUp` (참고 `:190-262`)이 `bridge.prepareAttempt`로 그대로 전달하게 함.
- **소유 시험 파일**: `tests/attempt-collector.test.ts` (기존), `tests/follow-up-ledger.test.ts` (기존).
- **추가할 시험**: 스폰·후속 지시에서 `targetResults`가 `prepareAttempt`로 그대로 전달되는 단위 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/attempt-collector.test.ts tests/follow-up-ledger.test.ts`

#### 묶음 7 (`WP7`): `extension.ts` 배치 `decorate` 계약 전달과 스폰 수락 배선

> **작업 지시 요약**
> - **바꿀 심볼**: `src/extension.ts` (`placeOnce` 내 `decorate` `:4506-4526`, `admitChecked` 반영부 `:2701-2737`, `attempts.admitSpawn` 호출부 `:2951-2968`)
> - **만지면 안 되는 파일·심볼**: `new RunController({...})` 생성 블록(`:1735-1805`, `WP9` 완료분), `turn_end`·`message_end`(`:3295-3345`, `WP14c` 소유), 후속 지시 `write` 블록(`:4590-4910`·`:5573`, `WP8` 소유), `contractDigests`의 `${runId}\0${lane.name}` 키 변경 금지
> - **선행 묶음에서 받을 것**: `WP2`(`laneContract` 옵션), `WP5`(`place`·`#admit`의 `targetResults`), `WP6`(`admitSpawn.targetResults`), `WP9`(`exec` 배선 완료된 `extension.ts`)
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts` (추가 시험 필수 통과; `WP8`·트랙 F 미합류 사례만 예외 허용 및 새 실패 목록 보고)

- **선행 묶음**: `WP2`, `WP5`, `WP6`, `WP9` (트랙 F `WP10`–`WP14b`와 병렬).
- **소유 소스 파일 및 심볼 (1파일, 3구역)**:
  - `src/extension.ts`: 배치 `placeOnce` 내 `decorate` 클로저 (참고 `:4506-4526` — `laneContract(lane, { isolated, targetResults })` 호출; `decorate`는 핸들 배정 전에 호출되므로(`src/runtime/lanes.ts:1710-1716`) 레인당 동시 1개 불변식에 따라 기존 `contractDigests.placed` 키 `${runId}\0${lane.name}` `:4517`, `:2965`를 그대로 유지), `admitChecked` 반영부 (참고 `:2701-2737` — `record.dispatchKind`·`record.targetResults` 저장), `attempts.admitSpawn` 호출부 (참고 `:2951-2968` — `targetResults` 전달).
- **소유 시험 파일**: `tests/extension.test.ts` (`fakeOmp` 통합 하네스).
- **추가할 시험**: `tests/extension.test.ts`에 단일 `result.id` 지명 스폰 시 지명된 결과만 담긴 `[storm:계약]`이 주입되고 `SpawnRecord.targetResults`·`dispatchKind`가 기록되는 시험 추가·통과 확인(트랙 F 미합류로 인한 기존 실패 외 새 실패 0건 보고).
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts`

#### 묶음 8 (`WP8`): `extension.ts` 후속 지시(`agent://<resultId>`·이전 실행 레인 일치)와 허브 턴 배선

> **작업 지시 요약**
> - **바꿀 심볼**: `src/extension.ts` (`tool_call` 주소 해석 `:4591, :4621-4628`, `tool_result` 주소 해석 `:5573-5578`, 이전 실행 워커 레인 일치·`targetResults` 상속·`laneContract` 전달 `:4667-4741, :4854-4905`, 허브 턴 `admitHubTurn` `:5144-5234`)
> - **만지면 안 되는 파일·심볼**: `new RunController({...})` 생성 블록(`:1735-1805`), `turn_end`·`message_end`(`:3295-3345`, `WP14c` 소유), `src/runtime/controller.ts` 편집 금지
> - **선행 묶음에서 받을 것**: `WP7`이 배선한 `src/extension.ts`와 `SpawnRecord.targetResults`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/agent-address.test.ts tests/user-turn.test.ts tests/extension.test.ts` (트랙 F 미합류 사례 외 새 실패 0건 및 목록 보고)

- **선행 묶음**: `WP7` (트랙 F `WP10`–`WP14b`와 병렬).
- **소유 소스 파일 및 심볼 (1파일, 4구역)**:
  - `src/extension.ts`: 3.3절 1·2번 구현 — `tool_call` 후속 지시 주소 치환 (참고 `:4591`, `:4621-4628`)과 `tool_result` 수신 주소 해석 (참고 `:5573-5578`) 양쪽에 예약어 제외 및 `에이전트 ID → 레인 이름 → 정확 일치 결과 ID → 유일 대소문자 무시 결과 ID` 공통 헬퍼 적용; `:4701-4708` 역할 추측 삭제 및 `readWorkerAdmission` 정확 레인 이름·역할 일치 귀속(`authorityFor` 재계산); 이 실행 워커 후속 지시의 `SpawnRecord.targetResults` 상속(재시작 폴백 시 레인 미제외 전체) 및 `laneContract` 전달 (`:4854-4905`); 허브 사용자 턴 `admitHubTurn` (`:5144-5234`) 동일 `targetResults` 전달.
- **소유 시험 파일**: `tests/agent-address.test.ts` (기존), `tests/user-turn.test.ts` (기존), `tests/extension.test.ts` (기존).
- **추가·갱신할 시험**: 11.1절 이전 실행 워커 정확 레인 일치/거절 시험, `agent://<resultId>` 대소문자·예약어·무워커 시험(`tool_call`·`tool_result`), `tests/extension.test.ts:3539` 이전 실행 워커 역할 추측 시험 갱신.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/agent-address.test.ts tests/user-turn.test.ts tests/extension.test.ts`

#### 묶음 9 (`WP9`): `RunController` `exec` 포트·`OwnRun` 필드·시작/`setPlan` 기준선 포착·복원·요약

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`RunControllerDeps.exec`, `OwnRun` 신규 필드 7개, `#begin`, `setPlan`, `#restoreCheckpoint`, `summarizeRun`), `src/extension.ts:1780` (`exec,` 1줄 추가), `tests/fake-session.ts:477` (`exec` 옵션 전달)
> - **만지면 안 되는 파일·심볼**: `src/extension.ts`에서 `:1780` 옆 `exec,` 한 줄 외 다른 줄 편집 금지, `prepareAttempt`·`settleAttempt`·`#planLanes`(`WP14a` 완료분) 변경 금지
> - **선행 묶음에서 받을 것**: `WP3`의 `run-baseline.ts` 함수들, `WP14a`가 먼저 반영된 `src/runtime/controller.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/resume.test.ts tests/planless-start.test.ts tests/report.test.ts tests/controller.test.ts`

- **선행 묶음**: `WP3`, `WP14a` (`WP2`·`WP4`→`WP5`·`WP6`과 병렬; `WP7`보다 먼저 완료).
- **소유 소스 파일 및 심볼 (3파일, 5심볼)**:
  - `src/runtime/controller.ts` (구역 1):
    - `RunControllerDeps` (참고 `:1197` `tree?` 옆): 선택 포트 `exec?: Exec` 추가(미주입 시 `run-baseline.ts`가 `truncated: true` 폴백).
    - `OwnRun` (참고 `:1055-1163`) 필드 추가 및 `#begin` 초기화: `runBaseline?: RunBaselineSnapshot`, `baselineCapture?: Promise<void>`, `resultEpoch: Map<string, number>`, `settledResultEpoch: Map<string, number>`, `treeCheckDeferred: Set<string>`, `treeRefresh?: Promise<void>`, `replacementNoticed: Set<string>`.
    - `#begin` (참고 `:1479-1948`): `own.record.workModel = 2` 기록 및 `PlanlessStart.deadline` 연동 `captureRunBaseline` 호출(`exec: this.deps.exec`).
    - `setPlan` (참고 `:4433-4506`): `#syncResults` 직후(`:4497`) 신규 선언 경로를 `own.baselineCapture` 단일 비행 프로미스로 직렬화해 `await captureDeclaredPaths` 실행.
    - `#restoreCheckpoint` (참고 `:2863-3014`): `runBaseline` 미승계, 복원된 행 중 `origin === "tree"` 또는 `observedAfter?.kind === "director-edit"`가 있으면 `own.directorEdit = true` 설정.
    - `summarizeRun` (참고 `:8430`): `(run.replacements ?? 0) > 0`일 때만 `- 서브에이전트:` 줄 끝에 ` · 교체 ${run.replacements}회`를 덧붙임(0이거나 없으면 기존 출력 불변).
  - `src/extension.ts`: `new RunController({...})` 생성 인자의 `:1780` `tree: (root, base) => treeAgainst(exec, root, base),` 바로 옆에 `exec,` 한 줄 추가.
  - `tests/fake-session.ts`: `:477` `new RunController({...})`에 선택 옵션 `...(opts.exec ? { exec: opts.exec } : {})` 전달 추가.
- **소유 시험 파일**: `tests/resume.test.ts` (기존), `tests/planless-start.test.ts` (기존), `tests/report.test.ts` (기존), `tests/controller.test.ts` (기존).
- **추가할 시험**: 11.2절 `setPlan` 선언 시점 기준선 포착·포착 실패 기록 시험, 11.5절 `runBaseline` 미승계·`directorEdit` 복원·`summarizeRun` 교체 횟수 표시 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/resume.test.ts tests/planless-start.test.ts tests/report.test.ts tests/controller.test.ts`

#### 묶음 10 (`WP10`): `RunController` 배정 준비(`attemptSnapshot` 포함)·폐기·교체 알림·보조 활동 힌트

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`PreparedAttempt.attemptSnapshot`, `prepareAttempt` `:2287-2397`, `discardAttempt`·`#dropAttempt` `:2405-2434`, `noteUnplannedDelivery` `:2740-2795`)
> - **만지면 안 되는 파일·심볼**: 교체 판정에 `own.lanes.agentForLane` 사용 금지(`RunRecord.dispatches` 직전 기록 사용), `attemptSnapshot`을 수용 판정에 넘기기 금지, `settleAttempt`·보존 규칙(`WP11`–`WP12b`) 편집 금지
> - **선행 묶음에서 받을 것**: `WP2`(`activitySettlementNotice`), `WP6`(`targetResults` 전달), `WP9`(`OwnRun` 필드·`runBaseline`·`baselineCapture`)
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/unplanned-deliveries.test.ts tests/selective-rework.test.ts tests/orphan-results.test.ts tests/adjust.test.ts tests/controller.test.ts`

- **선행 묶음**: `WP2`, `WP6`, `WP9` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 4함수)**:
  - `src/runtime/controller.ts` (구역 2):
    - `PreparedAttempt` (참고 `:489-525`)에 `attemptSnapshot?: ResultBaseline` 필드 추가.
    - `prepareAttempt` (참고 `:2287-2397`): 진행 중인 `own.baselineCapture`가 있으면 먼저 `await`; `input.targetResults`가 있으면 해당 미제외 결과만 `results`로 결속; 판정용 `baseline`은 `ensureBaselineForLane(own.runBaseline, { lane, results, artifactMode: input.artifactMode, config: own.config })`로 조립(실패 시 기존 `:2347` 거절 유지)하고, **별도로 `captureSharedBaseline`을 지금처럼 호출해 `attemptSnapshot`에 저장**; 각 `r.id`에 `own.resultEpoch.set(r.id, epoch)` 기록; `Attempt` 전용 `DispatchRecord`(`state: "running"`, 상한 256) 생성; `input.followUp === false`일 때 `own.record.dispatches`에서 같은 결과를 수행한 직전 배정의 `agentId`가 새 `spawnKey`와 다르고 `deps.agents`에서 미정지·미정리 유휴 상태이면 `replacedAgentId`·`replacements`·결과당 1회 알림(`own.replacementNoticed`) 기록.
    - `discardAttempt`·`#dropAttempt` (참고 `:2405-2434`): `laneAttempt` 롤백 유지 + 지명된 각 `r.id`의 `resultEpoch`를 남은 열린 `Attempt`와 `settledResultEpoch` 기준 `fenceAfterDiscard`로 롤백하고 해당 `DispatchRecord`를 `discarded`로 전이.
    - `noteUnplannedDelivery` (참고 `:2740-2795`): 지명 없는 `Activity` 정산 시 미완료 `answer`·격리 `artifact` 또는 비리뷰 무결과 레인이 있으면 `activitySettlementNotice`를 `own.notices`에 추가.
- **소유 시험 파일**: `tests/unplanned-deliveries.test.ts` (기존), `tests/selective-rework.test.ts` (기존), `tests/orphan-results.test.ts` (기존), `tests/adjust.test.ts` (기존), `tests/controller.test.ts` (기존).
- **추가할 시험**: 11.3절 유휴 워커 교체 시 비거절 + `replacedAgentId`·`replacements`·1회성 알림 시험, 11.1절 `Activity` 정산 시 미지명 결과/비리뷰 무결과 레인 알림 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/unplanned-deliveries.test.ts tests/selective-rework.test.ts tests/orphan-results.test.ts tests/adjust.test.ts tests/controller.test.ts`

#### 묶음 11 (`WP11`): `RunController` `attemptSnapshot` 비교·성립 행 보존 규칙·`DispatchRecord` 미정산 종결

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`#writePlaceUnchanged` `:2485-2500`, `closeUndeliveredAttempt` `:2461-2482` 보존·미정산 기록부, `#applyEvaluated` `:3511-3586`, `#applyBlockedAttempt` `:3592-3638`, `#applyUnusableAttempt` `:3641-3684`, `#closePendingAttempts`·`#reopenRows`·`#dropUnchangedEndedTurns` `:6008-6064`)
> - **만지면 안 되는 파일·심볼**: 동기 함수(`#applyBlockedAttempt`, `#reopenRows`) 안에 동기 파일 읽기 추가 금지, `pending` 행의 실행 종료 미정산 표지(`finalized: "unsettled"`, `:3965`) 깨뜨리기 금지, `resultEpoch`·`own.settled` 전환(`WP12a`·`WP12b`) 편집 금지
> - **선행 묶음에서 받을 것**: `WP10`의 `PreparedAttempt.attemptSnapshot`과 `DispatchRecord` 생성 로직
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/result-continuity.test.ts tests/finalization.test.ts tests/answer-evidence.test.ts tests/early-start.test.ts tests/controller.test.ts`

- **선행 묶음**: `WP10` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 6심볼 구역)**:
  - `src/runtime/controller.ts` (구역 3a):
    - `#writePlaceUnchanged` (참고 `:2485-2500`): `prepared.baseline` 대신 **`prepared.attemptSnapshot`** 다이제스트와 비교하도록 변경.
    - `#dropUnchangedEndedTurns` (참고 `:6059-6064`): `prepared.turnEnded === true`이거나 `prepared.results`의 모든 행이 이미 성립(`accepted` 또는 `reviewable`) 상태인 열린 배정에 대해 `#writePlaceUnchanged`가 참이면 드롭(단 실행 종료 시점이므로 `DispatchRecord.state = "unsettled"` 기록; 아직 `pending`·`unmet` 행이 있는 미종료 턴 배정은 남겨 `tests/controller.test.ts:3965`의 `finalized: "unsettled"` 불변식 보존).
    - `closeUndeliveredAttempt` (`:2461-2482`) 및 `#closePendingAttempts` (`:6008-6017`): 종결되는 배정의 `DispatchRecord`를 `unsettled`로 전이.
    - `#applyBlockedAttempt` (`:3592-3638`), `#applyUnusableAttempt` (`:3641-3684`), `#reopenRows` (`:6025-6052`): 5.2절 4번 규칙에 따라 동기 파일 읽기 없이 **`row.state === "accepted" || row.state === "reviewable"`(동일 `identity`)인 성립 행은 건드리지 않고 그대로 두어 다음 트리 관측(C1)·종료 재확인에 맡기며, `pending`·`unmet` 행만 `unmet`으로 기록**.
    - `#applyEvaluated` (`:3511-3586`): 다중 결과 시도에서 최소 1개 결과가 성립(`reviewable`/`accepted`)했고 다른 미접촉 `pending` 형제 결과가 기준선 무변경이면 그 형제 행은 `pending` 유지.
- **소유 시험 파일**: `tests/result-continuity.test.ts` (기존), `tests/finalization.test.ts` (기존), `tests/answer-evidence.test.ts` (기존), `tests/early-start.test.ts` (기존), `tests/controller.test.ts` (기존).
- **추가·갱신할 시험**: 11.3절 `attemptSnapshot` 분리·실패/취소/미정산 보존·다중 결과 형제 `pending` 유지 시험 추가, 그리고 이전 `v1` 덮어쓰기 규칙을 단언하던 기존 `tests/controller.test.ts:3738`(무변경 후속 실패 시 `reviewable` 보존) 및 `:3910`(실패 후속 지시 시 기존 `accepted` 답변 보존) 단언을 5.1절 C3·5.2절 4번 규칙에 맞게 갱신.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/result-continuity.test.ts tests/finalization.test.ts tests/answer-evidence.test.ts tests/early-start.test.ts tests/controller.test.ts`

#### 묶음 12a (`WP12a`): `RunController` 정산·미전달·평가 입구의 결과 단위 `resultEpoch` 전환

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`closeUndeliveredAttempt` `:2466, :2476`, `settleAttempt` `:2517-2531` 및 `DispatchRecord` `settled`·`observedAfter`, `#noteLedgerChange` `:2609`, `#evaluateAttempt` `:3794`)
> - **만지면 안 되는 파일·심볼**: `own.settled` 맵의 키 변경 금지(`WP12b`에서 전 사용처를 한꺼번에 변경), `#refreshResultReviews`·`#planLanes` 편집 금지
> - **선행 묶음에서 받을 것**: `WP10`·`WP11`의 `resultEpoch`·`settledResultEpoch` 및 보존 규칙
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/late-evaluation.test.ts tests/requirements.test.ts tests/controller.test.ts`

- **선행 묶음**: `WP11` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 4함수)**:
  - `src/runtime/controller.ts` (구역 3b-1):
    - `closeUndeliveredAttempt` (참고 `:2466`, `:2476`): 5.3절 표에 따라 지명된 모든 결과가 상위 `resultEpoch`로 대체되었을 때만 대체로 간주하고, 미전달 변경 시 각 `r.id`의 `settledResultEpoch`를 함께 갱신.
    - `settleAttempt` (참고 `:2507-2596`): `:2517-2519` 구버전 열린 배정 삭제 루프는 `older.results`가 `prepared.results`의 부분집합일 때만 삭제하고 **지운 배정의 `DispatchRecord`를 `unsettled`로 전이**; `:2526, :2529, :2530` 입구 울타리와 정산 기록을 최신 `resultEpoch` 부분집합 기준으로 전환하며 본 배정의 `DispatchRecord`를 `settled` + `outcome`(`completed` | `failed` | `cancelled`)으로 마감하고 새로 성립한 행에 `observedAfter: { kind: "attempt", dispatchId, agentId }` 기록.
    - `#noteLedgerChange` (참고 `:2609`): 최신 `resultEpoch`를 유지한 결과들에 대해서만 미수용 알림 생성.
    - `#evaluateAttempt` (참고 `:3794`): 비동기 증거 읽기 후 최신 `resultEpoch`를 유지한 결과 항목만 `#applyEvaluated`에 전달.
- **소유 시험 파일**: `tests/late-evaluation.test.ts` (기존), `tests/requirements.test.ts` (기존), `tests/controller.test.ts` (기존).
- **추가할 시험**: 11.3절 한 레인 `r1`·`r2` 개별 지명 시 정산 독립성·구버전 역전 차단·삭제 루프 `unsettled` 기록 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/late-evaluation.test.ts tests/requirements.test.ts tests/controller.test.ts`

#### 묶음 12b (`WP12b`): `RunController` `own.settled` 디스패치 키 일괄 전환 및 지연 검사·격리 신선도 전환

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`settleAttempt` `:2586`, `#unstartedLanes` `:2627`, `#evaluateAttempt` `:3796, :3801`, `#hasDeferredCheck`·`#refreshCheckedResults` `:3886-3922`, `#sealStale` `:6959`, `#evaluateIntegrated`·`#onIntegrationReceipt` `:7692-7693, :7785`)
> - **만지면 안 되는 파일·심볼**: `own.settled`를 레인 이름으로 읽는 곳을 단 한 곳도 남기지 말 것, `prepareAdmission`·`#admissionCurrent`(`:6741, :6784`)는 유지 대상이므로 변경 금지
> - **선행 묶음에서 받을 것**: `WP12a`의 정산 `resultEpoch` 울타리
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/isolation-truth.test.ts tests/integration-controller.test.ts tests/late-evaluation.test.ts tests/controller.test.ts`

- **선행 묶음**: `WP12a` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 6심볼 구역)**:
  - `src/runtime/controller.ts` (구역 3b-2): 5.3절 표의 나머지 전환 지점 완결 — `own.settled` 맵의 키를 `prepared.lane`에서 **`prepared.dispatch`**로 일괄 전환(`:2586` 저장, `:3796, :3801` 삭제, `:2627` `#unstartedLanes` 값 순회 조회, `:3886-3922` `#hasDeferredCheck`·`#refreshCheckedResults` 디스패치 키 순회·만료 삭제 + 최신 `resultEpoch` 필터, `:7692-7693` `#evaluateIntegrated` 및 `:7785` `#onIntegrationReceipt`에서 `admitted.admission.key.dispatch`로 조회 + `resultEpoch` 확인) 및 `#sealStale` (`:6959`)에서 결과 보유 후보는 소속 결과들의 `resultEpoch`·`settledResultEpoch`와 비교.
- **소유 시험 파일**: `tests/isolation-truth.test.ts` (기존), `tests/integration-controller.test.ts` (기존), `tests/late-evaluation.test.ts` (기존), `tests/controller.test.ts` (기존).
- **추가할 시험**: 11.3절 같은 레인의 `r2` 정산이 지연 검사 대기 중인 `r1` 정산과 격리 후보 신선도를 덮어쓰지 않음을 검증하는 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/isolation-truth.test.ts tests/integration-controller.test.ts tests/late-evaluation.test.ts tests/controller.test.ts`

#### 묶음 13 (`WP13`): `RunController` C7 트리 이동 `origin` 복원·공유 `artifact` 트리 리뷰 수용·종료 재확인

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`#evaluateAttempt` `:3838` `proof` 포착 조건, `#refreshResultReviews` `:3929-3991`, `#revokeUnlocatedAccepted` `:5881-5960`)
> - **만지면 안 되는 파일·심볼**: `src/runtime/review.ts` 및 `tests/review.test.ts`(집계 전용 시험이므로 건드리지 말고 새 시험은 `tests/controller.test.ts`에 작성), 격리 `artifact` 수용 규칙 변경 금지
> - **선행 묶음에서 받을 것**: `WP12b`까지 완료된 `src/runtime/controller.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts`

- **선행 묶음**: `WP12b` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 3함수)**:
  - `src/runtime/controller.ts` (구역 3c):
    - `#evaluateAttempt` (참고 `:3838`): 비격리 공유 `reviewable` `artifact` 행도 공유 `change`와 동일하게 `proof`를 포착해 저장.
    - `#refreshResultReviews` (참고 `:3929-3991`): 비격리 공유 `artifact`도 현재 `treeFingerprint` 독립 리뷰 통과 시 `accepted`로 승격(`:3965` 확장); C7 트리 이동 강등 시 `origin`을 `row.observedAfter?.kind === "director-edit" || row.observedAfter?.kind === "round-check" ? "tree" : "attempt"`로 복원.
    - `#revokeUnlocatedAccepted` (참고 `:5881-5960`): 동일 C7 조건부 `origin` 복원 적용, 그리고 `restoredOnly === false`(종료 시점 `:6148`)일 때는 `proof`가 있는 실시간 `reviewable` 행과 C7로 막 강등된 행도 `#acceptedLocation`으로 현재 디스크 바이트를 확인해 원복·손상되었으면 `unmet`으로 내림.
- **소유 시험 파일**: `tests/controller.test.ts` (기존 — 모든 신규 시험을 이 파일에 작성).
- **추가할 시험**: `tests/controller.test.ts`에 11.3절 C7 트리 이동 강등·`origin` 복원(`v1` 기록 기본값 `"attempt"` 포함), 비격리 공유 무기준 `artifact` 현재 트리 리뷰 수용, 종료 시 바이트 손상 `reviewable` 행 `unmet` 강등 시험 추가.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts`

#### 묶음 14a (`WP14a`): `RunController.#planLanes` 결과 기반 완료 및 무결과 리뷰 레인 완료 규칙 *(2단계 선행 분리)*

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`#planLanes` `:5104-5124`)
> - **만지면 안 되는 파일·심볼**: `#begin`·`setPlan`·`prepareAttempt`·`settleAttempt`·`#roundDecision` 편집 금지, 비리뷰 무결과 레거시 레인의 정산 요구 완화 금지
> - **선행 묶음에서 받을 것**: `WP1`의 `src/types.ts` (`WP3` 완료를 기다리지 않고 2단계에서 병렬 실행)
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/arbiter.test.ts`

- **선행 묶음**: `WP1` (`WP2`·`WP3`·`WP4`·`WP6`과 병렬; 완료 후 `WP9`로 합류).
- **소유 소스 파일 및 심볼 (1파일, 1함수)**:
  - `src/runtime/controller.ts` (`#planLanes`, 참고 `:5104-5124`): 2.2절 불변식 2·3 구현 — (a) 미제외 결과가 1개 이상 선언된 레인(`job === undefined`)은 워커 스폰 이력과 무관하게 소속 미제외 결과가 모두 `reviewable` 또는 `accepted`이면 `remaining`에서 제외(`done`), 하나라도 `pending`·`unmet`이면 `remaining`에 포함(`pending`); (b) 결과가 없는 리뷰 레인(`lane.kind === "review" || lane.role === "reviewer"`)은 레인 이름 정산이 있거나, 이 실행에서 승인된 무변경 리뷰어(`usableRole(own.config, "reviewer")` 및 `(agent.changes ?? 0) === 0`)의 리뷰 판정(`(agent.review?.reviews ?? 0) > 0`)이 1회 이상 도착했으면 `remaining`에서 제외(`done`); (c) 그 밖의 결과 없는 레거시·`job` 레인은 기존 정산 요구 그대로 유지.
- **소유 시험 파일**: `tests/controller.test.ts` (기존), `tests/arbiter.test.ts` (기존).
- **추가할 시험**: 11.1절 이름 없는 리뷰어 판정 도착 시 리뷰 레인 `done` 전환, 무변경 리뷰 전용 감사 계획 조기 종료(`no-changes`) 방지, 비리뷰 무결과 레거시 레인 `pending` 유지, 결과 보유 레인의 무스폰 `reviewable` 완료 인정 시험.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/arbiter.test.ts`

#### 묶음 14b (`WP14b`): `RunController` 비시도 트리 관측(`#refreshTreeResults`)·단일 비행 직렬화·지연 검사 구동

> **작업 지시 요약**
> - **바꿀 심볼**: `src/runtime/controller.ts` (`refreshDirectorTree`, `#refreshTreeResults`, `#hasDeferredCheck` `treeCheckDeferred` 반영, `#roundDecision` `:5036-5086` 두 차례 호출)
> - **만지면 안 되는 파일·심볼**: `hasConflictingLiveWrite`에 감독 예외 추가 금지, `rowWitness` 전후 대조 생략 금지, `src/extension.ts` 편집 금지(`WP14c` 소유)
> - **선행 묶음에서 받을 것**: `WP5`(`hasConflictingLiveWrite`), `WP13`까지 완료된 `src/runtime/controller.ts`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts`

- **선행 묶음**: `WP5`, `WP13` (트랙 E `WP7`·`WP8`과 병렬).
- **소유 소스 파일 및 심볼 (1파일, 4함수)**:
  - `src/runtime/controller.ts` (구역 4):
    - 신규 공개 메서드 `refreshDirectorTree(runId?: string): Promise<void>` 및 내부 `#refreshTreeResults(own, kind: "director-edit" | "round-check")`: 4.3절 1번에 따라 `own.treeRefresh` 프로미스 체인으로 단일 비행 직렬화(진행 중 관측이 있으면 먼저 기다린 뒤 실행하여 `"director-edit"`와 `"round-check"`가 같은 행을 동시에 평가하지 않게 함); `laneErrors`·미포착 `pathStates`·열린 `Attempt`·`own.lanes.hasConflictingLiveWrite` 충돌 행 건너뜀; 디스크 읽기 전후 `rowWitness(row)` 대조 경합 보호; `dependsOn` 선행 확인 및 `row.consumed` 결속; `checkDeferred` 행은 `own.treeCheckDeferred`에 등록; 성립 시 `attemptId: "tree:<runId>"`, `origin: "tree"`, `observedAfter: { kind }` 기록 및 C4 후행 무효화 호출.
    - `#hasDeferredCheck` (참고 `:3886`): `own.treeCheckDeferred.size > 0`도 참으로 반환.
    - `#roundDecision` (참고 `:5036-5086`): 초입(`#revokeUnlocatedAccepted` 직후)과 `#maybeRunChecks` 직후(`allowChecks && !aborted`일 때)에 각각 직렬화된 트리 관측(`"round-check"`)을 호출.
- **소유 시험 파일**: `tests/controller.test.ts` (기존).
- **추가·갱신할 시험**: 11.2절 수동 시작 `setPlan` 후 파일 생성 + `await controller.refreshDirectorTree(runId)` → `reviewable`, 11.3절 감독 편집 소비 결과 C4 재개방·쓰기 중 건너뜀·`rowWitness` 경합·`check` 선언 결과 자동 검사 실행 후 `accepted`·동시 호출 직렬화 시험 추가, 그리고 이전 `v1` 규칙을 단언하던 기존 `tests/controller.test.ts:3985`(`a later correct independent review cannot promote a failed attempt`)를 5.2절 5번(`R3-m5`: 실패 시도가 남긴 바이트도 다음 트리 관측 + 현재 트리 리뷰로 판정) 기대에 맞게 갱신.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts`

#### 묶음 14c (`WP14c`): `extension.ts` 감독 `turn_end`·`message_end` 배선 및 전 구간 통합 검증

> **작업 지시 요약**
> - **바꿀 심볼**: `src/extension.ts` (`turn_end` `:3305` 및 백스톱 `message_end` `:3331`의 `releaseDirectorHolds` 직후 호출 2곳)
> - **만지면 안 되는 파일·심볼**: `void` 무처리 호출 금지(`.catch`로 경고 알림 격리 필수), 대화 종료·전환 해제 경로에서 호출 금지
> - **선행 묶음에서 받을 것**: 트랙 E(`WP8`)의 `src/extension.ts`와 트랙 F(`WP14b`)의 `runs.refreshDirectorTree`
> - **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts tests/controller.test.ts tests/arbiter.test.ts` (`tests/extension.test.ts` 전 구간 100% 통과 필수)

- **선행 묶음**: `WP8`, `WP14b` (트랙 E와 트랙 F 최종 합류).
- **소유 소스 파일 및 심볼 (1파일, 2지점)**:
  - `src/extension.ts`: `turn_end` (참고 `:3305`)와 백스톱 `message_end` (참고 `:3331`)에서 `releaseDirectorHolds(...)`가 예약을 해제한 직후 `runs.refreshDirectorTree(runs.runId()).catch(err => ...)`를 호출해 미처리 거부 없이 단일 비행 트리 관측을 기동.
- **소유 시험 파일**: `tests/extension.test.ts` (**전 구간 100% 통과 최종 책임**), `tests/controller.test.ts`, `tests/arbiter.test.ts`.
- **추가할 시험**: `tests/extension.test.ts`에 감독 직접 경로 편집 후 `turn_end`(및 백스톱 `message_end`)가 기동한 관측이 끝난 뒤 결과가 `reviewable`(`observedAfter.kind: "director-edit"`)로 전이됨을 검증하는 통합 시험 추가, 그리고 교차 트랙 병합 후 `tests/extension.test.ts`의 모든 사례가 예외 없이 통과함을 확정.
- **완료 확인**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts tests/controller.test.ts tests/arbiter.test.ts`

#### 묶음 15 (`WP15`): 일반 회귀 시나리오 고정 시험 작성, 전체 스위트·문서 마감

> **작업 지시 요약**
> - **바꿀 심볼**: `tests/work-model-v2-replay.test.ts` (**신규**), `docs/design.md`·`docs/usage.md` (개념·문구 동기화)
> - **만지면 안 되는 파일·심볼**: 런타임 소스(`src/**`) 동작 임의 변경 금지(전체 스위트 회귀 발견 시에만 원인 수정), 특정 세션·모델 고유명사 반입 금지
> - **선행 묶음에서 받을 것**: `WP14c`까지 합류 완료된 전체 런타임·확장 구현
> - **완료 확인**: `npm run check && node_modules/.bin/bun scripts/stage/bake.ts --check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests --parallel`

- **선행 묶음**: `WP14c`.
- **소유 파일**:
  - `tests/work-model-v2-replay.test.ts` (**신규**)
  - `tests/real-run-replay.test.ts` (기존 회귀 확인)
  - `docs/design.md`, `docs/usage.md` (구현 완료 시 Task·Dispatch·기준선·문구 설명 동기화)
- **추가할 시험**: 11.4절의 두 일반 회귀 시나리오(`director edit followed by verify, commit, review, and push keeps acceptance intact` 및 `director edit reaches verified with a single reviewer worker` — 관측 프로미스 완료 후 단언).
- **완료 확인**: `npm run check && node_modules/.bin/bun scripts/stage/bake.ts --check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests --parallel`

---

## 13. 열린 질문과 위험

### 13.1 열린 질문

1. **다중 결과 레인에서 `name: lane.name` 시도가 모든 결과를 건드리지 않고 끝났을 때의 처리**:
   - 본 설계(5.2절 3번)는 한 레인에 `r1`, `r2`가 함께 있을 때 `name: lane.name` 시도가 최소 1개 결과(`r1`)를 성립시키고 나머지 미접촉 `pending` 결과(`r2`)는 바이트 변경 없이 남겨 둔 경우에만 `r2`를 `pending`으로 두고, 어느 결과도 진전시키지 못한 시도는 지금처럼 `unmet`으로 기록해 무진전 판정(`no-progress`)이 정상 동작하게 한다.
2. **같은 레인 안의 서로 다른 결과(`r1`, `r2`)를 동시에 병렬 실행하고 싶은 경우**:
   - 3.2절 5번은 G1 단순성과 예약 해제 불변식을 위해 쓰기 예약과 `lane-busy`를 레인 단위로 유지한다. 두 결과를 동시에 병렬로 돌리려면 계획에서 두 개의 레인으로 나누면 되며(`src/runtime/lanes.ts:2035` 안내와 동일), 배정 단위 예약 세분화는 이번 범위 밖으로 둔다.

### 13.2 위험과 완화책

1. **계획 없는 쓰기 `Activity` 이후 지연 제출된 계획 경로의 기준선 한계**:
   - **위험**: 계획 없는 쓰기 `Activity`가 먼저 미추적·무시 파일을 만든 뒤 같은 실행 안에서 뒤늦게 `storm plan`(`setPlan`)이 제출되면, 비-Git 폴더나 미추적·무시 경로는 실행 시작 시점 바이트에 대한 양의 증거가 없다.
   - **완화**: 4.1절 3번의 단일 규칙으로 통합하여 `setPlan` 선언 시점의 현재 디스크 바이트를 기준선으로 삼는다. 선언 전에 이미 만들어진 파일을 바이트 수정 없이 공식 산출물로 삼으려면 기존 공유 산출물 채택(`observeExistingArtifact`) 경로로 `sha256`을 제시해 리뷰를 거친다.
2. **자동 시작 훅 기한(`PlanlessStart.deadline`)과 대규모 더티 워킹 트리**:
   - **위험**: 계획 없는 자동 시작은 감독의 첫 `task` 도구 훅 기한(`PlanlessStart.deadline`, `src/runtime/controller.ts:263-264`, `:1495`; 초과 시 `PLANLESS_DEADLINE` `src/runtime/planless.ts:33` 중단) 안에서 열리므로, 수천 개의 더티 파일을 시작 시점에 스캔하면 기한을 넘길 수 있다.
   - **완화**: 4.1절 2번에 따라 시작 시점 사전 더티·비표준 추적 확인에 짧은 시간 상한(`deadlineMs`)과 항목 수 상한(256개)을 두고, 초과 시 즉시 `truncated = true`로 끊어 이후 `setPlan` 경로를 선언 시점 디스크 스냅샷으로 넘긴다.
3. **역할 추측 제거 직후 감독 모델의 `name` 누락 습관(`answer` · 격리 `artifact` · 레거시 무결과 레인)**:
   - **위험**: 공유 `change`·공유 `artifact`는 트리 상태로 구제되고 리뷰 레인은 승인 리뷰어 판정 도착으로 완료되지만, `answer`·격리 보존 `artifact`와 비리뷰 무결과 레인은 이름 없이 `Activity`로 돌면 완료에 결속되지 않는다.
   - **완화**: `LANE_ADDRESS_HINT`(7.2절 1번)로 이름 지정 규칙을 먼저 알리고, 미완료 항목이 있는 역할에서 지명 없는 `Activity`가 정산되면 `activitySettlementNotice`(7.2절 2번)가 정확한 결과 ID 또는 레인 이름 지정을 한 줄로 안내한다.

---

## 부록: 리뷰 r1 반영 기록

리뷰 r1의 23개 지적(B1–B4, M1–M10, m1–m9)은 모두 코드(`경로:행`) 및 `omp` 19.2.1 소스와 일치함을 확인하여 전수 반영했다(미반영 항목 0건).

- **B1**: 3.2절 1·2번, 11.1절, 12절 WP4에서 존재하지 않던 `lane-agent` 거절 설명을 삭제하고, 역할 불일치·정형 작업 레인 이름은 지금 코드(`src/runtime/lanes.ts:532-539`) 그대로 `[storm:무계획]` 알림만 붙인 뒤 `Activity`로 배치하도록 수정했다.
- **B2**: 2.2절 상태도, 5.1절 C7 추가, 9.1절 7단계, 10절, 11.3절에서 `origin === "review"`인 행은 `reviewTree !== treeNow`일 때 지금 코드(`src/runtime/controller.ts:3951-3960`, `:5906-5925`) 그대로 `reviewable`로 강등됨을 명시하고, 이와 충돌하던 기존 13.1절 3번을 삭제했다.
- **B3**: 4.1절, 11.2절, 12절 WP3, 13.2절 1번에서 시작·선언 경로 스냅샷과 양의 증거 복원 조건 및 선언 시점 디스크 스냅샷 폴백을 정의하고 경계 시험을 추가했다.
- **B4**: 3.2절 1–3번, 11.1절, 12절 WP2·WP4에서 `validatePlan` 교차 이름 거절을 빼서 체크포인트 복원(`normalizeCheckpointPlan`) 깨짐을 막고, `lane.name` → `result.id` 단일 우선순위와 `storm plan` 응답의 경고 1줄로 대체했다.
- **M1**: 조정자 결정에 따라 3.3절 2번, 3.4절, 11.1절, 12절 WP8에서 `src/extension.ts:4701-4708`의 역할 추측만 제거하고, 디스크 승인 기록(`readWorkerAdmission`)의 레인 이름이 현재 계획의 비정형 동일 역할 레인과 정확히 같으면 그 레인에 묶으며 없으면 기존 거절 경로(`:4643-4645`, `:4712-4719`)를 그대로 유지하도록 정했다.
- **M2**: 조정자 결정에 따라 2.2절, 3.4절, 7.2절, 9.1절 6단계, 10절, 11.1절, 12절 WP10·WP14에서 리뷰 레인과 비리뷰 무결과 레인의 완료 규칙 및 이름 지정 알림 1줄, 레거시 무결과 계획 완료 불변을 명시했다.
- **M3**: 조정자 결정에 따라 3.2절 5번, 5.3절(전수 표), 10절 G1 행, 12절 WP4·WP10·WP12에서 쓰기 예약 키(`lane:<name>`)·해제 시점(`#reaped`)·`lane-busy`는 레인 단위로 유지하고 결과 ID 지명은 `targetResults`만 좁히며, 결과 순서 울타리는 `resultEpoch`로 바꾸어 표로 정리했다.
- **M4**: 4.3절 1번, 5.1절 C4, 11.3절, 12절 WP14에서 `#refreshTreeResults`가 행을 갱신할 때 `dependsOn`이 있으면 `ledgerInputSatisfaction`·`inputSnapshot`을 확인해 선행 `missing`이면 `unmet`으로 두고 충족 시 `row.consumed`를 결속하도록 추가했다.
- **M5**: 4.3절 1번, 9.1절 1단계, 10절 G1 행, 11.3절, 12절 WP5·WP14에서 지명된 열린 `Attempt`가 있거나 대상 경로와 겹치는 활성 쓰기 예약(`RunLanes.hasConflictingLiveWrite`)이 살아 있으면 `#refreshTreeResults`가 그 행을 건너뛰도록 추가했다.
- **M6**: 4.1절, 4.2절 표, 4.3절, 7.2절, 8.2절, 12절 WP1·WP12·WP14에서 작성자 증명이 아닌 관측 계기 `observedAfter`(`attempt` | `director-edit` | `round-check`), 비시도 관측 라벨 `"tree:<runId>"`, `origin: "tree"`로 정의를 바꾸고 존재하지 않는 쓰기 이벤트 채널 전제를 제거했다.
- **M7**: 4.1절, 8.2·8.3절, 10절 G4 행, 11.5절, 12절 WP9에서 이어 가기(`continue`) 시 이전 `runBaseline`을 승계하지 않고 기존 `proof` 재검증만 유지하며 미완료 행은 새 실행 시작 기준선을 쓰도록 고쳤다.
- **M8**: 전 절의 행 번호를 실제 소스 위치에 맞춰 정정하고, 12절은 함수·상수 이름으로 범위를 지정하며 행 번호는 참고로만 달았다.
- **M9**: 조정자 결정에 따라 12절을 작은 모델이 한 세션에 끝낼 수 있는 함수 6개 이하·소스 1~4개 단위의 묶음들로 세분화했다.
- **M10**: 12.1절에 묶음 간 TypeScript 시그니처 계약을 명시하고, 12.2절에서 병렬 묶음 간 소스·시험 파일 중복을 없애며 신규 파일 표시와 기대가 바뀌는 모든 기존 시험 파일의 소유 묶음·실행 명령을 지정했다.
- **m1**: 4.2절, 4.3절 1번, 10절 마지막 행, 11.5절, 12절 WP9에서 기계 기준 행의 행 단위 수용과 실행 단위 `verified`의 현재 트리 리뷰 요구를 일치시키고, 이어 간 실행에서 감독·트리 관측 행 복원 시 `own.directorEdit = true`를 세우도록 추가했다.
- **m2**: 7.2절 1번에서 `src/runtime/contract-text.ts:82`의 실제 `LANE_ADDRESS_HINT` 원문을 정확히 인용하고 참조처(`storm-tool.ts:659`, `plan-view.ts:101`)를 함께 적었다.
- **m3**: 1.1절 3번과 5.2절 3·4번에서 `#applyEvaluated`의 무변경 보존과 `#applyUnusableAttempt`의 `accepted` 보존은 이미 구현된 사실로 바로잡고 실제 덮어쓰기 지점만 정확히 서술했다.
- **m4**: 3.3절 1번과 11.1절에서 주소 해석 순서와 예약 주소(`all`, `parent`, `peers`) 제외 및 무워커 결과 무치환 규칙을 명시했다.
- **m5**: 3.3절 2번과 8.2절에서 `DispatchRecord`의 `state`·`outcome`과 `RunRecord.replacements?: number`, 후속 지시 상속 근거(`SpawnRecord.targetResults`) 및 재시작 뒤 디스크 승인 기록 복구 폴백을 명시했다.
- **m6**: 조정자 결정에 따라 3.4절, 9.1절 3단계, 11.1절, 11.4절의 커밋 준비 보조 워커 예시 이름을 일반 이름 `CommitHelper`로 교체했다.
- **m7**: 3.1절에서 호스트 `task` 스키마(`node_modules/@oh-my-pi/pi-coding-agent/src/task/types.ts:59-68`, `:146-235`)의 실제 필드와 `"+": "delete"` 키 삭제 규칙, Storm 핸들 치환으로 인한 중복 이름 거절 회피 근거로 교체했다.
- **m8**: 7.1절 표 마지막 행에 호스트의 비동기 `write agent://parent` 메시지(`docs/design.md:84`)가 존재하나 종결 보고가 아니므로 Storm이 정산·수용 근거로 쓰지 않는다는 설명을 추가했다.
- **m9**: 4.1절 2번, 11.2절, 12절 WP3·WP9, 13.2절 2번에서 계획 없는 자동 시작의 기한 안에 들도록 사전 더티 확인에 시간 예산(`deadlineMs`)을 걸고 초과 시 `truncated = true`로 선언 시점 스냅샷 폴백 경로로 넘기도록 반영했다.

---

## 부록: 리뷰 r2 반영 기록

리뷰 r2의 14개 지적(R2-M1–R2-M5, R2-m1–R2-m9)은 모두 코드(`경로:행`)와 일치함을 확인하여 전수 반영했다(미반영 항목 0건).

- **R2-M1**: 4.1절 2–4번, 11.2절, 12.1절, 12.2절 WP3·WP9에서 `setPlan`(`src/runtime/controller.ts:4497` 직후)이 새로 선언된 경로를 즉시 `captureDeclaredPaths`로 포착하도록 `WP9` 소유로 고정하고, 비표준 추적 파일 판별을 `git ls-files -t` 태그가 `'H'`가 아닌 모든 경로(`'S'` skip-worktree 포함)로 고쳤으며, 포착 실패 레인의 관측 건너뜀·시도 거절 유지와 수동 시작 `setPlan` → 감독 새 파일 생성 시험을 추가했다.
- **R2-M2**: 조정자 결정 (a)에 따라 4.3절 1번, 9.1절 1·5단계, 10절 G1 행, 11.3·11.4절, 12.2절 WP5·WP14에서 감독 편집 관측을 `turn_end`(및 백스톱 `message_end`)의 `releaseDirectorHolds`(`src/extension.ts:3305`, `:3331`) 직후로 옮기고 `hasConflictingLiveWrite`에서 감독 항목 예외를 완전히 없앴다.
- **R2-M3**: 4.3절 1번, 5.1절 C5, 5.3절 표, 11.3절, 12.2절 WP14에서 트리 관측 행이 검사 지연(`checkDeferred`)으로 남으면 `own.treeCheckDeferred`를 통해 `#hasDeferredCheck`가 참을 돌려주고 `#roundDecision`이 `#maybeRunChecks` 직후 `#refreshTreeResults`를 다시 부르도록 추가했다.
- **R2-M4**: 조정자 결정에 따라 12.2절에서 기존 `WP4`를 묶기(`WP4`)와 예약 조회·문구(`WP5`)로, 기존 `WP6`을 배치·스폰(`WP7`)과 후속 지시·허브(`WP8`)로, 기존 `WP9`를 보존 규칙(`WP11`)·`resultEpoch` 및 `own.settled` 전환(`WP12`)·C7 및 공유 산출물 리뷰(`WP13`)로 쪼개 모든 묶음을 함수 6개 이하로 맞췄다.
- **R2-M5**: 2.1·2.2절, 8.2절, 11절, 12.1·12.2절에서 (a) `refreshDirectorTree` 구현과 `extension.ts` 호출을 합류 묶음 `WP14`에 함께 두어 역방향 의존을 없애고, (b) `setPlan`(`WP9`)·`#unstartedLanes` 및 `#onIntegrationReceipt`(`WP12`)·`tool_result` 주소 해석 `:5573-5578`(`WP8`)의 주인을 지정했으며, (c) `dispatches`를 `Attempt` 전용으로 좁혀 생성(`WP10`)·폐기(`WP10`)·미정산(`WP11`)·정산(`WP12`) 전이를 완결하고, (d)·(e) 기존 회귀 시험 7종과 11절 신규 시험 전부를 묶음별로 배정했으며, (f) `TaskItemPlacement.note?: PlacementNote`와 경로별 `BaselinePathState` 캐시 타입으로 계약을 바로잡았다.
- **R2-m1**: 5.3절 표에 `:2422-2427`(`retryTaken`), `:2476`·`:2530`(`settledEpoch`), `:2517-2519`(구버전 열린 배정 부분집합 삭제), `:2586`·`:3796`·`:3801`(`own.settled` 디스패치 키 전환), `:2627`(`#unstartedLanes`), `:7692`·`:7785`(`#evaluateIntegrated`·`#onIntegrationReceipt`) 8개 레인 키 지점을 추가하고 매칭 횟수(17회)를 바로잡았다.
- **R2-m2**: `writeScope`(`src/runtime/lanes.ts:1009-1032`), `evaluateAnswer`(`src/runtime/result-evidence.ts:1395-1505`), `PreparedAttempt.epoch`(`:495`) 구분, `extension.ts`의 후속 지시 수신부(`:5573-5578`)와 감독 예약 해제부(`:3305`, `:3331`) 인용을 고치고 변경 없는 `src/view/results.ts`와 `src/runtime/checkpoint.ts`를 묶음 소유에서 뺐다.
- **R2-m3**: 2.2절 불변식 3, 9.1절 6단계, 10절 마지막 행, 11.1절, 12.2절 WP14에서 리뷰 레인은 레인 이름 정산이 있거나 승인된 무변경 리뷰어의 판정이 1회 이상 도착했을 때 `#planLanes`에서 `done`이 되도록 정의하여 이름 없는 리뷰어 허용, 무변경 감사 계획 조기 종료 방지, `dependsOn` 선행 준비 상태를 동시에 충족시켰다.
- **R2-m4**: 4.1절 1·3번과 11.2절에서 선언 시점까지 깨끗한 추적 파일(`git diff --quiet <base> -- <p>`)은 `--filters` 복원 대신 현재 디스크 바이트를 직접 읽게 하고, 대용량 파일은 기존 `captureSharedBaseline`의 `fileBytes` 접두 다이제스트·`truncated` 비교 규칙을 그대로 따르도록 통일했다.
- **R2-m5**: 5.1절 C7, 8.2·8.3절, 11.3절, 12.2절 WP13에서 C7 강등 시 `origin` 복원 조건을 `observedAfter`가 `director-edit`·`round-check`일 때만 `"tree"`, 그 밖에는 `"attempt"`로 뒤집어 `v1` 기록 호환성을 지켰다.
- **R2-m6**: 4.2절 표, 5.1절 C7, 11.3절, 12.2절 WP13에서 비격리 공유 `artifact`도 `#refreshResultReviews`(`src/runtime/controller.ts:3965`)에서 현재 트리 리뷰로 수용되도록 확장하고, 격리 보존 `artifact`는 `path` + `contains` 기계 수용만 지원하는 현재 코드 사실에 표를 맞췄다.
- **R2-m7**: 3.3절 1번, 11.1절, 12.2절 WP8에서 `agent://<결과 id>` 치환은 대소문자 정확 일치를 먼저 찾고 없을 때만 계획 내 유일한 대소문자 무시 일치를 쓰도록 고쳤다.
- **R2-m8**: 4.1절 2번, 12절 전체, 13.2절 2번에서 `PLANLESS_DEADLINE`을 `PlanlessStart.deadline`으로 고치고, 완료 확인 명령을 모두 `node_modules/.bin/bun`으로 적었으며, Mermaid 그래프의 `WP2 → WP10`(구 `WP2 → WP8`) 화살표를 빠짐없이 연결하고 결과 ID 역할 불일치 전용 안내 문구(`resultRoleMismatchNote`·`resultJobLaneNote`)를 3.2절 2번과 `WP4`에 넣었다.
- **R2-m9**: 4.3절 1번, 11.3절, 12.2절 WP14에서 `#refreshTreeResults`가 비동기 읽기 전후 `rowWitness`(`src/runtime/controller.ts:986`)를 대조하고 그 사이 열린 `Attempt`나 충돌 쓰기 예약이 생겼으면 행에 쓰지 않도록 경합 규칙을 추가했다.

---

## 부록: 리뷰 r3 반영 기록

리뷰 r3의 9개 지적(R3-M1–R3-M3, R3-m1–R3-m6)을 코드(`경로:행`) 및 기존 시험과 대조하여 전수 반영했다(코드와 다른 주장으로 기각한 항목은 없으며, R3-M3의 `pending` 행 처리만 기존 미정산·실패 사유 시험 불변식과 정합되도록 세분화했다).

- **R3-M1**: 4.1절 2–3번, 12.1절, 12.2절 `WP9`·`WP7`·`WP8`에 `RunControllerDeps.exec?: Exec` 선택 포트 추가(`src/runtime/controller.ts:1197`), `src/extension.ts:1780`의 `exec,` 1줄 배선(`WP9`를 `WP7` 선행으로 두어 병렬 소스 겹침까지 0으로 제거, 트랙 E는 `:1735-1805` 생성 블록 불접촉 명시), `tests/fake-session.ts:477` 옵션 전달, 포트 미주입 시 `truncated: true` 폴백 규칙을 명시했다.
- **R3-M2**: 12절 머리말 및 `WP4`·`WP7`·`WP8`·`WP14c`에서 (1) 병렬 묶음은 독립 워크트리에서 실행하고 합류 지점에서 병합한다는 실행 규칙을 명시하고, (2) `tests/agents.test.ts`(`:548-552`)·`tests/task-pins.test.ts`·`tests/unplanned-spawn.test.ts` 및 `tests/extension.test.ts`의 역할 추측 사례(`:780`, `:2696-2700`, `:7837` 등)를 깨뜨리는 `WP4`가 소유해 고치도록 옮겼으며, (3) `WP7`의 완료 확인을 `tests/extension.test.ts`로 바꾸고 다중 트랙 통합 시험(`tests/extension.test.ts`)의 단계별 통과·보고 책임과 `WP14c`의 최종 100% 통과 책임을 못박았다.
- **R3-M3**: 조정자 결정에 따라 5.2절 4번, 5.3절 표, 12.1절, `WP10`·`WP11`·`WP13`에서 `prepareAttempt`가 판정용 `baseline`과 별도로 시도 시작 스냅샷 `PreparedAttempt.attemptSnapshot`을 찍어 `#writePlaceUnchanged`(`:2485-2500`) 전용으로 쓰고, 동기 함수(`#applyBlockedAttempt`, `#applyUnusableAttempt`, `#reopenRows`)는 파일 읽기 없이 성립 행(`accepted`·`reviewable`)을 그대로 둔 채 다음 비동기 트리 관측(C1)과 종료 시 `#revokeUnlocatedAccepted`(`:6148`)에 맡기도록 반영했다. 아울러 아직 성립하지 않은 `pending`·`unmet` 행은 미전달·기종료 턴(`closeUndeliveredAttempt`, `#dropUnchangedEndedTurns`의 `turnEnded === true`) 무변경 드롭에서는 건드리지 않되, 정산 실패(`tests/controller.test.ts:4026`)와 진행 중 절단된 미종료 턴(`tests/controller.test.ts:3965`, `tests/real-run-replay.test.ts:755`)에서는 기존처럼 `unmet`(`finalized: "unsettled"`)을 기록하도록 코드 근거와 함께 구분했고, `WP11`에 `tests/controller.test.ts:3738`·`:3910` 기존 `v1` 단언 갱신 대상을 명시했다.
- **R3-m1**: 조정자 결정에 따라 기존 번호를 유지한 채 `WP12`를 `WP12a`(정산·미전달·평가 입구 `resultEpoch` 4함수)와 `WP12b`(`own.settled` 디스패치 키 일괄 전환·지연 검사·격리 신선도 6심볼)로 나누고, `WP14`를 `WP14a`(`#planLanes` 결과 완료·리뷰 레인 규칙 — 2단계로 앞당김)·`WP14b`(`#refreshTreeResults`·단일 비행 직렬화·`#roundDecision` 두 호출)·`WP14c`(`extension.ts` `turn_end`·`message_end` 배선) 셋으로 분할했으며, 전 묶음 첫머리에 4줄짜리 **작업 지시 요약**을 추가했다.
- **R3-m2**: 2.2절 (2), 5.3절 표 `:2466, :2476` 및 `:2517-2519` 행, 8.2절, `WP12a`에서 `closeUndeliveredAttempt`의 `resultEpoch`·`settledResultEpoch` 전환을 `WP12a` 소유로 배정하고, `settleAttempt` 구버전 삭제 루프(`:2517-2519`)가 지운 배정의 `DispatchRecord`를 `unsettled`로 전이하도록 명시했다.
- **R3-m3**: 4.1절 1–4번, 4.3절 1번, 12.1절, `WP3`·`WP9`·`WP10`·`WP14b`에서 (1) `result-evidence.ts:556`의 `readContained`(`FileState`·`ReadBudget`)를 export해 그대로 재사용하고, (2) 모든 Git 호출에 `-c diff.autoRefreshIndex=false`(`src/runtime/tree.ts:51-52`)를 붙이며 `git diff --quiet` 종료 코드 `0`/`1` 분기를 명시하고, (3) `ensureBaselineForLane`에 `artifactMode`를 추가했으며, (4) `own.baselineCapture` 직렬화 및 `pathStates` 미포착 경로의 관측 건너뜀·시도 거절 규칙을 추가했다.
- **R3-m4**: 4.3절 1번, 11.2·11.4절, `WP14b`·`WP14c`에서 컨트롤러가 `own.treeRefresh` 프로미스 하나로 진행 중인 트리 관측을 단일 비행 직렬화하고, `extension.ts` 호출부는 `.catch`로 경고 알림만 남기며, 시험 단언은 "그 관측이 끝난 뒤"로 적었다.
- **R3-m5**: 조정자 결정(앞쪽 채택)에 따라 5.2절 5번, 11.3절, `WP14b`에 "실패·취소된 시도가 남긴 바이트도 다음 관측에서 현재 트리로 판정한다(행 단위 수용은 선언된 기계 기준, 실행의 `verified`는 리뷰)"를 명시하고, 이를 금지하던 기존 `v1` 시험(`tests/controller.test.ts:3985`) 갱신을 `WP14b`에 배정했다.
- **R3-m6**: 6.3절, 7.2절 2번, `WP5`·`WP7`·`WP9`·`WP10`·`WP13`에서 (1) `WP9`의 `OwnRun` 신규 필드 7개 이름과 `summarizeRun` 변경(`replacements > 0`일 때만 표기)을 적고 무관한 `tests/plan.test.ts`를 뺐으며, (2) `WP13`에서 `tests/review.test.ts`를 빼고 `tests/controller.test.ts` 작성으로 고정했고, (3) `WP7`에서 불가능한 스폰별 다이제스트 키 분리를 삭제해 기존 `${runId}\0${lane.name}` 키 유지를 명시했으며, (4) `WP10`의 교체 워커 조회를 `agentForLane` 대신 `RunRecord.dispatches` 직전 기록으로 바꾸고 불필요한 `WP5` 선행을 제거했으며, (5) `WP5`의 `ledgerNotice` 후속 안내를 기존 `input.lane` 기반 `write agent://<레인 이름>`으로 통일했다.
