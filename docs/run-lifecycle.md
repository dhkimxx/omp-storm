# OMP Storm 실행 수명과 마무리 보고 재설계

이 문서는 OMP Storm(호스트 `omp` 19.2.1, 저장소 0.35.2 기준)의 **실행 수명**(언제 끝나고, 언제 기다리며, 어떻게 같은 실행으로 이어지는지)과 **마무리 보고**(끝나거나 멈출 때 사용자에게 무엇을 어떻게 보이는지)를 다시 설계한다. `docs/design.md`와 `docs/work-model-v2.md`의 네 보장(G1–G4)과 기록 규칙("평가를 거치지 않은 결과는 수용으로 적히지 않는다")은 그대로 둔다. 없애는 것은 진전 없음 종료(`no-progress`), 대화창 종료 카드, 마무리 보고 도구(`storm brief`), 같은 세션 안에서 새 실행으로 이어 가던 절차다.

경로는 저장소 루트 기준이고 `host:`는 `node_modules/@oh-my-pi/pi-coding-agent/src/`다. 코드 위치는 함수·상수 이름이 기준이고 행 번호는 참고다.

---

## 1. 문제와 근거

### 1.1 실사용에서 확인한 일곱 가지

1. **종료 카드가 잦고, 가장 흔한 것이 "진전 없음"이다.** 일정 기간의 종료 카드 가운데 `중단 · 진전 없음`이 약 43%, `완료 · 리뷰 통과`가 약 39%, `끝남 · 부모 트리 전후 비교에서 변경 없음`이 약 17%였다.
2. **카드 직후 사용자는 다시 묻거나 이어 가라고 말한다.** 카드는 평균 12줄(약 600자)인데, 직후 첫마디는 "이어가"이거나 "현황 브리핑", "어디까지 했지", "결과 설명해봐", "지금 상태 어때" 같은 되묻기였다. 카드는 사용자가 알고 싶은 것(무엇이 왜 막혔고 내가 무엇을 답해야 하는지)을 말해 주지 못했다.
3. **같은 막힘을 세 번 말하게 한 뒤 실행을 닫는다.** 감독이 첫 턴에서 "워커 시작이 막혀 진행할 수 없다"고 말하고 멈춰도 `roundProgressed`(`src/runtime/rounds.ts:690-708`)는 기준선이 없다는 이유로 진전으로 보고 `<storm-run round="2">`를 보낸다. 2라운드에서 같은 말을 하면 `stalled = 1`이지만 `NO_PROGRESS_ROUNDS = 2`(`:661`, `:758`)라 `ROUND_STALLED`(`:959-960`)를 붙인 3라운드를 한 번 더 보낸다. 감독이 같은 설명을 세 번 한 뒤에야 실행이 `no-progress`로 닫히고 카드가 뜬다.
4. **이어 가기는 새 실행이다.** 실행이 닫히면 잠금이 풀리고, "이어가"는 `continuationTask`(`src/runtime/resume.ts:302`)·`resumeSpec`(`:364`)과 체크포인트 재검증을 거쳐 새 `runId`를 연다. 대화 문맥이 그대로 살아 있는 같은 세션에서도 그렇다.
5. **마무리 보고 도구가 턴을 더 쓴다.** 감독은 `storm brief`(`src/tool/storm-tool.ts:201-230`, `:391-399`)로 구조화된 보고를 따로 내야 하고, 형식이 틀리면 "마무리 보고가 올바르지 않습니다 … 다시 제출하세요"를 받아 재제출에 한 턴을 쓴다.
6. **감독의 마지막 답과 카드가 겹친다.** 감독은 끝날 때 이미 결과를 정리해 말한다. 그 바로 뒤에 Storm이 카드나 한 줄 기록을 대화창에 끼워 넣는다(`#finalize`의 `closeoutBrief` → `renderCloseout` → `ui.record`, `src/runtime/controller.ts:7019-7038`).
7. **리뷰는 완료의 필수 조건인데 리뷰어를 띄울지는 감독 재량이다.** 변경이 있는 실행은 승인된 리뷰어의 통과 판정 없이는 `verified`가 되지 못한다(`reviewGate`). 그런데 리뷰어를 띄우는 것은 감독의 `task` 호출뿐이다. 감독이 리뷰를 빼먹고 "다 했다"고 멈추면 실행은 미검증으로 남고, 사용자가 "리뷰까지 해"라고 다시 말해야 한다.

### 1.2 목표와 바꾸지 않는 것

- **목표**
  1. 실행이 시작할 때도 끝날 때도 Storm은 대화창에 카드나 알림을 넣지 않는다. `storm brief`를 없앤다.
  2. Storm의 표시는 입력창 아래 상태줄 한 줄과 레인 뷰다. 자세한 것은 `/storm status`에 둔다.
  3. 감독이 바뀐 것 없이 멈추면 실행을 끝내지 않고 **대기**로 둔다. 사용자의 다음 말은 무엇이든 같은 실행을 잇는다. Esc도 실행을 끝내지 않는다.
  4. 진전이 있는 동안에는 지금처럼 다음 라운드를 보낸다. 남은 것이 리뷰뿐이면 Storm이 리뷰 단계를 끌고 간다.
  5. 감독이 사용자에게 설명하는 추가 턴은 공식 사실이 감독이 마지막으로 받은 것과 달라졌을 때만 쓴다.
- **바꾸지 않는 것**
  1. G1–G4(`docs/design.md:7-28`, `docs/work-model-v2.md` 10절).
  2. 기록 규칙. 원장 행 상태는 Storm의 평가기만 정하고 감독의 말은 증거가 아니다.
  3. 새 거절을 만들지 않는다. 이 문서가 바꾸는 거절은 문구뿐이다.
  4. `storm.run/v1` 기록. 옛 기록(`stopped`/`no-progress`, `interrupted`, `closeout` 초안, 이어 갈 수 있는 실행)은 변환 없이 읽는다.
  5. 워커는 모델의 `task` 호출로만 뜬다. 확장 API에는 하위 에이전트를 직접 띄우는 함수가 없다(`host:extensibility/extensions/types.ts`의 `ExtensionAPI`. 스폰에 관한 것은 `before_subagent_spawn` 사건뿐이다). Storm은 리뷰 단계를 구동하지만 스폰은 감독의 호출로 한다.

---

## 2. 결정 사항

| 번호 | 결정 | 근거와 효과 |
|---|---|---|
| **D1** | **`no-progress` 종료를 없애고 대기를 둔다.** | 미검증인 채 진전 없이 끝난 턴, 막힌 결과, 라운드 전송 실패, 정형 작업 펜스, 잠금 상승 실패는 실행을 닫지 않고 대기로 보낸다. 실행은 결과가 끝났을 때, 사용자가 `/storm stop`으로 끝냈을 때, 사용자가 정한 예산·시간·라운드 한도에 닿았을 때, 세션이 끝났을 때만 닫힌다. |
| **D2** | **진전은 Storm이 귀속할 수 있는 변화만 센다. 진전 없는 턴 뒤에는 재촉하지 않는다.** | 첫 턴도 기준선(0)을 갖는다. 근거 3의 세 번 반복이 사라진다. 행의 상태가 바뀐 것도 진전이다(4.2절). 예외는 D11 하나다. |
| **D3** | **Esc는 실행을 끝내지 않는다(사용자 결정).** | Esc로 끊긴 턴 뒤 실행은 대기로 간다. 끊긴 턴이 배치만 해 둔 일은 회수한다. `interrupted`는 `/storm stop`과 `/storm` 메뉴의 "지금 실행 끝내기" 두 동선에서만 적는다. |
| **D4** | **종료는 되돌릴 수 없는 일을 하기 전에 확정한다.** | 게이트에서 나온 종료(`verified` 등)는 살아 있는 작업이 있으면 `finish()`를 부르지 않고 **정산 대기**에서 기다렸다가 다시 판정한다. 드레인(`#deferFinalize`)은 강제·한도 종료 전용이고 한 방향이다. |
| **D5** | **한도의 뜻.** | `maxRounds`는 실행 전체에서 Storm이 보낸 라운드의 합계다(지금 뜻 그대로, 대기를 거쳐도 누적). `minutes`는 **일한 시간**이다(사용자 결정). 사용자를 기다린 시간 `pausedMs`는 세지 않는다. 예산은 실행이 열려 있는 동안의 지출 전부다. |
| **D6** | **카드·한 줄 기록·번호 선택·`storm brief`·시작 알림을 없앤다(사용자 결정).** | 종료 때 `storm-report`를 만들지 않는다. "Storm 실행을 시작합니다"와 "이번에 만들 결과"도 대화창에서 없앤다. 카드의 내용은 `/storm status`의 "최근 실행" 절로 옮긴다. 옛 세션의 카드를 다시 그리는 렌더러와 옛 `RunRecord.closeout` 읽기는 남긴다. |
| **D7** | **감독에게 넘기는 공식 사실 `<storm-facts>`와 지문 래치.** | Storm은 감독의 글을 해석하지 않는다. 공식 사실의 지문이 감독의 요청에 마지막으로 실린 것과 다를 때만 넘긴다. 종료 때는 고정된 순서의 표로 0턴/1턴을 정한다. 리뷰 없이 끝난 실행은 1턴이다(사용자 결정). 보조 활동이 있었어도 깨끗하게 끝난 실행은 0턴이다(사용자 결정). 예산을 넘긴 실행, 사용자가 끝낸 실행, Esc 뒤에는 턴을 열지 않는다. |
| **D8** | **상태줄 한 줄.** | 진행·대기·종료 뒤의 공식 판정을 한 줄로 보인다. 종료 뒤 줄은 "직전 실행"이라고 적고 다음 사용자 입력에서 내린다. |
| **D9** | **기록은 `status: "running"` + 부가 필드.** | 대기는 `waiting`, 활성 시간은 `pausedMs`로 적는다. 읽을 때 정규화하고 거부하지 않는다. 닫힌 실행의 이어 가기(`/storm` 메뉴, `storm continue`)는 복구 전용으로 남는다. |
| **D10** | **대기 중 다른 요청은 같은 실행에서 처리하고, 최근 요청이 먼저다(사용자 결정).** | 감독은 레인을 더하거나 보조 활동으로 처리한다. 대기에서 돌아온 사용자 턴은 그 턴이 시작할 때의 수치를 기준선으로 삼아 그 턴이 한 일만 진전으로 센다. 미뤄 둔 옛 결과는 감독이 손대기 전에는 라운드가 지목하지 않는다. 이전 결과를 닫는 것은 사용자의 제외나 `/storm stop`뿐이다. |
| **D11** | **리뷰는 Storm이 끌고 가는 기본 단계다(사용자 결정).** | 남은 것이 리뷰뿐이고 승인된 리뷰 역할을 쓸 수 있으면, 감독이 진전 없이 멈춰도 대기로 넘기지 않고 Storm이 만든 리뷰 과제를 실은 **리뷰 라운드**를 보낸다. 감독은 리뷰어에게 `task` 하나를 보내기만 하면 된다. 상한은 연속 2회다. |
| **D12** | **대기 중 다시 승인된 팀 설정은 같은 실행에 적용한다(사용자 결정).** | 설정에서 나온 실행 상태를 항목별로 유지·버림·다시 받음으로 정한다(4.9절). 리뷰 판정과 필수 검사는 새 설정에서 다시 받는다. 필수 묶음이다(`WP11`). `config` 대기는 진행 중인 계획이 새 설정에서 성립하지 않을 때만 난다. |
| **D13** | **진행 중에 Storm이 감독에게 보내는 글은 대화창에 그리지 않는다(사용자 결정).** | 인계·라운드·리뷰 라운드·조정 알림(`<storm-run …>`, `<storm-adjust …>`)은 감독에게 그대로 가고 문맥에도 남지만 사용자 말풍선으로 남지 않는다. 상태줄이 "라운드 N"을 보인다(6.5절). 호스트가 숨긴 턴에 Storm의 시스템 블록을 싣는지는 스파이크로 확인한다(`WP0`). |

---

## 3. 실행 상태 기계와 종료 사유

### 3.1 상태

디스크의 `RunStatus`는 지금 다섯 값(`src/runtime/run.ts:73`)을 그대로 쓴다. 메모리의 `OwnRun`이 아래 상태를 구분한다.

| 상태 | `OwnRun` 표지 | 디스크 `status` | `ending`·`abort`·`ledger.closing` | 잠금 | 뜻 |
|---|---|---|---|---|---|
| 진행(`active`) | 없음 | `running` | 안 건드림 | 보유 | 감독 턴, 워커, 필수 검사, 다음 라운드 타이머 |
| 정산 대기(`settling`) | `settleEnd: true` | `running` | **안 건드림** | 보유 | 게이트가 종료를 말했지만 살아 있는 작업이 있어 기다리는 중. 되돌릴 수 있다 |
| 대기(`waiting`) | `waiting: RunWaitingState` | `running` + `waiting` | 안 건드림 | 보유 | 사용자의 다음 말을 기다림 |
| 드레인(`draining`) | `ending` 설정, `drainTimer` | `running` | **설정됨** | 보유 | 강제·한도 종료가 정해졌고 살아 있는 작업이 끝나기를 기다림. 되돌릴 수 없다 |
| 종결(`settled`) | `#own` 없음 | `done`·`ended`·`budget-exceeded`·`stopped` | — | 해제 | 최종 기록이 디스크에 있음 |

디스크 값을 `running`으로 두는 이유는 셋이다. 옛 바이너리의 `isRunRecord`(`:75-87`)가 그대로 읽는다. 대기 중 호스트가 죽으면 `stopDeadRuns`(`src/runtime/janitor.ts:247`)가 `running` 조건으로 찾아 `host-ended`로 닫는다. `pruneRuns`(`run.ts:223`)와 `protectedResumeRunIds`(`resume.ts:188`)가 살아 있는 대기 실행을 지우지 않는다.

### 3.2 전이

```mermaid
stateDiagram-v2
    [*] --> active: 실행 시작
    active --> active: 턴 끝 · 진전 있음 → 다음 라운드 / 리뷰만 남음 → 리뷰 라운드
    active --> waiting: 턴 끝 · 진전 없음 / 막힘 / Esc / 전송 실패 / 펜스 / 잠금 실패
    active --> settling: 게이트 종료 판정 + 살아 있는 작업 있음
    active --> settled: 게이트 종료 확정(살아 있는 작업 없음)
    settling --> settled: 작업 끝남 → 다시 판정해도 종료
    settling --> active: 작업 끝남 → 다시 판정하니 진전 있는 미검증 / 새 턴 시작
    settling --> waiting: 작업 끝남 → 다시 판정하니 진전 없는 미검증
    waiting --> active: 새 턴 시작(사용자 말, 워커 결과가 깨운 턴, 사실 턴, 조정 알림)
    waiting --> active: 대기 중 재판정에서 진전(워커 정산, 펜스 해제, 조정) → 라운드
    active --> draining: 한도 종료·/storm stop·세션 종료 + 살아 있는 작업 있음
    waiting --> draining: /storm stop·세션 종료·예산 도달 + 살아 있는 작업 있음
    settling --> draining: 강제 종료 도착
    active --> settled: 한도·강제 종료(살아 있는 작업 없음)
    waiting --> settled: /storm stop·세션 종료·예산 도달(살아 있는 작업 없음)
    draining --> settled: 작업 끝남
```

`draining`에서 나가는 화살표는 `settled` 하나뿐이다. 종료를 철회하는 길은 `settling`에만 있다.

### 3.3 종료 사유

| 분류 | `endReason` | `status` | 새 런타임에서 적는 조건 | 새로 적는가 |
|---|---|---|---|---|
| 완료 | `verified` | `done` | 미제외 선언 결과가 모두 `accepted`이고 게이트 통과, 3.4절의 확정을 지남 | 예 |
| 종결 | `no-changes` | `ended` | 부모 트리가 기준선과 같고 열린 레인이 없음 | 예 |
| 종결 | `no-declared-results` | `ended` | 선언 결과가 없는 계획 없는 실행이 끝남, 또는 **선언 결과가 전부 사용자 제외**인데 게이트 통과 | 예 |
| 종결 | `unreviewed` | `ended` | `quick` 단독 변경(게이트 `none/quick-only`). 다른 뜻으로 쓰지 않는다 | 예 |
| 종결 | `no-reviewer` | `ended` | 쓸 수 있는 리뷰 역할이 없음 | 예 |
| 사용자 정지 | `interrupted` | `stopped` | **`/storm stop`, `/storm` 메뉴의 "지금 실행 끝내기"** 둘뿐 | 예(뜻 축소) |
| 한도 | `budget` | `budget-exceeded` | 관측 지출이 `budget.perRunUsd`에 닿음 | 예 |
| 한도 | `round-limit` | `stopped` | Storm이 보낸 라운드 합계가 `maxRounds`에 닿았는데 미검증 | 예 |
| 한도 | `time-limit` | `stopped` | 일한 시간(4.7절, 사용자 결정)이 `minutes`에 닿았는데 미검증 | 예 |
| 세션 | `shutdown` | `stopped` | 세션 종료·전환·분기·초기화 | 예 |
| 세션 | `host-ended` | `stopped` | 호스트가 죽어 다음 시작 때 `stopDeadRuns`가 닫음 | 예 |
| 시작 | `start-failed` | `stopped` | 첫 턴 전에 시작이 무산됨 | 예 |
| 옛 기록 | `no-progress` | `stopped` | 적지 않는다. `END_LABEL`·`END_STATUS`·`stopWords`의 항목은 읽기용으로 남긴다 | **아니오** |

- **`interrupted`의 옛 뜻.** 옛 기록의 `interrupted`(Esc로 끝난 실행 포함)는 그대로 읽고 `사용자가 중단`으로 보이며 이어 갈 수 있다.
- **지금 `interrupted`를 적는 다른 두 곳을 바꾼다.** 검사 직전 잠금 상승 실패(`controller.ts:5995-5998`)와 라운드 프롬프트 준비 중 Esc(`:6202-6203` `promptDropped`)는 종료가 아니라 대기다(4.5절).
- **`status`는 사유와 따로 정해진다.** `ledger.exceeded`면 사유가 무엇이든 `budget-exceeded`다(`:6959`). 5.3절의 예산 판정은 사유가 아니라 이 `status`를 본다.

### 3.4 종료 확정 절차 (게이트에서 나온 종료)

`finish()`(`:6263-6291`)는 드레인에 들어가기 전에 `#generation`을 올리고, `own.ending`을 세우고, `noteRunEnd`를 적고, `own.abort.abort()`를 부르고, `ledger.closing`을 세운다. `own.abort`는 실행당 하나(`:1159`)라 다시 열 수 없고, 그 뒤 감독 쓰기·정산·검사·잡·권한이 전부 "끝나는 중"으로 거절된다. 그래서 종료를 되돌리는 길은 `finish()` **앞**에 둔다.

게이트에서 나온 종료는 `verified`, `no-changes`, `unreviewed`, `no-reviewer`, `no-declared-results`다. `#decide`·`#look`이 이 판정을 받으면 `#stop`을 바로 부르지 않고 `#confirmEnd(own, reason, ctx)`를 부른다.

1. **살아 있는 작업이 있으면 정산 대기.** `#hasLiveWork(own)`(`:6441-6453`)가 참이면 `own.settleEnd = true`를 세우고 `#arm(own, ctx, drainPollMs)`로 다시 본다. `ending`·`abort`·`ledger.closing`은 건드리지 않는다. 워커의 결과는 평소처럼 정산된다. 알림은 띄우지 않는다.
2. **다시 볼 때.** `#look`은 `settleEnd`가 서 있으면 `#held`를 보지 않고 먼저 `#hasLiveWork`를 본다. 아직 있으면 다시 `#arm`. 없으면 `settleEnd`를 지우고 `#roundDecision(own, true)`로 처음부터 판정한다. 결과가 종료면 3번, `continue`면 평소의 라운드 전송(보류 문 적용), `wait`면 대기 진입이다.
3. **`verified`는 현재 근거를 한 번 더 읽는다.** `#revokeUnlocatedAccepted(own)`을 `restoredOnly` 없이 부른다(지금은 `#finalize`가 `#own`을 놓은 뒤 `:6918`에서 부른다). 실행이 살아 있으므로 근거가 사라진 행은 표지 없이 다시 열리고, 게이트를 다시 계산한다. 더는 통과가 아니면 그 판정을 따른다(행 증인이 바뀌었으므로 보통 다음 라운드).
4. **같은 동기 구간에서 확인하고 `finish`.** 3번 뒤 한 동기 구간에서 셋을 확인한다: `#live(own, turns)`, `!#hasLiveWork(own)`, 그리고 `verified`면 **미제외 행이 전부 `accepted`**. 셋 다 참이면 `#stop(own, reason, ctx)`를 부른다. 행 확인이 거짓이면 종료하지 않고 2번의 판정으로 돌아간다(지금 `#finalize`의 방어선 `:6932-6934`가 하던 확인을 이 자리로 옮긴 것이다). `finish()`의 살아 있는 작업 확인과 `#finalize` 첫머리의 확인(`:6854`)까지 `await`가 없으므로 게이트에서 나온 종료는 드레인에 들어가지 않는다.
5. **`#finalize`가 확정된 `verified`에서 건너뛰는 것은 하나다.** 전체 근거 재확인(`#revokeUnlocatedAccepted`, `:6918`)만 건너뛴다. 3번에서 읽은 뒤로 Storm이 가진 작업이 없고 `ending`이 서 있어 행이 바뀔 수 없다. **닫기 단계는 돌린다**(`#dropUnchangedEndedTurns`·`#closePendingAttempts`·`#closeUnintegrated`·`#syncConfigRefusals`·`#syncResults`, `:6909-6913`). 정산되지 않은 배정이 `done` 기록에 열린 채 남지 않게 하려는 것이다. 닫기 단계는 `accepted` 행을 건드리지 않는다(`#reopenRows`는 종료 때 `accepted`·`reviewable` 행을 건너뛰고, `#closeUnintegrated`는 `pending` 행만 닫는다). 그래서 `verified`를 `no-progress`로 낮추던 분기는 닿지 않으므로 지운다. 다른 종료 사유의 `#finalize`는 지금처럼 닫기 단계와 전체 재확인을 하고 바뀐 행에 `finalized` 표지를 단다(사유는 바뀌지 않는다).
6. **새 턴이 먼저 오면.** `onAgentStart`가 `settleEnd`를 지운다. 그 턴의 끝에서 다시 판정한다.
7. **강제·한도 종료가 먼저 오면.** `finish(reason)`이 지금 경로로 드레인한다. 드레인 경고(`:6319`)는 이 경로에서만 뜬다.
8. **정산 대기가 길어지면.** 30초(`DRAIN_MAX_MS`, `:288`)가 지나도 살아 있는 작업이 남아 있으면 상태줄에 `마무리 대기 · 워커 N`을 보이고 `/storm status`가 "종료 판정 뒤 워커 N개를 기다리는 중 · 끝내려면 /storm stop"을 적는다. 대화창 알림은 없다. 상한은 두지 않는다(워커를 기다리는 보통의 실행과 같다).

이 절차로 `#recheckVerified`(`:6366-6391`)와 `finish`·`#finishDeferred`의 `own.drained` 재확인 분기는 닿는 곳이 없어 지운다. `#finishDeferred`의 대체값 `own.ending ?? "no-progress"`(`:6348`)도 지운다(`finish()`가 드레인 전에 `own.ending`을 항상 채운다, `:6272`).

**선언 결과가 전부 사용자 제외인 경우.** 지금은 `#finalize`가 `verified`를 `no-progress`로 낮춘다(`onlyExcluded`, `:6932-6934`). 새 규칙은 판정 단계에서 정한다. `decideTurn`이 `allExcluded` 입력을 받아 게이트 통과를 `no-declared-results`로 끝낸다. 표시 문구는 `runReasonLabel`이 `ALL_EXCLUDED_VERDICT`("결과 전부 사용자 제외")로 낸다.

### 3.5 `no-progress`를 만들던 일곱 곳

| # | 위치 | 지금 | 바꿈 |
|---|---|---|---|
| 1 | `decideRound` 막힘 분기(`rounds.ts:753-755`) | `end no-progress` | `decideTurn`이 `{ action: "wait", cause: "blocked" }` |
| 2 | `decideRound` 무진전 분기(`:757-763`) | 두 번째에 `end no-progress`(계획 없는 실행은 `unreviewed`·`no-declared-results`) | 리뷰만 남았으면 리뷰 라운드(4.3절), 아니면 첫 번째에 `{ action: "wait", cause: "stalled" }`. 계획 없는 실행의 공유 변경도 끝내지 않는다 |
| 3 | `#decide` 정형 작업 펜스(`controller.ts:5555`) | `aborted ? interrupted : no-progress` | `#enterWaiting(own, "job-fence")`. Esc도 대기 |
| 4 | `#decide` 필수 검사 한 번 보기(`:5565`) | `round-limit`·`no-progress` 종료 전에 검사만 한 번 | `round-limit` 종료와 `wait` 판정 전에 한 번. 통과하면 3.4절로, 아니면 원래 판정(한도 종료 또는 대기) |
| 5 | `#sendRound` 전송 실패(`:6206-6207`) | 경고 알림 뒤 `no-progress` | 알림 없이 `#enterWaiting(own, "send-failed")` |
| 6 | `#finishDeferred`·`#recheckVerified`(`:6348`, `:6390`) | 드레인 뒤 통과가 깨지면 `no-progress` | 3.4절: 게이트 종료는 드레인에 들어가지 않는다. 두 대체값 삭제 |
| 7 | `#finalize` 방어선(`:6933-6934`) | `verified`인데 행이 수용이 아니면 `no-progress` | 확인을 3.4절 4번으로 옮김. 전부 제외는 판정 단계에서 `no-declared-results`. 분기 삭제 |

---

## 4. 라운드·대기 규칙

### 4.1 턴이 끝난 뒤의 판정 순서

`#turnSettled`(`controller.ts:5533-5547`)과 순수 함수 `decideTurn`(`rounds.ts`, 신설)이 아래 순서로 정한다.

1. `own.ending`이 서 있으면 그 사유로 끝낸다(예산 `stop`의 중단된 턴, 턴 중 `/storm stop`).
2. 턴이 Esc로 끊겼으면(`turnAborted`, 비동기 대기 중 Esc인 `stoppedWait`) 트리를 읽지 않고 `#enterWaiting(own, "interrupt")`. 게이트를 계산하지 않는다(4.6절).
3. `own.jobFence`가 있으면 `#enterWaiting(own, "job-fence")`.
4. `#roundDecision`이 게이트를 계산하고 `decideTurn`을 부른다. `decideTurn`의 순서는 다음과 같다.
   1. 게이트 `none` → 종료(`quick-only`면 `unreviewed`, 아니면 `gate.why`)
   2. 게이트 `passed` → `noDeclaredResults || allExcluded`면 `no-declared-results`, 아니면 `verified`
   3. `overBudget` → `budget`
   4. 계획 없는 실행에서 워커 자기 체크아웃의 변경뿐이고 부모 트리·감독 편집이 없음 → `no-declared-results`(지금 규칙)
   5. `turns >= maxRounds` → `round-limit`
   6. `activeMs >= minutes * 60_000` → `time-limit`
   7. `gate.cause === "results" && gate.resultRemedy === "blocked"` → `wait blocked`
   8. 열린 행이 미뤄 둔 것뿐(`gate.resultRemedy === "set-aside"`, 4.11절) → `wait stalled`
   9. `turnProgressed`가 참 → `continue`(`round = turns + 1`. 리뷰만 남았으면 `review: true`)
   10. 진전은 없지만 리뷰만 남았고, 기준선이 대기에서 확정된 것이 아니고(`since.from !== "wait"`), 재촉 상한이 남음(4.3절) → `continue`(`review: true`)
   11. 그 밖 → `wait stalled`
5. **`config` 판정의 자리.** `#roundDecision`은 `decideTurn`의 결과를 받은 뒤 재결속 실패 표지(`own.rebindFailed`, 4.9절)가 서 있으면 `continue`와 `wait`를 `{ action: "wait", cause: "config" }`로 바꾼다. 종료 판정은 바꾸지 않는다(이미 통과한 실행과 한도에 닿은 실행은 끝난다). 표지가 서 있는 동안 라운드가 가지 않는다.
6. 판정 처리: 한도 종료는 `#stop`(살아 있는 작업이 있으면 드레인). 게이트 종료는 3.4절. `continue`는 `#arm(roundDelayMs)` 뒤 `#look`이 다시 판정해 `#sendRound`. `wait`는 `#enterWaiting`(준비된 필수 검사가 있으면 3.5절 4번의 한 번 보기 뒤).

### 4.2 진전의 정의

진전은 **Storm이 누가 했는지 귀속할 수 있는 변화**만 센다. 작업 트리 지문의 변화는 세지 않는다. 외부 프로세스나 사용자가 파일을 건드리는 것만으로 라운드가 이어지면 기본 한도가 없는 라운드가 끝없이 돈다(`rounds.ts:692-694`가 막는 것과 같은 고리다).

```ts
/** 기준선을 확정한 때 팀이 해 둔 일. 그 뒤의 턴이 움직여야 하는 것. */
export interface TurnBaseline {
	/** 기준선을 확정한 사건. "wait"는 대기 진입과 대기에서 돌아온 사용자 프롬프트다. */
	from: "start" | "round" | "wait";
	changes: number;   // gate.changes: 워커가 기록한 변경 수
	reviews: number;   // gate.reviews: 승인된 리뷰어의 판정 수
	requests: number;  // gate.requests: 승인된 워커 요청 수
	edits: number;     // 감독 경로 편집 커밋 수(noteDirectorEdit가 올린다)
	result?: string;   // gate.resultProgress: 게이트가 지목한 열린 행 하나의 증인
	tree?: true;       // 그때의 판정이 외부 작성자가 움직인 트리의 재리뷰만 요구했다(gate.by === "tree")
	ledger?: string;   // 행 표지(아래)
}
export const ZERO_BASELINE: TurnBaseline = { from: "start", changes: 0, reviews: 0, requests: 0, edits: 0 };
```

- **기준선을 확정하는 때는 넷이다.**
  1. 실행 시작: `own.progress = own.lastSeen = { ...ZERO_BASELINE, ledger: #ledgerMark(own) }`. 행 표지는 시작 때의 행으로 채운다. 이어 가기로 연 실행은 이어받은 행이 처음부터 `accepted`라(`controller.ts:2045`), 표지를 비워 두면 아무 일도 하지 않은 첫 턴이 진전으로 잡힌다. 새 실행도 빈 문자열과 `undefined`가 달라지지 않게 같은 함수의 값을 쓴다. `lastSeen`도 같은 값에서 시작하므로 판정 전에 대기에 들어가도(첫 턴의 Esc) 기준선이 비지 않는다.
  2. 라운드를 보낼 때: `own.progress = { ...own.lastSeen, from: "round" }`.
  3. 대기에 들어갈 때: `own.progress = { ...own.lastSeen, from: "wait" }`.
  4. **대기에서 돌아오는 사용자 프롬프트**(`onUserPrompt`, `own.progress.from === "wait"`일 때): 값싼 수치만 그 자리에서 다시 읽어 기준선을 맞춘다. `changes`·`reviews`·`requests`는 게이트가 세는 것과 같은 함수(`gateCounts`, `rounds.ts`에서 내보낸다)로 에이전트 원장에서 세고, `edits`와 `ledger`는 메모리에서 읽는다. 트리와 git은 읽지 않는다. 증인 `result`는 지운다(다음 판정의 증인이 새 기준이 된다). `tree` 표지와 `from: "wait"`는 그대로 둔다.
- **수치는 `gateCounts` 하나로 견준다.** 결과 게이트는 바탕 게이트가 `none`·`passed`면 `changes`·`reviews`·`requests`를 0으로 채운다(`rounds.ts:464`). 4번이 실제 수를 기준선에 넣고 다음 판정이 게이트의 0과 견주면 없는 진전이 생긴다. 그래서 `#roundDecision`은 판정할 때도 `gateCounts`의 값을 `now.counts`로 넘기고 `lastSeen`에 그 값을 둔다. `turnProgressed`는 게이트의 수치가 아니라 `now.counts`를 `since`와 견준다.
- **4번의 뜻.** 대기에서 돌아온 사용자 턴은 **그 턴이 한 일만** 진전으로 센다. 대기 중에 뒤늦게 끝난 워커의 결과나 Esc로 끊긴 턴이 남긴 변화는 그 프롬프트에서 기준선에 흡수된다. 사용자가 잡담 한마디를 했다고 Storm이 끊긴 일의 후속 라운드를 보내지 않는다. 사용자가 시킨 일을 감독이 하면(편집, 워커, 리뷰) 그것이 진전이다.
- **그 사이의 턴은 기준선을 옮기지 않는다.** `#roundDecision`은 판정할 때마다 그때의 수치를 `own.lastSeen`에 둔다. 워커 결과가 깨운 턴과 라운드 사이에 끼어든 사용자 턴(`from === "round"`)은 기준선을 건드리지 않는다. 그래서 보내기로 한 라운드가 사용자의 곁질문 하나로 사라지지 않고, 같은 턴 뒤의 두 판정(`#decide`와 `#look`)이 같은 기준선을 쓴다. `since === undefined → true`(`:691`)는 없어진다.
- **게이트 없이 들어간 대기.** Esc와 정형 작업 펜스는 게이트를 계산하지 않고 대기에 들어가므로 `lastSeen`이 그 턴 이전의 값이다. 펜스는 해제 뒤의 재판정이 그 턴의 변화를 진전으로 잡아 라운드를 보낸다(의도한 동작이다. 펜스는 사용자의 중단이 아니다). Esc는 재판정이 없고 다음 사용자 프롬프트가 4번으로 흡수한다(의도한 동작이다. 4.6절).
- **증인은 이어받는다.** 결과 게이트가 아닌 판정을 거쳐도 마지막 증인을 유지한다(`lastSeen.result = gate.resultProgress ?? 이전 값`, 지금 `#sendRound`의 규칙 `controller.ts:6143`).
- **행 표지 `ledger`.** 미제외 행 가운데 `state !== "pending"`인 것의 `id:state`와 끝난 레인의 이름을 순서를 고정해 이은 문자열이다. 컨트롤러가 만든다. `attemptId`와 `contentVersion`은 넣지 않는다(같은 상태에서 시도만 바뀐 것은 아래 5번의 증인이 본다). 계획에 레인을 더하는 것만으로는 바뀌지 않는다(더한 행은 `pending`이다).
- **`turnProgressed(gate, since, now, flags)`.** `now`는 `{ edits, ledger, counts }`(`counts`는 `gateCounts`의 `{ changes, reviews, requests }`), `flags`는 `{ adjusted }`다.
  0. `adjusted`이면 참. 사용자의 조정(제외·재시도)은 새 외부 사실이다. 지금 조정이 기준선을 지워(`delete own.progress`, `:5226`·`:5318`) 다음 판정을 진전으로 치는 것과 같은 효과이고, 그 줄은 `own.adjusted = true`로 바꾼다. **기준선을 확정할 때 지운다**(라운드 전송, 대기 진입). 판정에서 지우지 않는다. 같은 턴 뒤의 `#decide`와 `#look`이 같은 값을 봐야 하기 때문이다.
  1. `since.tree === true && gate.by === "tree"`이면 거짓(지금 규칙 그대로).
  2. `now.counts.changes`·`now.counts.reviews`·`now.edits` 중 하나가 `since`와 다르다.
  3. 결과 게이트가 아니면(`gate.cause !== "results"`) `now.counts.requests`가 다르다.
  4. **행 표지가 다르다**(`now.ledger !== since.ledger`). 어느 행이든 상태가 바뀌었거나 레인이 끝났다.
  5. 결과 게이트이면 증인이 바뀌었다: `since.result`와 `gate.resultProgress`가 둘 다 있고 서로 다르다.
- **4번이 필요한 이유.** 게이트의 증인은 지목된 행 **하나**만 본다(`resultWitness`, `rounds.ts:459-466`). 답변 레인 둘 가운데 하나만 제출된 턴은 변경 수가 0이고(`changed: false`) 지목된 행의 증인이 그대로일 수 있다. 행 표지는 모든 행을 보므로 그 턴을 진전으로 잡아 리뷰 라운드가 간다.
- **계획만 세운 턴.** 행이 전부 `pending`이면 행 표지가 비어 있고 증인이 처음 생긴 것은 5번에 걸리지 않으므로(둘 다 있어야 한다) 진전이 아니다. 지금 설계의 "증인이 처음 생겼을 때" 규칙은 4번이 대신한다.
- **정형 작업과 필수 검사.** 따로 세지 않는다. 잡은 결과 행의 상태와 증인으로, 감독 편집은 `edits`와 트리 관측이 바꾼 행의 상태로 잡힌다. Storm이 돌린 검사는 감독의 진전이 아니다.
- **외부 작성자.** 외부 프로세스가 파일을 건드리면 트리 관측(`#refreshTreeResults`)이 행의 상태를 바꿀 수 있다(수용된 행이 다시 리뷰 대기로). 그 판정은 `gate.by === "tree"`이고, 같은 일이 되풀이되면 1번이 4번보다 먼저 거짓을 낸다. 지금의 고리 방지와 같다.

결과: 계획만 세우고 스폰이 거절돼 멈춘 첫 턴은 `wait`가 되고 `<storm-run>`이 가지 않는다. 워커가 파일을 고쳤거나, 답을 제출했거나, 리뷰어가 판정했거나, 감독이 직접 고친 턴 뒤에는 다음 라운드가 간다.

### 4.3 리뷰 라운드 (사용자 결정)

리뷰는 변경이 있는 실행이 `verified`가 되는 필수 조건이다. 그 단계를 감독의 재량에 두지 않고 Storm이 끌고 간다. 스폰은 감독의 `task` 호출로 한다(1.2절).

**(가) 리뷰만 남은 때.** `reviewDue(gate, since, reviewerUsable)`(`rounds.ts`, 순수 함수)가 참인 때다.

- 승인된 리뷰 역할을 쓸 수 있다(`usableRole(config, "reviewer")`).
- 게이트가 미검증이고 트리를 읽을 수 있다(`gate.unread !== true`. 읽지 못한 트리에는 판정을 묶을 수 없어 리뷰가 고리를 돈다).
- 다음 중 하나다.
  - 게이트의 원인이 리뷰다: `no-review`, `stale-review`, `unbound`, `no-proof`.
  - 결과 게이트이고 지목된 행의 다음 행동이 리뷰다(`gate.cause === "results" && gate.resultRemedy === "review"`). 지목 순서(`REMEDY_ORDER`, `rounds.ts:398`)가 작업과 재계획을 리뷰보다 앞에 두므로, 이때는 손댈 작업이 남은 행이 없다.
- 아닌 것: `incorrect`·`p0`(고칠 것이 먼저다), `coverage`(검사는 Storm이 돌린다), `lanes`, 다른 다음 행동의 결과 게이트, 외부 작성자가 움직인 트리의 재리뷰가 되풀이되는 경우(`since.tree && gate.by === "tree"`).

**(나) 리뷰 라운드.** `reviewDue`가 참인 상태에서 보내는 라운드다. 진전이 있어 가는 라운드도, 진전 없이 가는 재촉도 같은 꼴이다. Storm이 만든 리뷰 과제를 싣는다.

- **리뷰 과제는 두 부분이다.**
  1. **트리 리뷰 과제.** 트리 판정이 풀 수 있는 것이 있을 때만 만든다(`change` 종류의 `reviewable` 행, 게이트의 리뷰 원인). `buildReviewBrief`(`src/runtime/review-brief.ts`, 신설, 순수 함수)가 만든다.
  2. **범위 지정 제출 묶음.** 답변과 보존 산출물이다. 지금의 묶음 그대로다(`#pendingAnswerPackets`, `controller.ts:3491`. 원문·영수증·인용 위치를 싣는다).
- **트리 리뷰 과제의 내용.** 1,536바이트 이내(`REVIEW_BRIEF_MAX_BYTES`), 모든 값은 정제한다(5.5절의 `scrub`).

  ```
  [storm:review] Review task from Storm for run <runId> (not a verdict). Judge the exact current work tree.
  Why: <게이트 원인 한 문장, rounds.ts의 CAUSE>
  Results to judge:
  - <id> [change] lane <lane>: <criterion> (path <path>)
  - … (6줄까지, 넘치면 "- … N more: storm status")
  Changed paths this run recorded: <path>, <path> (12개까지, +N more)
  Changes with no recorded path: <n> (diff against the run's base to find them)
  Required checks Storm runs itself (not your verdict): <name>, <name>
  Finish with the verdict payload. A `correct` verdict counts only for this exact tree and only while no P0 is open.
  ```

  - 판정할 결과: 열린 `change` 행의 `id`, 레인, 기준(`criterion`), 관측 경로(`path`).
  - 바뀐 경로: 그 행들의 `path`와 변경을 기록한 레인의 `files`. Storm이 경로를 모르는 변경(계획에 묶이지 않은 워커, 감독 편집)은 건수만 적고 실행의 기준 커밋과 비교하라고 한다. 리뷰어는 이미 그 기준을 받는다(`ReviewerBaseline`, `extension.ts:730-738`).
  - 확인 기준: 행마다 `criterion` 한 줄. 필수 검사는 이름만 적고 Storm이 직접 돌린다고 밝힌다.
  - **구역별 한도와 자르는 순서.** 기준(`criterion`)은 행마다 `clipBytes(…, 120)`, 경로 하나는 `clipBytes(…, 96)`으로 자른다. 고정 문장(첫 줄, `Why:`, 마지막 줄)은 자르지 않는다. 조립한 글이 1,536바이트를 넘으면 뒤에서부터 구역을 줄인다: ① 검사 이름 줄을 `Required checks Storm runs itself: <n>`으로, ② 바뀐 경로를 6개로, ③ 판정할 결과를 3줄로(나머지는 `- … N more: storm status`), ④ 바뀐 경로 줄을 건수만으로. 그래도 넘는 경우는 없다(고정 문장과 3줄의 상한 합이 1,536보다 작다).
- **감독이 하는 일.** 승인된 리뷰어에게 `task` 하나를 보낸다. 과제 글은 한 줄이면 된다. 라운드 메시지가 호출 꼴을 그대로 준다.
- **Storm이 과제를 붙인다.** 붙이는 자리는 지금 묶음이 붙는 두 곳이다: 감독의 `task`(`withAnswerReviewTask`, `extension.ts:714`, 호출부 `:4631`)와 리뷰어에게 보내는 후속 지시(`:4987`). `takeAnswerReviewBatch`(`controller.ts:3538`)를 `takeReviewAttachment`로 넓힌다.
  - 이번 라운드의 트리 리뷰 과제를 아직 붙이지 않았으면 그것을 앞에 둔다. 라운드당 한 번, 승인된 리뷰어의 첫 `task` 항목에만 붙는다(`own.reviewTask.handed`. 묶음의 `answerHandout`과 같은 식이다). 붙인 호출이 실패하면(스폰 거절, 도구 오류) `handed`를 되돌려 같은 라운드의 다음 리뷰어 `task`에 다시 붙는다. 실패는 확장이 `tool_execution_end`의 오류에서 호출 id로 알린다(`reviewAttachmentFailed(callId)`).
  - 이어서 아직 전달하지 않은 다음 묶음을 붙인다(지금 동작).
  - 감독이 과제를 옮겨 적지 않아도 리뷰어는 무엇을 검증할지 받는다. 감독이 과제를 줄이거나 바꿔 쓸 수 없다.
- **묶음이 여럿이면.** 라운드 메시지는 지금의 묶음 지시(`answerBatchInstruction`, `rounds.ts:934-943`: 묶음마다 `task` 하나, 동시 실행은 리뷰어 자리 수까지)를 쓰고, 트리 리뷰 과제는 그 첫 `task`에 함께 붙는다. 범위 지정 제출만 남았으면 트리 리뷰 과제는 없다(트리 판정은 범위 지정 제출을 정하지 못한다).
- **`own.reviewTask`의 수명.** `#sendRound`가 리뷰 라운드를 보낼 때 그 순간의 사실로 만든다. 다음 판정에서 지우고, 여전히 리뷰만 남았으면 다음 리뷰 라운드가 새로 만든다. 감독이 첫 턴에 스스로 띄운 리뷰어에게는 붙지 않는다(라운드 전의 동작은 그대로다).

**(다) 상한.** `REVIEW_ASK_MAX = 2`.

- `own.reviewAsks`는 리뷰 판정 수가 늘지 않은 채 연달아 보낸 리뷰 라운드의 수다. 리뷰 라운드를 보낼 때 1 오르고, `gate.reviews`가 늘거나 `reviewDue`가 거짓이 된 판정에서 0이 된다.
- 진전 없는 턴 뒤의 재촉(4.1절 4-10)은 `own.reviewAsks < REVIEW_ASK_MAX`일 때만 간다. 워커가 고친 턴 뒤의 리뷰 라운드가 첫 번째이므로, 감독이 그 라운드를 흘려보내면 재촉은 한 번 더 가고 그다음은 대기다. 같은 트리에 리뷰 라운드는 두 번이다.
- 세는 기준은 트리 지문이 아니라 리뷰 판정 수다. 지문으로 세면 외부 프로세스가 파일을 건드릴 때마다 세기가 처음으로 돌아가 라운드가 끝없이 간다(4.2절).
- 상한을 쓰면 `stalled` 대기로 간다. 상태줄은 `지시 대기 · 리뷰 필요 N`이다(N은 리뷰를 기다리는 행의 수, 행이 없는 실행은 1).
- **상한에 닿은 대기에서는 사실 턴이 한 번 간다.** 감독은 리뷰 라운드를 두 번 받고도 리뷰어를 띄우지 않았고, 마지막 글이 "다 했다"일 수 있다. 리뷰 없이 끝난 실행에 1턴을 쓰기로 한 것(5.3절)과 같은 이유로, 지문에 `reviewCapped` 표지를 넣어 이 대기의 지문이 감독이 받은 것과 달라지게 한다(5.2절). 사실 턴은 "수용되지 않은 결과를 사용자에게 사실대로 말하라"고만 하고 리뷰를 다시 시키지 않는다. 이 경로는 감독이 리뷰 라운드를 두 번 흘려보냈을 때만 난다.
- 리뷰 라운드도 Storm이 보낸 라운드다. `record.turns`에 들고 `maxRounds`와 예산 판정(4.1절 4-3, 4-5)이 먼저다.
- **대기에서 돌아온 뒤에는 진전 없는 재촉을 하지 않는다**(4.1절 4-10의 `since.from !== "wait"`). 대기에서 돌아온 사용자 턴이 실행을 건드렸으면 진전이라 라운드가 가고, 리뷰만 남았으면 그 라운드가 리뷰 라운드가 된다. 건드리지 않았으면 Storm이 미뤄 둔 일을 다시 시작하지 않는다(4.11절). `from`의 쓰임은 이것과 4.11절의 미뤄 두기 둘뿐이다.

**(라) "진전 없는 재촉 0회"의 예외인 이유.** 근거 3의 고리는 사용자만 풀 수 있는 막힘을 감독에게 되물어 같은 보고를 세 번 받는 것이었다. 리뷰 라운드는 다르다.

- 다음 행동이 감독의 손에 있다. 승인된 리뷰어에게 `task` 하나를 보내는 것이고 사용자에게서 받을 것이 없다.
- 감독이 막힌 것이 아니라 빼먹은 것이다. 리뷰어를 쓸 수 없으면 (가)가 거짓이라 라운드가 가지 않는다.
- 라운드는 보고를 묻지 않는다. 문구가 "사용자에게 먼저 보고하지 말고 리뷰어를 보내라"고 한다.
- 상한이 있다. 리뷰어 스폰이 거절되는 경우에도 두 번에서 멈추고 대기로 간다.

**(마) 보장.** 8절 대조표에 적는다. 리뷰어는 감독의 `task`로 뜨고 `before_subagent_spawn`의 `decideSpawn`과 요청마다의 모델 확인을 그대로 지난다(G2). 리뷰 라운드는 라운드 한도에 들고, 리뷰어와 감독의 지출은 실행 예산에 든다(G3).

### 4.4 라운드 수와 한도

- **라운드 수.** `record.turns`는 Storm이 보낸 라운드(첫 인계, 리뷰 라운드 포함)가 끝날 때만 오른다(`roundInFlight`, `:5536-5544`). 사용자가 연 턴, 워커 결과가 깨운 턴, 사실 턴, 조정 알림 턴은 라운드가 아니다. 지금과 같다.
- **`maxRounds`(사용자 결정).** 실행 전체에서 Storm이 보낸 라운드의 합계다. 대기를 거쳐도 누적되고 사용자 말마다 다시 세지 않는다. 표시(`round="N/M"`, `rounds.ts:997`)와 "This is the last round"(`:1010`)도 그대로다.
- **마지막 라운드.** `turns >= maxRounds`인 턴 끝은 진전 판정보다 먼저 `round-limit`으로 끝난다(4.1절 4-5). 마지막 라운드가 조용했어도 대기가 아니라 사용자가 정한 한도로 끝난다.
- **Esc로 끊긴 라운드도 센다.** 보낸 라운드이기 때문이다(`:5539-5541`). 마지막 라운드를 Esc로 끊으면 실행은 대기로 가고, 다음 사용자 턴이 검증까지 가지 못하면 그 턴 끝에서 `round-limit`으로 끝난다. 의도한 동작이다. 한도를 다 쓴 실행에서 Storm은 라운드를 더 보낼 수 없고, 사용자 턴이 스스로 끝낼 기회는 한 번 있다.
- **대기 중 사용자 턴.** 라운드를 쓰지 않는다. 그 턴이 진전을 만들면 `turns + 1` 라운드가 간다. 무관한 일의 후속 라운드도 한도에 든다(4.11절).

### 4.5 대기: 들어가는 때, 풀리는 때

```ts
export type WaitCause = "stalled" | "blocked" | "interrupt" | "send-failed" | "job-fence" | "lease" | "config";
```

| 원인 | 들어가는 때 | 턴을 여는 사실 전송(5.3절) | 원인이 풀리는 사건 → 처리 |
|---|---|---|---|
| `stalled` | 미검증인 채 진전 없는 턴 끝, 리뷰 재촉 상한 도달, 열린 행이 미뤄 둔 것뿐 | 지문이 달라졌으면 | 사용자의 다음 말(턴 시작). 대기 중 워커가 끝나면 재판정 |
| `blocked` | 결과가 팀 설정·인증으로 막힘(`#syncConfigRefusals`, `:5786`) | 지문이 달라졌으면 | 사용자가 막힘을 풀고 말함. 막힘 표지는 다음 스폰이 승인될 때 지워지므로 턴이 있어야 풀린다 |
| `interrupt` | Esc로 턴이 끊김, 비동기 대기 중 Esc, 보이는 경로의 라운드 프롬프트 준비 중 Esc(`promptDropped`) | 열지 않음 | 사용자의 다음 말. 그 턴의 요청에 사실을 붙인다 |
| `send-failed` | `sendUserMessage`가 거절됨. 숨긴 전송 뒤 턴이 열리지 않음(6.5절의 감시 타이머) | 열지 않음 | 사용자의 다음 말. 대기 중 워커가 끝나면 재판정(라운드를 다시 보낸다) |
| `job-fence` | 정형 작업의 종료를 증명하지 못함(`own.jobFence`, `:4918`). 펜스 때문에 거절된 잠금 상승(`#upgradeLease`, `:7069`)도 여기에 든다 | 지문이 달라졌으면 | **펜스 해제**(`:4924-4930`, 턴 없이 일어난다) → 재판정. 확인할 수 없는 펜스는 `/storm stop` |
| `lease` | 필수 검사 직전 쓰기 잠금 상승 실패(`:5995-5998`) 가운데 다른 세션의 실행 때문인 것 | 지문이 달라졌으면 | 다른 세션의 실행이 끝난 뒤 사용자의 다음 말. Storm이 받는 사건이 없다. 다음 판정이 검사를 다시 시도한다 |
| `config` | 팀 설정이 다시 승인됐는데 진행 중인 계획이 새 설정에서 성립하지 않음(4.9절) | 지문이 달라졌으면 | 사용자가 팀을 다시 고쳐 승인하고 말하거나, 감독이 계획을 새 설정에 맞게 다시 등록한다. 둘 다 재결속을 다시 시도한다. 그래도 안 되면 `/storm stop` 뒤 이어 가기 |

- **`#enterWaiting(own, cause, ctx)`.** `own.waiting`과 `record.waiting`을 적고 기록을 쓴다. 기준선을 확정하고 조정 표지를 지운다(`own.progress = { ...own.lastSeen, from: "wait" }`, `own.adjusted = false`). 활성 시간 멈춤을 맞춘다(4.7절). 상태줄을 갱신한다. 턴을 여는 사실 전송이 필요한지 정한다(5.3절). **알림은 띄우지 않는다.**
- **`#exitWaiting(own)`.** `onAgentStart`가 부른다. 어떤 턴이든 같다(사용자 말, 워커 결과가 깨운 턴, 사실 턴, 조정 알림). `waiting`을 지우고 멈춤을 닫고, 그 턴의 요청에서 사실을 붙일지 보게 한다(`own.attachCheck = true`, 5.3절). 턴을 식별하지 않는다.
- **`#recheckWaiting(own, ctx)`: 대기 중 재판정.** 턴 없이 일어난 사건 뒤에 부른다. `#arm(roundDelayMs)` → `#look` → `#roundDecision`으로 평소와 같이 판정한다.
  - **부르는 사건은 이름이 있는 다섯이다.** `touchRun`에 걸지 않는다. `touchRun`은 실시간 기록을 다시 쓰라는 통지이고 워커의 도구 호출마다, 그리고 배정이 정산 대기열에 **들어갈 때** 온다(`controller.ts:336-339`, `extension.ts:5877`). 거기에 걸면 워커가 도는 동안 0.8초마다 게이트와 git을 다시 읽고, 정산이 끝나기 전의 원장으로 판정한다.
    1. 배정의 정산이 끝남: `own.settling.delete(lane)`(`:2828`) 뒤.
    2. 워커의 턴이 끝남: 확장이 자식 `agent_end`에서 **모듈 함수** `noteWorkerEnd(runId)`를 부른다(계획에 묶이지 않은 워커는 정산이 없어 1번에 걸리지 않는다). 아래 "워커 종료 통지의 배선".
    3. 정형 작업이 끝남: `delete own.jobBatch`(`:4977`) 뒤.
    4. 펜스 해제(`:4924-4930`).
    5. 밀린 조정(아래).
  - **워커 종료 통지의 배선.** 자식 `agent_end`는 자식 세션의 확장 인스턴스에서 돈다. `runs`는 확장 인스턴스마다 하나이고(`extension.ts:1775`) 자식 인스턴스의 `runs`는 실행을 갖지 않은 다른 컨트롤러다(`:5890-5893`의 주석: "A child session has no RunController of its own"). `RunController`의 메서드로 두면 호출이 컴파일되고 아무 일도 하지 않는다. 그래서 `touchRun`과 같은 꼴로 한다.
    - `controller.ts`에 `sharedMap` 등록 `workerEndWatchers`를 둔다(`liveWriters`·`phaseWatchers`와 같은 꼴, `controller.ts:276-281`). 열쇠는 실행 id다.
    - 실행을 가진 컨트롤러가 `#begin`에서 건다(`phaseWatchers.set`을 거는 자리 `:1984` 옆). 건 함수는 `#recheckWaiting(own, own.ctx)`다. `#finalize`에서 푼다(`phaseWatchers`를 푸는 자리 옆).
    - `noteWorkerEnd(runId)`는 `workerEndWatchers.get(runId)?.()`를 부르는 모듈 함수다. 확장은 자식 `agent_end`의 `touchRun(ledger.runId)`(`extension.ts:5877`) 옆에서 부른다.
  - 부르지 않는 때: 원인이 `interrupt`일 때(4.6절. Esc 뒤에는 Storm이 턴을 열지 않는다), 턴 중일 때.
  - **살아 있는 작업이 있으면 보내지 않고, 끝날 때까지 값싸게 다시 본다.** `#look`은 대기 중 재판정에서 먼저 `#hasLiveWork(own)`(`:6441-6453`)을 본다. 참이면 판정하지 않고 `#arm(own, ctx, drainPollMs)`로 다시 건다(정산 대기 3.4절 1번과 같은 꼴이고, 드레인이 이미 1초마다 같은 확인을 한다, `:6327-6334`). 워커 둘 가운데 하나만 끝났을 때 감독이 깨어나 다른 워커의 일을 다시 맡기는 것을 막는다.
    - **사건만 기다리지 않는 이유.** 살아 있는 작업의 근원 둘은 다섯 사건 어느 것도 내지 않는다. 다른 스레드에 놓인 자식은 모듈 상태가 따로라 그 `agent_end`가 이 스레드의 등록에 닿지 않고, 감독 쪽은 에이전트 목록(호스트 레지스트리의 미러)으로만 안다(`src/runtime/agents.ts:3-5`). 호스트 비동기 잡 스냅샷(`#boundAsyncRunning`, `:6399-6410`)은 잡이 목록에서 빠지는 때의 사건이 없다. 사건이 잡보다 먼저 오면 그 재판정은 "아직 살아 있음"으로 돌아가고 다시 불리지 않는다.
    - **비용.** 다시 보는 것은 `#hasLiveWork`뿐이다. 게이트와 git은 살아 있는 작업이 없어진 뒤 한 번만 읽는다. 사건은 이 확인을 시작시키는 계기다.
    - **사건 없이도 시작한다.** 대기에 들어갈 때 살아 있는 작업이 있으면(원인이 `interrupt`가 아닐 때) `#enterWaiting`이 같은 확인을 건다. 다른 스레드의 자식만 도는 대기도 그 자식이 끝나면 재판정된다. 이때 사실 전송은 그 재판정이 `wait`로 끝난 뒤에 정한다.
    - **멈추는 때.** 턴이 시작하면(`onAgentStart`가 `own.hold`를 푼다), 실행이 끝나면, 원인이 `interrupt`가 되면 멈춘다.
  - 결과: 종료면 3.4절. `continue`면 보류 문을 지나 라운드를 보낸다(대기가 풀린다). `wait`면 원인을 그 판정의 것으로 바꾸고(펜스가 풀린 `job-fence`는 `stalled`나 `blocked`가 된다) 상태줄을 갱신한다.
  - **사실 전송은 재판정 뒤에 정한다.** 재판정과 사실 턴은 같은 타이머(`own.hold`, `:6106`)를 쓴다. 사건이 오면 걸려 있던 사실 턴 타이머를 풀고 재판정을 먼저 한다. 결과가 `wait`일 때만 그 자리에서 사실 전송을 다시 정한다(5.3절). 사실 턴이 먼저 나가 뒤따르는 라운드와 겹치지 않는다.
  - TUI에서는 호스트가 워커 결과로 감독을 깨우므로 보통 그 턴이 먼저 시작해 타이머를 푼다. 에이전트가 연 턴을 미루는 호스트(ACP)에서는 이 재판정이 유일한 길이다.
- **대기 중 조정(`/storm adjust`, 입력창의 조정 문장).**
  - 조정은 `own.adjusted = true`를 세운다(4.2절 0번).
  - 알림을 바로 보낼 수 있으면 지금처럼 `<storm-adjust>`를 보낸다(턴이 열린다).
  - 타이머나 세션 보류 때문에 밀리면(`#sendAdjustNudge`의 `deferred`, `:5444-5462`) 메모를 `adjustNotes`가 아니라 감독 알림 큐(`own.notices`)에 넣고 `#recheckWaiting`을 건다. 메모는 다음에 가는 감독의 요청(라운드·사실 턴·사용자 턴 어느 것이든)에 `context` 훅이 싣는다. 지금은 밀린 메모가 `#sendRound`에서만 나가는데(`:6162-6163`) 대기에는 라운드가 없어 나가지 못한다.
- **끝나는 길.** `/storm stop`, `/storm` 메뉴의 "지금 실행 끝내기", 세션 종료·전환(`conversationChanged`·`session_shutdown`이 `finish("shutdown")`, `extension.ts:5998`, `:6048`), 대기 중 예산 도달 가운데 `onExceed: "stop"`인 것(4.7절).
- **끝날 때 대기를 닫는다.** `finish()`는 드레인에 들어가기 전에 `#syncPause(own)`으로 열린 멈춤을 닫고(`pausedMs`에 더한다) `record.waiting`을 지운다. 닫힌 기록에 `waiting`이 남지 않고 드레인 구간이 멈춘 시간으로 세어지지 않는다.
- **잠금 실패를 대기로 바꾸는 근거.** 지금 주석은 "읽기 잠금으로 쓰기 효과를 내면 안 되므로 호출자가 실행을 멈춰야 한다"고 한다. 지켜야 하는 것은 효과가 나가지 않는 것이다. 검사를 돌리지 않고 대기하면 그 조건을 지킨다. 그 트리 지문에 `skipped`를 적지 않아 다음 판정에서 다시 시도한다.

### 4.6 Esc (사용자 결정)

- **뜻.** Esc는 감독의 턴 하나를 끊는다. 실행은 `interrupt` 대기로 가고 다음 사용자 말이 같은 실행을 잇는다.
- **Storm이 여는 턴은 없다.** Esc 뒤에는 라운드도 사실 턴도 보내지 않고 대기 중 재판정도 하지 않는다. 호스트는 Esc 뒤 백그라운드 결과를 턴 없이 문맥에 접어 넣지만(`host:session/agent-session.ts:2696-2703`), 유휴 상태의 `nextTurn + triggerTurn`은 그 억제를 보지 않는다(`:11555-11565`). 그래서 Storm이 스스로 보내지 않는다.
- **끊긴 턴이 배치만 해 둔 일은 회수한다 (G4).** 지금은 Esc가 실행을 닫아, 끊긴 턴이 배치만 해 둔 `task` 항목의 훅이 늦게 와도 갈 실행이 없다. 실행이 열려 있으면 그 훅이 자기 배치를 찾아 승인될 수 있다(턴이 끝나며 `auto.request`가 바뀌므로 그 뒤에 시작한 훅은 `turnLost()`에 걸리지 않는다, `extension.ts:1208-1212`, `:4295-4298`). 사용자가 끊은 일이 Esc 뒤에 시작된다.
  - `interrupt` 대기에 들어갈 때 `own.lanes.revokePending(running)`을 부른다(`src/runtime/lanes.ts`, 신설). 아직 워커가 시작하지 않은 배치와 시작하지 않은 후속 지시 승인을 호출 id와 무관하게 전부 푼다. 실패한 호출 하나를 푸는 `releaseCall`(`lanes.ts:2242`)과 같은 일을 실행 전체에 한다.
  - **워커 자리도 푼다.** `revokePending`은 푼 호출 id와 배정 핸들을 돌려준다. 컨트롤러는 그것을 `deps.onRevoked(runId, revoked)`로 넘기고, 확장이 호출 id마다 지금의 `releaseFailedCall`(`extension.ts:3517`)을 부른다. 후속 지시가 잡은 자리(`followCapacityCalls`, `extension.ts:383`, 푸는 곳 `:3521-3524`)는 확장만 알기 때문이다. 이 배선 한 줄은 회수를 넣는 묶음(`WP7`)이 한다.
  - **그 뒤에 온 훅은 "사용자가 끊었다"는 거절을 받는다.** `RunLanes`가 회수한 키를 실행이 끝날 때까지 기억한다(`revokedKeys`). 스폰 훅이 자기 키가 거기 있으면 `CALL_INTERRUPTED`로 막는다: "The user interrupted this turn before the item started. Do not resend it unless the user asks again." 기억이 없으면 훅은 내부 상관 거절(`spawnKeyMismatchReason`, `lanes.ts:1393-1395`)을 받고 감독이 "omp 통합 오류"로 읽는다. 지키는 보장은 G4이고, 거절의 조건은 지금과 같다(배치가 없는 훅은 지금도 막힌다). 문구만 원인에 맞춘다.
  - 이미 시작한 워커는 회수하지 않는다(아래).
- **이미 도는 워커는 그대로 둔다.** Esc 때 Storm은 워커를 멈추지 않는다(지금도 드레인이 워커가 끝나기를 기다릴 뿐 멈추지 않는다). 실행이 열려 있으므로 워커는 같은 실행 아래에서 돈다.
  - G1: 쓰기 자리 예약과 실행 잠금이 유지된다.
  - G2: 워커의 요청마다 모델 확인이 그대로 돈다.
  - G3: 워커의 지출은 이 실행의 누계에 더해진다. 한도에 닿으면 `#threshold`가 사용량 마감을 디스크에 쓰고, `onExceed: "stop"`이면 대기 중에도 `budget`으로 실행을 끝낸다. Esc가 예산을 넓히지 않는다.
  - 결과: 워커가 끝나면 평소처럼 정산돼 행이 바뀐다. 감독은 다음 사용자 턴의 요청에서 그 사실을 받는다(5.3절).
- **워커까지 멈추려면** 허브에서 워커를 멈추거나 `/storm stop`을 쓴다. `/storm stop`은 `conversationChanged`와 같은 순서로 `revokeWorkerAdmissionsFor({ runId })` 뒤 `runs.stopByUser(ctx)`를 부른다(`extension.ts:5996-5998`의 순서). 워커는 다음 요청에서 멈추고 실행은 드레인 뒤 `interrupted`로 닫힌다.
- **`stopByUser(ctx)`.** 무엇을 했는지 돌려준다(문구는 9.1절).
  - 턴 중: `own.ending ??= "interrupted"` 뒤 `ctx.abort()`. 중단된 턴의 끝이 실행을 끝낸다(예산 `stop`과 같은 꼴, `:7343-7355`).
  - 턴이 아님: `#stop(own, "interrupted", ctx)`. 살아 있는 작업이 있으면 드레인이고 `{ kind: "draining", workers }`를 돌려준다.
  - 예약된 실행(`#pending`, `:1409`): 예약을 지우고 `{ kind: "cancelled-pending" }`.
  - 시작 중(`#starting`, `:1410`): `#generation`을 올린다. 시작 경로가 스스로 물러난다(`finish()`가 쓰는 것과 같은 표지, `:6269`). `{ kind: "cancelled-start" }`.
  - 아무것도 없음: `{ kind: "none" }`.

### 4.7 시간 한도와 예산

- **예산.** 관측된 지출의 누계로만 정한다. **실행이 열려 있는 동안의 지출을 모두 센다(사용자 결정).** 대기 중 사용자 턴에서 감독이 쓴 것, 무관한 요청에 쓴 것, Esc 뒤에 워커가 쓴 것이 다 든다(`settleDirectorSpend`는 실행이 열려 있으면 감독의 지출을 실행 장부에 넣는다, `extension.ts:5541-5544`). 한도를 넓게 지키는 쪽이다.
  - 한도에 닿으면 지금 규칙 그대로다. 새 스폰이 거절되고, `onExceed: "stop"`이면 도는 턴이 중단된다(`:7343-7355`). 그 턴이 무관한 질문에 답하던 중이어도 끊긴다.
  - **대기 중에 닿으면.** `onExceed: "stop"`이면 `#threshold`가 그 자리에서 `budget`으로 끝낸다(`:7342`의 조건 그대로). `block-spawns`(기본값)이면 실행은 열려 있고 새 스폰만 거절된다. 다음 판정(다음 턴 끝이나 재판정)이 4.1절 4-3으로 `budget`을 낸다.
  - 사용자가 보는 것: 기존 예산 알림(경고), 상태줄 `직전 실행 ⚠ 예산 초과`. 사실 턴은 없다(5.3절).
  - 실행 한도 밖에서 다른 일을 하려면 먼저 `/storm stop`으로 실행을 끝낸다. `docs/usage.md`에 적는다.
- **시간 한도는 일한 시간만 센다(사용자 결정).** `minutes`는 활성 시간에 건다. 활성 시간은 `(끝 또는 지금) − 시작 − pausedMs − (열린 멈춤)`이다.
  - 멈춤은 **대기 중이고 살아 있는 작업이 없는 구간**이다. `#syncPause(own)`이 대기 진입, `touchRun` 통지, 턴 시작, `finish()`에서 맞춘다(값싼 확인이라 `touchRun`에 걸어도 된다). 열면 `record.waiting.idleSince`를 적고, 닫으면 `record.pausedMs`에 더한다.
  - 워커가 도는 대기 구간은 일한 시간이다.
  - `time-limit`은 지금처럼 판정 때만 확인한다(턴 끝). 대기 중에 저절로 끝나지 않는다.
- **이 결정은 `minutes`의 뜻을 바꾼다.** 지금은 시작부터의 벽시계 시간이다(`controller.ts:5657`). 사용자가 답을 쓰는 시간이 한도를 쓰지 않는다. G3 대조표(8절)와 `docs/usage.md:209`에 사용자 결정으로 적는다.

### 4.8 대기 중 백그라운드 워커

- 호스트의 `awaitingAsyncWork` 구간은 지금처럼 턴 끝이 아니다. 대기로 가지 않는다(`:5503-5509`).
- 대기 중 워커가 끝나면 `#recheckWaiting`이 돈다(4.5절). 다른 워커가 아직 돌면 기다린다. TUI에서는 호스트가 그 결과로 감독을 깨워 턴이 먼저 시작하는 것이 보통이고, 그 턴 끝에서 판정한다. 호스트가 깨우지 않는 경우(ACP는 백그라운드 결과를 항상 턴 없이 접는다, `host:session/agent-session.ts:2687-2690`)에는 재판정이 라운드를 보내거나 사실을 넘긴다.
- Esc 뒤에는 호스트도 Storm도 턴을 열지 않는다(4.6절). 행은 바뀌고 실행은 대기에 남는다.

### 4.9 대기 중 팀 설정 변경

실행은 시작 때의 설정에 묶여 있다. 필수 검사는 `currentGate.hash !== own.record.configHash`면 건너뛰고(`:5990`), 잡도 같은 해시를 요구하고(`:4828-4832`), 게이트는 `own.config`로 계산한다(리뷰어를 `own.config`의 에이전트 이름으로 고른다, `rounds.ts:569`). 스폰만 현재 승인된 설정으로 판정한다(`extension.ts`의 `decideSpawn`, `:2669-2671`). 대기가 길어지면 사용자가 그 사이에 팀을 고칠 수 있다. 그대로 두면 필수 검사가 돌지 않거나 새 리뷰어의 판정을 게이트가 세지 않아 실행이 끝나지 못한다.

닫힌 실행을 이어 갈 때는 새 실행이 새 설정으로 모든 것을 새로 만든다(계획을 새 설정에서 다시 검증하고 `#restoreCheckpoint`가 행을 현재 근거로 다시 확인한다, `controller.ts:1742`, `:3136`). **사용자는 대기 중 다시 승인한 팀을 같은 실행에 적용하기로 정했다.** 그러려면 설정에서 나온 실행 상태를 하나씩 정해야 한다. 이 절은 필수다(`WP11`).

**다시 묶는 조건.** `runs.onUserPrompt(ctx)`(턴의 첫 일반 프롬프트)와 `setPlan`이 성공한 직후에 본다. 아래가 모두 참일 때만 묶는다.

1. 현재 상태가 같은 세션·대상이다(`state.sessionDir`·`state.repo`가 실행의 것과 같다).
2. 설정이 유효하고 **지금 승인돼 있다**(`teamGate(state).ok && isApproved(state)`).
3. 해시가 `own.record.configHash`와 다르다.
4. 살아 있는 작업이 없다(`!#hasLiveWork(own)`). 있으면 이번에는 넘기고 다음 사용자 프롬프트에서 다시 본다.
5. 지금 계획이 새 설정에서 성립한다(`normalizeCheckpointPlan(newConfig, own.record.plan)`이 값을 낸다. 이어 가기가 쓰는 검증이다).

**설정에서 나온 실행 상태와 처리.**

| 상태 | 다시 묶을 때 | 이어 가기(새 실행)와 견주어 |
|---|---|---|
| `own.config`, `record.configHash` | 새 값으로 바꾼다 | 같다 |
| 해시 이력 | 이전 해시와 그때까지의 시각을 `record.configHistory`에 더한다(7.1절). 스폰 기록(`SpawnRecord.ts`)과 판정의 시각으로 어느 설정에서 나왔는지 가린다 | 이어 가기는 실행마다 해시가 하나다 |
| 필수 검사 보고(`own.checks`, `own.checkEvidence`) | 버린다. 새 설정의 검사가 현재 트리에서 다시 돈다 | 같다(새 실행은 보고가 없다) |
| 리뷰 판정 | **통과 판정은 다시 받는다.** `own.reviewFloor = now`를 두고, 그 시각 이전의 `correct` 판정은 현재 증명으로 세지 않는다(게이트에 넘기는 판정을 컨트롤러가 거른다). 옛 설정의 리뷰어가 낸 통과에 새 해시의 `verified`가 기대지 않는다. **열린 P0 지적과 `incorrect` 판정은 거르지 않는다.** 새 리뷰가 닫을 때까지 게이트에 남는다(`p0Remains`, `rounds.ts:640`). 설정을 바꿨다고 열린 지적이 사라지지 않는다 | 통과는 같다(새 실행에는 이전 실행의 판정이 없다). 열린 지적은 제자리 쪽이 더 엄격하다 |
| 리뷰로 수용된 행(`origin: "review"`) | `reviewable`로 내린다. 제출은 두고 판정만 다시 받는다 | 같다(이어 가기는 리뷰 수용 행을 현재 트리에서 다시 판정받게 한다) |
| 잡 영수증(`passed`) | 새 설정에 같은 이름의 잡이 있고 정의 다이제스트(`jobSha256`)가 같을 때만 레인을 끝난 것으로 친다. 아니면 그 레인은 다시 열린다 | 같다(이어 가기의 조건이다, `controller.ts:984`, `:3243`) |
| 그 밖의 수용된 행 | 현재 근거로 다시 확인한다(`#revokeUnlocatedAccepted` 전체). 근거가 그대로면 유지한다 | 같다 |
| 계획 | 5번의 정규화 결과를 `setPlan`과 같은 경로로 적용한다. `RunLanes`가 새 계획을 듣는다 | 같다 |
| 레인의 쓰기 정책 | 다시 만들 것이 없다. 정책은 지금도 현재 상태의 설정으로 계산한다(`policiesForPlan`, `extension.ts:1830-1833`). 4번 때문에 걸려 있는 예약도 없다 | 같다 |
| 실행 기준선(`runBaseline`, `tree`, `base`) | 유지한다. 설정에서 나온 것이 아니다 | 이어 가기는 새 기준선을 쓴다. 제자리 쪽이 더 넓은 변경을 리뷰받게 한다 |
| 한도(`maxRounds`, `minutes`, 예산) | 유지한다. 시작 때 값이다(12절 3번) | **다르다.** 이어 가기는 새 한도를 받는다. 제자리 쪽이 좁다 |
| 리뷰 재촉 수(`reviewAsks`), 미뤄 둔 행 | `reviewAsks`는 0으로. 미뤄 둔 행은 그대로 | — |

묶은 뒤 감독 알림 한 줄을 넣는다(9.2절). 리뷰 판정을 다시 받아야 하므로 다음 판정에서 리뷰만 남으면 리뷰 라운드가 간다(4.3절).

- **G2 근거.** 해시 결속은 승인된 정의의 명령과 팀만 돌게 하려는 것이다. 다시 묶는 것은 지금 승인된 설정으로만, 같은 세션·대상에서, 도는 작업이 없을 때만 한다. 실행 단위의 `verified`에는 다시 묶은 뒤의 리뷰 판정과 새 설정의 필수 검사가 필요하다. 옛 설정에서 나온 것 가운데 남는 것은 근거가 설정과 무관한 행(바이트로 다시 확인되는 것, 정의가 같은 잡)뿐이다.
- **5번이 거짓이면(`config` 대기).** 1–4가 참인데 5번만 거짓이면 묶지 않고 `own.rebindFailed`를 세운다. `#roundDecision`이 그 표지를 보고 `continue`·`wait`를 `wait config`로 바꾼다(4.1절 5번). 표지는 재결속이 성공하거나 해시가 다시 같아지면 지운다.
  - 이 대기는 "말하면 이어진다"가 조건부인 유일한 대기다. 라운드는 가지 않지만 사용자 턴은 열린다. 사실이 감독에게 "지금 계획이 새 팀 설정에서 성립하지 않는다"고 알리고(5.4절), 감독은 사용자의 말에 따라 계획을 새 설정에 맞게 다시 등록할 수 있다. `setPlan`이 성공하면 재결속을 다시 시도한다.
  - 사용자가 팀 설정을 다시 고쳐 승인해도 다음 프롬프트에서 다시 시도한다.
  - 재계획이 기존 레인과 충돌해(`replanConflict`) 맞출 수 없으면 `/storm stop` 뒤 이어 가기가 남는다. 상태줄과 `/storm status`가 그 길을 적는다(6.1절, 9.1절).
- **승인이 안 된 변경.** 묶지 않는다(조건 2). 스폰이 현재 상태로 거절되고 행이 `blocked`가 되어 `blocked` 대기가 된다. 사용자가 `/storm`에서 승인한 뒤 말하면 위 규칙으로 묶인다.
- **살아 있는 작업이 있는 동안(조건 4).** 묶지 않고 표지도 세우지 않는다. 옛 설정으로 뜬 워커가 끝난 뒤의 첫 사용자 프롬프트에서 묶는다. 그 사이의 필수 검사는 지금처럼 해시가 달라 건너뛴다.

### 4.10 대기와 작업 트리 잠금

쓰기 잠금은 배타적이다(`src/runtime/lease.ts:8-12`). 실행은 읽기 잠금으로 시작해 첫 쓰기 전에 쓰기로 올리고(`controller.ts:1681-1688`, `#upgradeLease`), 끝날 때까지 쥔다. 대기는 잠금을 쥔 채 남으므로 같은 작업 트리의 다른 세션은 그동안 Storm 실행을 열지 못한다(읽기만 쥔 대기는 다른 읽기 실행과 공존하고 쓰기 실행만 막는다). 이전에는 길어야 세 라운드 뒤에 풀렸다.

- **대기 중 잠금을 낮추지 않는다.** 쓰기에서 읽기로 내리는 전이는 지금 없다. 새로 넣으면 다른 세션이 대기 중인 실행의 미검증 변경 위에 쓰게 되고, 돌아올 때 재상승이 실패하는 경우가 생긴다. G1의 구현을 건드리는 변경이라 이 재설계에 넣지 않는다.
- **다른 세션이 보는 것.** 지금 거절(`lease.ts:669`, `:674`: "다른 Storm 실행(…)이 … 쓰고 있습니다. 그 실행이 끝난 뒤 다시 시작하세요.")에 한 문장을 더한다: "그 세션의 실행이 지시를 기다리는 중일 수 있습니다. 그 세션에서 말을 이어 끝내거나 `/storm stop`으로 끝내세요." 기존 거절이고 지키는 보장은 G1·G4다.
- **푸는 길.** 소유 세션의 `/storm stop`, 그 세션의 종료, 실행의 정상 종료. 소유 프로세스가 죽으면 지금처럼 잠금 기록의 생사 확인으로 회수된다.

### 4.11 사용자의 다음 말과 실행

1. **대기 중 일반 입력은 같은 실행의 턴이다.** `runs.runId() !== undefined`이므로 `before_agent_start`는 `auto.task`를 새로 잡지 않는다(`extension.ts:3571-3580`). 감독은 그 턴에서 `task`, `storm plan`, `write agent://<id>`, 경로 편집, `storm integrate`, `ask`를 새 실행 없이 쓴다.
2. **요청은 턴의 첫 일반 프롬프트에서 한 번 센다.** `before_agent_start`는 한 턴에 여러 번 온다(조종 입력, 도구 고리의 알림, `:3568-3570` 주석). `auto.request`는 모든 `task` 호출의 `turnLost()`가 읽으므로(`:4295-4298`, `:4323`) 턴 중간에 올리면 도는 호출이 "요청이 끝났다"로 거절된다.
   - **턴의 첫 일반 프롬프트**에서 하는 일은 셋으로 나뉜다. 첫 프롬프트인지는 표지 하나로 가린다(`auto.turnOpen`. 첫 프롬프트에서 세우고 턴이 끝날 때 `resetAutoRequest`와 함께 지운다).
     - **요청 갱신**(`auto.turnStartedAt`·`auto.request`·`decisions.nextRequest`): 실행이 열려 있고 **턴 밖에서 온** 프롬프트일 때만 한다. 메인 `agent_start`(`extension.ts:5825-5835`)에서 `auto.turnLive`를 세우고 턴이 끝날 때 지우며, 그 표지가 서 있는 동안 온 프롬프트는 요청을 올리지 않는다. Storm이 연 턴(숨긴 라운드·사실 턴은 `before_agent_start` 없이 열리고 보이는 라운드는 Storm 태그라 `turnOpen`을 세우지 않는다)에서 사용자의 조종 입력이 준비 단계를 타면(`host:session/agent-session.ts:9765-9794`) 그것이 "턴의 첫 일반 프롬프트"가 되는데, 그때 `auto.request`를 올리면 도는 `task` 호출이 거절된다.
     - **`runs.onUserPrompt(ctx)`**: 실행이 열려 있으면 턴의 첫 일반 프롬프트에서 부른다(턴 안에서 온 것도 포함). 사실 턴에 끼어든 사용자 말의 미뤄 두기가 여기에 기댄다.
     - **`runs.clearSettled(sessionId)`**: 실행이 있든 없든 턴의 첫 일반 프롬프트에서 부른다. 직전 실행 줄은 실행이 닫힌 뒤에 있으므로 "실행이 열려 있을 때만"에 묶으면 다음 사용자 프롬프트에서 내려가지 않는다(6.1절).
   - 지금은 실행이 열려 있을 때 `integrationCapable`인 호스트에서만, 그리고 일반 프롬프트마다 `auto.request`를 올린다(`:3577-3580`). 조건을 빼고 위 규칙으로 좁힌다.
   - 결정 질문("Ask once per request")은 요청마다 새로 센다. 앞 요청에서 물은 키를 뒤 요청에서 다시 물을 수 있다.
3. **자동 위임.** `startWithPlan`(`storm-tool.ts:687-689`)과 계획 없는 시작은 `runActive() === false`일 때만 새 실행을 연다. 대기 중에는 `storm plan`이 `setRunPlan`(`:705`)으로 가서 같은 실행의 계획을 고친다.
4. **전혀 다른 일을 시켰을 때: 같은 실행에서, 최근 요청 먼저(사용자 결정).**
   - 감독은 새 레인을 더하거나(`storm plan` 재계획은 기존 레인을 그대로 두고 더할 수 있다) 계획에 묶지 않은 `task`를 보조 활동으로 보내거나 직접 읽고 고친다. 이전 결과는 열린 채 남는다. 닫는 것은 사용자의 제외(`/storm adjust exclude <id>`나 입력창의 조정 문장)와 `/storm stop`뿐이다. **감독은 거절하지 않고 명령을 안내하지 않는다.** 재계획 거절(`replanConflict`, `src/runtime/lanes.ts:340`)은 기존 것이고 기존 레인의 정체를 바꾸려 할 때만 난다.
   - **그 턴 뒤의 라운드는 그 턴이 진전을 만들었을 때만 간다.** 대기에서 돌아오는 사용자 프롬프트에서 기준선을 그때의 수치로 맞추므로(4.2절 4번) 그 턴이 한 일만 센다. 잡담만 한 턴 뒤에는 라운드가 가지 않고 실행은 다시 대기한다. 리뷰 재촉도 가지 않는다(4.3절 (다)).
   - **미뤄 둔 행.** 대기에서 돌아오는 사용자 프롬프트 때(`onUserPrompt`에서 `own.progress.from === "wait"`일 때. 4.2절 4번과 같은 열쇠다) 열린 미제외 행 전부를 `own.setAside`에 넣는다. 메모리에만 둔다. 열쇠를 `own.waiting`에 두지 않는 것은 사실 턴이 먼저 열려 `waiting`이 지워진 뒤 사용자가 끼어드는 경우에도 같은 판단을 하려는 것이다.
     - 게이트는 미뤄 둔 행을 라운드의 대상으로 지목하지 않는다. `#coverageResults`가 그 행에 `setAside` 표지를 달고, `nextRemedy`가 `"set-aside"`를 내며, 지목 순서에서 맨 뒤다(`REMEDY_ORDER`에 `"set-aside": 6`). 다른 열린 행이 있으면 그 행이 지목된다.
     - **막힌 행은 가리지 않는다.** 미뤄 둔 행이라도 다음 행동이 `blocked`이면 `nextRemedy`가 `blocked`를 그대로 낸다. 판정은 `wait blocked`이고 상태줄에 `차단 N`이 남는다. 막힘은 사용자가 풀 일이라 "미뤄 둠" 뒤에 숨기지 않는다.
     - 열린 행이 미뤄 둔 것뿐이면 `decideTurn`이 라운드 없이 `wait stalled`를 낸다(4.1절 4-8). 그 턴이 다른 진전(README 직접 편집 등)을 만들었어도 그렇다. 4-8이 진전 판정(4-9)보다 앞이다. 미뤄 둔 행도 `verified`는 막는다(수용된 것이 아니다).
     - **감독이 미뤄 둔 행 하나라도 손대면 전부 풀린다.** 그 행의 레인에 시도가 승인됐거나, `storm execute`가 그 행의 잡을 돌렸거나, `storm integrate`가 그 행의 레인을 통합했거나, 트리 관측이 그 행을 바꿨거나, 리뷰 판정이 그 행을 바꿨거나, 사용자가 그 행의 재시도를 조정했을 때다. 사용자의 말이 실행의 옛 일에 관한 것이었다는 뜻이고, 그 뒤로는 평소의 라운드가 남은 행을 차례로 지목한다. 사용자가 제외한 행은 그 행만 빠진다.
     - **열린 행이 없는 실행에는 미뤄 둘 것이 없다.** 행이 전부 수용됐는데 필수 검사 실패나 리뷰 부족으로 대기 중인 실행에서 사용자가 "고쳐"라고 해 감독이 고치면, 그 편집이 진전이고 다음 라운드(리뷰만 남았으면 리뷰 라운드)가 간다. 선언 결과가 없는 실행도 같다.
     - 풀리지 않은 채 새 행만 끝나면 실행은 대기로 남고 상태줄이 `지시 대기 · 이행 a/n`을 보인다. `/storm status`의 대기 줄이 "미뤄 둔 결과 N건 · 다시 시키면 이어집니다"를 적는다(9.1절). 사용자가 옛 일을 다시 말하면 감독이 손대는 순간 풀린다.
     - 라운드 메시지는 미뤄 둔 행이 있으면 한 줄을 싣는다: `Set aside until the user asks: <id>, <id> (+N). Do not restart them.`
   - 라운드 사이에 끼어든 사용자 턴(기준선이 라운드에서 확정된 때)은 행을 미뤄 두지 않고 기준선도 옮기지 않는다(4.2절). 하던 일은 이어진다.
5. **`/storm <새 작업>`.** 실행이 열려 있으면 지금처럼 거절한다(`refusal()`, `controller.ts:1407-1412`, 한 세션 한 실행 — G4). 문구만 바꾼다(9.1절). 실행을 끝내는 동선을 둘로 고정했으므로 "끝내고 새로 시작" 확인 창은 두지 않는다.
6. **감독의 `storm run`.** 열린 실행에서는 감독용 문구를 따로 준다(9.2절). 사용자용 문구에는 `/storm stop` 안내가 있고, 감독이 그대로 옮기면 "명령을 안내하지 않는다"와 어긋난다.
7. **`/storm 이어가`.** 실행이 열려 있으면 `resumeFlow`(`src/flows.ts:1411`)가 오류 없이 "열려 있는 실행이 지시를 기다립니다. 대화창에 말하면 이어집니다."를 알린다. 메뉴의 이어 가기 행은 지금도 실행 중에는 나오지 않는다(`:1306-1313`).

---

## 5. 감독 브리핑 규약과 공식 사실 전달

### 5.1 원칙

1. **공식 결과는 Storm만 정한다.** 원장 행, 상태줄, `/storm status`의 값은 평가기에서만 나온다. 감독이 무엇을 말해도 바뀌지 않는다.
2. **Storm은 감독의 글을 읽지 않는다.** 추가 턴이 필요한지는 원장과 게이트의 상태로만 정한다.
3. **기준은 "감독의 요청에 지금의 공식 사실이 실렸는가"다.** 보냈다는 것은 근거가 아니다. `pi.sendMessage`는 `void`이고(`host:extensibility/extensions/types.ts:2231-2234`) 호스트는 디스패치 전에 메시지를 버리거나(사전 점검이 거짓이면 `agent.prompt` 전에 돌아간다, `host:session/agent-session.ts:11260`) 다음 프롬프트로 미룰 수 있다(`:11557-11560`, `:11531-11533`). 실린 것을 본 때만 전달로 친다.
4. **턴을 식별하지 않는다.** "다음 `agent_start`가 브리핑 턴"이라는 가정은 성립하지 않으므로 쓰지 않는다.
5. **지난 메시지를 고치지 않는다.** 감독이 답한 블록도, 아직 답하지 않은 블록도 그대로 둔다. 요청마다 과거 위치의 글이 바뀌면 그 뒤의 프롬프트 캐시가 무효가 되고, 턴의 첫 요청과 둘째 요청이 같은 자리에서 다른 글을 보게 된다. 낡은 블록은 요청 끝에 붙이는 글이 보완한다(5.3절 (2)).

### 5.2 공식 사실의 지문과 전달 래치

**지문 `factsDigest(run, extra)`** 은 아래를 순서를 고정해 해시한 값이다(`src/runtime/briefing.ts`, 순수 함수).

| 넣는 것 | 내용 |
|---|---|
| A. 판정을 거쳤거나 제출된 행 | 미제외 행 가운데 `state !== "pending"`인 것의 `id`, `state`, `finalized` 표지 |
| B. 사용자 제외 | 제외된 행의 `id` 집합 |
| C. Storm이 관측해 바뀌는 미검증 원인 | 감독이 자기 호출의 결과로 알 수 없는 것만: `coverage`와 그 증거(`failed`·`stale`·`mismatched`), `stale-review`(와 `by`), `unbound`, `no-proof`. **마지막 판정의 게이트**(`own.lastGate`)로 계산한다. 지문을 볼 때마다 트리를 다시 읽지 않는다 |
| D. Storm 쪽 대기 원인 | 대기 원인이 `lease`·`config`·`job-fence`일 때 그 이름 |
| E. 리뷰 재촉 상한 | 리뷰 라운드를 상한까지 보내고 대기에 들어갔으면 `reviewCapped`(4.3절 (다)). 리뷰 판정이 늘거나 리뷰만 남은 상태가 풀리면 빠진다 |

넣지 않는 것: 시도 없는 `pending` 행(계획을 세우거나 레인을 더하는 것만으로는 지문이 바뀌지 않는다), 감독의 호출이 만드는 원인(`results`·`lanes`·`no-review`·`incorrect`·`p0`. 넣으면 계획만 세운 첫 턴에서 지문이 달라진다), 막힘 사유와 해제 조건의 문장(감독은 거절된 호출의 사유나 원장 알림으로 그 문장을 이미 받는다), 주의 문장, 비용, 시각, 라운드 수, 트리 지문.

C는 결과 행이 없는 실행에도 뜻이 있다. 리뷰 뒤 외부 작성자가 트리를 움직여 판정이 낡은 것처럼, 진전 없이 원인만 바뀌는 경우를 전한다.

**래치 `own.briefed`** 는 감독의 요청에 마지막으로 실린 지문이다. 메모리에만 둔다.

| 사건 | `own.briefed` |
|---|---|
| 실행 시작 직후(이어받은 행 포함) | 지금 지문. 감독은 인계나 이어 가기 응답으로 그 상태를 안다 |
| `<storm-run>` 라운드 전송 | 보낼 때 지금 지문으로 맞추고 이전 값을 기억한다. **전송이 실패하면 이전 값으로 되돌린다.** 기준선(`own.progress`)과 조정 표지도 함께 되돌린다. 보이는 경로는 `#sendRound`의 `.catch`(`controller.ts:6198-6208`. 프롬프트 준비 중 Esc인 `promptDropped`도 같다), 숨긴 경로는 감시 타이머(6.5절)가 실패를 알린다. 라운드는 공식 집계 한 줄을 싣는다(5.5절) |
| `<storm-adjust>` 조정 알림 전송 | 라운드와 같다(보낼 때 맞추고 실패하면 되돌린다). 그 알림이 사용자의 제외·재시도가 바꾼 행을 말한다 |
| `context` 훅이 요청에서 이 실행의 **아직 답하지 않은** 사실 블록을 봄 | 블록의 지문이 지금 지문과 같으면 그 값. 다르면 같은 요청에 붙임이 가고(5.3절 (2)) 지금 지문 |
| `factsForDirector()`가 붙일 글을 처음 돌려줌 | 지금 지문 |

사실 블록은 보낸 때가 아니라 본 때 맞춘다. 보낸 블록 하나를 `own.factsOut = { seq, digest }`로 기억하고, 요청에서 보면 지운다.

**판정의 요지.** `factsDigest !== own.briefed`이면 넘길 것이 있다. 언제 어떻게 넘기는지는 5.3절이다. 이 규칙에서 다음이 따라 나온다.

- 사실 턴이 끝나고 다시 대기에 들어가면 지문이 같다. **다시 보내지 않는다.**
- 대기 중 사용자가 잡담을 N번 해도(도구 없는 턴, `AUTO_INSTRUCTION`이 일반 대화는 도구 없이 답하라고 한다, `extension.ts:529-535`) 지문이 같다. **보내는 것은 많아야 한 번이다.**
- 계획만 세우고 사용자에게 묻거나, 스폰이 거절돼 막힘을 말하고 멈춘 첫 턴은 지문이 시작 때와 같다. **0턴.** 근거 3의 반복이 없다.
- 워커가 고쳐 행이 `reviewable`이 된 턴은 진전이라 라운드가 가고 그 라운드가 공식 집계를 싣는다. 그 뒤로는 리뷰 라운드가 끌고 간다(4.3절). 감독이 리뷰어를 띄워 판정을 받으면 **0턴**이다.
- 사실 턴이 생기는 경우: Storm이 돌린 필수 검사가 실패한 뒤의 대기, `lease`·`config`·`job-fence` 대기, 리뷰 재촉 상한에 닿은 대기(E), 감독이 받지 못한 채 행이나 C의 원인이 바뀐 대기.
- 턴 없이 붙이는 경우: Esc 뒤 워커가 끝나 행이 바뀌었을 때, Esc로 끊긴 턴에서 행이 바뀌었을 때, 라운드 전송이 거절된 뒤, 보낸 사실 턴을 호스트가 버렸을 때.

**사실 턴이 다른 것에 주는 영향.**

- 라운드 수: 쓰지 않는다. Storm이 예약한 라운드가 아니라 `roundInFlight`가 없다.
- 기준선: 옮기지 않는다(4.2절). 감독이 지침을 어기고 도구를 써서 실행을 건드리면 보통 턴처럼 판정한다. 막을 수단이 없다.
- 활성 시간: 사실 턴은 활성 시간이다. 턴 시작이 멈춤을 닫고, 다시 대기에 들어가면 멈춤이 열린다.
- 비용: 대기 중 사실 턴은 실행이 열려 있으므로 실행의 지출이고 예산이 적용된다.

### 5.3 추가 턴 판정

**(1) 턴을 여는 전송.** 대기에 들어갈 때와 대기 중 재판정이 `wait`로 끝날 때(4.5절 `#recheckWaiting`) 정한다. 위에서부터 처음 맞는 줄을 쓴다.

| 순서 | 조건 | 처리 |
|---|---|---|
| 1 | 원인이 `interrupt` 또는 `send-failed` | 열지 않는다(4.6절. 전송이 막 실패한 세션에 다시 보내지 않는다) |
| 2 | 보낸 블록이 아직 요청에 실리지 않았다(`own.factsOut`이 있다) | 열지 않는다. 그 블록이 실릴 때 낡았으면 붙임이 보완한다(아래 (2)). 호스트가 턴을 미루는 동안 블록이 쌓이지 않는다 |
| 3 | 지문이 `own.briefed`와 같다 | 아무것도 보내지 않는다 |
| 4 | 그 밖 | `factsDue = true`: 보류 문을 지나 1턴을 연다(5.4절) |

**(2) 붙이는 전송.** 판정은 대기 진입이 아니라 **읽는 시점**에 한다. `context` 훅이 요청마다 다음 순서로 한다.

1. `findFacts(messages, runId)`(순수 함수)가 요청의 메시지에서 이 실행의 아직 답하지 않은 사실 블록을 찾아 `{ seq, digest }`를 돌려준다. **메시지는 고치지 않는다.**
2. `runs.factsForDirector(seen)`을 부른다.
   - 이 턴에 붙일 글이 이미 정해져 있으면(`own.attach`) 그 글을 그대로 돌려준다.
   - 아니면, 판정할 일이 있을 때만 판정한다: `attachCheck`가 서 있거나 `seen`이 있다. 지문이 `own.briefed`와 같고 본 블록도 낡지 않았으면(`seen === undefined || seen.digest === 지금 지문`) 아무것도 주지 않는다. 다르면 붙일 글을 만들어 `own.attach`에 두고 돌려준다.
   - 어느 쪽이든 `own.briefed`를 지금 지문으로 맞추고 `attachCheck`와 `factsOut`을 지운다.
3. **붙임은 그 턴이 끝날 때까지 요청마다 같은 글로 간다.** `own.attach`는 턴이 끝날 때(`onAgentEnd`의 마지막) 지운다. 첫 요청에만 붙이면 감독이 도구를 부른 뒤의 둘째 요청부터 낡은 블록만 보거나 붙임 없이 답을 잇는다. 요청 끝에 붙는 글이라 그 앞의 프롬프트 캐시는 그대로다.

블록이 지금 사실과 같으면 붙임이 없으므로 같은 내용이 한 요청에 겹치지 않는다. 블록이 낡았으면 블록은 그대로 있고 붙임이 "이 글이 앞의 블록을 대신한다"고 말한다(5.5절). 대기 진입 때 지문이 같았어도, 그 뒤 턴 없이 행이 바뀌었으면 여기서 걸린다.

**(3) 실행이 끝날 때.** 위에서부터 처음 맞는 줄을 쓴다. 지문은 보지 않는다(실행당 한 번이다).

| 순서 | 조건 | 턴 | 이유 |
|---|---|---|---|
| 1 | `status === "budget-exceeded"` | 0 | G3. 사유가 `round-limit`나 `verified`여도 드레인 중 한도를 넘었으면 여기 걸린다. 상태줄과 기존 예산 알림이 알린다 |
| 2 | 사유가 `interrupted`·`shutdown`·`host-ended`·`start-failed` | 0 | 사용자가 끝냈거나 턴을 열 수 없다 |
| 3 | 보낼 곳이 없다(`ctx` 없음, 실행을 가진 세션이 아님) | 0 | G4 |
| 4 | 조용한 자동 실행(지금의 `quietAuto`, `controller.ts:6978-6982`: 워커도 결과도 없는 자동 탐색이 `no-changes`·`verified`로 끝남) | 0 | 지금도 기록을 내지 않는다 |
| 5 | 깨끗한 종료(`brief.clean`, 아래) | 0 | 리뷰를 거쳤거나 바뀐 것이 없고, 감독의 마지막 답으로 충분하다 |
| 6 | 그 밖 | 1 | 덜 끝났거나, 리뷰 없이 끝났거나, 감독이 답한 뒤 최종 판정이 행을 바꿨거나, 감독의 말이 가릴 수 있는 사실이 있다 |

**깨끗한 종료의 술어.** 지금 한 줄 기록과 카드를 가르는 `settled`(`src/runtime/closeout.ts:493-510`)에 맞춘다. `closeoutBrief`가 `clean`으로 계산해 준다. 아래가 모두 참이다.

- 사유가 `verified`·`no-changes`이거나, `no-declared-results`이면서 변경을 기록한 워커가 없거나 승인된 리뷰어의 통과 판정이 기록에 있다.
- `status`가 `budget-exceeded`가 아니다.
- 열린 행이 없고 `finalized` 표지가 없다.
- 사용자 제외 행이 없다.
- 부모 밖 보존 결과가 없다(`retained.count === 0`).
- 위치를 모르는 캡처가 없다(`captureUnknown`).
- Storm이 멈춘 워커가 없다(`stormStops`).
- 통합 관측이 없다(`integrationHasObservations`).
- 주의(`residualOf`)에서 아래 "빼는 것"을 뺀 나머지가 없다.

`settled`와 다른 점은 넷이다.

| 항목 | 처리 | 이유 |
|---|---|---|
| `unreviewed`(리뷰 없이 끝난 `quick` 단독 변경) | 깨끗하지 않다 → 1턴 | 사용자 결정. `no-reviewer`와 같은 이유다(리뷰를 안 거친 결과를 "다 했다"고 말할 수 있다) |
| 워커가 자기 체크아웃만 바꾼 `no-declared-results` | 깨끗하지 않다 → 1턴 | 사용자 결정. 감독이 "구현했다"고 해도 부모 트리는 그대로다 |
| 체크아웃 배치 주의(`CHECKOUT_PLACEMENT_NOTE`), 소요 시간 10분 | 술어에서 뺀다 | 실행마다 붙는 문장이다. 격리 팀은 깨끗한 완료마다 턴이 붙게 된다 |
| 보조 활동 줄(`helperActivities`) | 술어에서 뺀다 | **사용자 결정.** 감독이 직접 띄운 워커이고 그 결과를 자기 `task` 호출로 이미 받았다. 위험이 아니라 사실 줄이다(`closeoutBrief`의 주석). 검증·커밋 워커를 쓰는 실행마다 붙으므로 넣으면 깨끗한 완료마다 턴이 붙는다 |

- **종료 뒤 사실 턴의 비용.** 실행이 닫힌 뒤의 턴이라 실행 장부에 들지 않는다(`settleDirectorSpend`는 실행이 없으면 돌아간다, `extension.ts:5541-5544`). `/storm status`의 비용과 실행 예산에 잡히지 않는다. 그래서 1번이 예산을 넘긴 실행을 먼저 걸러 낸다.
- **종료 뒤 사실 턴에서 새 실행은 열리지 않는다.** 에이전트 귀속 메시지로 유휴 상태에서 연 턴은 `before_agent_start`를 타지 않고(`host:…/agent-session.ts:11287-11297`), 턴이 끝날 때마다 `resetAutoRequest`가 `auto.task`를 비운다(`extension.ts:5901-5906`). `storm plan`·`storm continue`·첫 `task`는 `auto.task`가 없어 실행을 열지 못한다(`userTurnTask`, `storm-tool.ts:294-298`).

### 5.4 전송 시점, 보류, 통로

Storm은 메시지를 타이머 뒤 `#look`에서만 보낸다. `agent_end` 처리 안에서는 보내지 않는다(`controller.ts:5551-5552`). 사실도 같은 문을 지난다.

- **턴을 여는 전송.** `factsDue`가 서면 `#arm(roundDelayMs)`를 건다. `#look`은 `#held(ctx)`(`:6097-6101`: 스트리밍, 대기 중 메시지, **계획 모드**, 입력창 초안)가 참이면 `holdMs` 뒤 다시 본다. 아니면 그 순간의 지문으로 사실을 만들어 보낸다.

  ```ts
  pi.sendMessage(
  	{ customType: "storm-facts", content, display: false, excludeFromContext: false, attribution: "agent" },
  	{ deliverAs: "nextTurn", triggerTurn: true },
  );
  ```

  - `display: false`: 대화창에 그려지지 않는다.
  - `excludeFromContext: false`: `true`면 모델에 가지 않고 턴도 열지 못한다(`host:…:11512-11526`).
  - 보낸 순간 `own.factsOut = { seq, digest }`를 적고 `factsDue`를 지운다. `own.briefed`는 건드리지 않는다. 턴이 열려 `context` 훅이 그 블록을 보면 그때 맞춘다. ACP가 미루면 다음 사용자 프롬프트에 붙어 가고(추가 턴 0), 그 요청에서 맞춘다. 호스트가 버렸으면 다음 턴의 요청이 붙임으로 메운다(5.3절 (2)).
  - 이 턴의 시스템 프롬프트는 6.5절의 숨긴 턴과 같은 조건이다(준비 단계 없이 열린다). 스파이크와 e2e 단언이 같이 확인한다.
- **보류 중 사용자가 먼저 말하면.** `onAgentStart`가 타이머를 풀고 `factsDue`를 지운다. 그 턴의 요청이 붙임으로 넘긴다. 추가 턴은 0이다.
- **붙이는 전송.** `context` 훅이 `runs.factsForDirector()`의 글을 `developer` 메시지로 덧붙인다(`attribution: "agent"`). 감독 알림(`noticesForDirector`, `extension.ts:5814-5817`)과 같은 통로다. 요청에 덧붙이는 글이라 저장된 문맥에 남지 않는다.
- **종료 때.** `#finalize`가 기록을 쓰고 잠금을 푼 뒤 5.3절 (3)이 1턴이면 보낼 것을 `#closingFacts`(세션 id, 문맥, 내용)에 둔다. 실행의 수명과 잠금은 전송을 기다리지 않는다.
  - **타이머는 실행의 것이 아니다.** `own.hold`는 실행과 함께 사라지므로 컨트롤러가 따로 쥔 타이머(`#closingTimer`, `deps.timers`)로 `roundDelayMs` 뒤에 보고, 같은 보류 문(`#held`)을 지난다.
  - **보내면 지운다.** 전송한 순간 `#closingFacts`를 지운다. 종료 사실은 실행당 한 번이고, 다음 턴에 다시 붙지 않는다.
  - **사용자가 먼저 말하면** 타이머를 풀고 그 턴의 요청에 붙인다(`factsForDirector()`가 `#closingFacts`를 `own.attach`와 같은 식으로 턴 동안 쥔다). 턴이 끝날 때 지운다.
  - **새 실행이 시작하면 버린다.** 닫힌 실행의 사실이 새 실행의 감독에게 가지 않는다. 세션이 바뀌어도 버린다.
- **`STORM_MESSAGE_TAGS`에 `"<storm-facts "`를 더한다.** 스트리밍 중에 큐에 들어간 사실은 턴이 끝난 뒤 프롬프트 경로로 나가고(`#promptQueuedHiddenNextTurnMessages`, `host:…:11195-11217`) 그때는 `before_agent_start`가 그 글을 프롬프트로 받는다. 태그가 있어야 사용자 요청으로 잡히지 않는다. 유휴 상태에서 연 턴은 이 경로를 타지 않는다(5.3절).

### 5.5 `<storm-facts>`의 형식, 크기, 정제, 누적

```xml
<storm-facts run="run-…" seq="2" mode="wait" cause="stalled" digest="9f3a1c2e">
Official Storm facts for this run at seq 2. A later storm-facts block or storm-run round for this run supersedes these.
State: waiting for the user. The run stays open; any user message continues it.
Results: accepted 1/3 · awaiting review 1 · unmet 0 · blocked 1 · not started 0 · excluded 0
- auth-fix [awaiting review]: changed, not judged by the reviewer yet
- db-migrate [blocked]: ‹해제 조건›
Cautions:
- unverified changes may remain in the shared work tree
Tell the user in their language, in 2-4 plain sentences: what is officially accepted, what is not, and the one thing you need from them. Do not call tools. Do not ask them to say "continue".
</storm-facts>
```

- **모드별 차이.**
  - `mode="wait"`: 위 예. 턴을 여는 전송이다.
  - `mode="attach"`(붙이는 전송): 지침이 "Use these facts in your next answer. If they contradict what you told the user earlier, correct it in one sentence."다. 워커 결과가 깨운 턴에도 붙으므로 "the user's message"라고 쓰지 않는다.
  - `mode="closeout"`: `State: ended: <사유> (status <status>). The run is closed.` 지침은 "… what is accepted, what is left, and why it ended. Detail is in /storm status. Do not call tools."다. 실행에 남아 있던 감독 알림을 `Notices:` 아래에 싣는다. 알림 저장소는 `#finalize`가 지우므로(`controller.ts:6954`) **그 전에 `takeNotices()`로 뽑아 둔다.** `wait`·`attach`에서는 알림을 싣지 않는다(같은 요청에 `context` 훅이 붙인다).
- **언어.** 지침은 "in their language"다. 한국어로 고정하지 않는다.
- **재료.** 집계와 행은 `resultFacts(run)`, 주의는 `closeoutBrief(run).residual`에서 온다. 살아 있는 기록과 최종 기록에 같은 투영을 쓴다.
- **크기는 UTF-8 바이트로 잰다.** 인계 한도(`CLOSEOUT_HANDOFF_MAX_BYTES`, `closeout.ts:49`)와 단위를 맞춘다. 한국어 사유는 글자당 3바이트라 글자 수로 재면 세 배가 된다. 자르는 것은 `closeout.ts`의 `clipBytes`(`:607-618`)로 한다. 완성된 글을 자르지 않고 구역을 예산 안에서 조립한다.

  | 구역 | 한도 | 넘치면 |
  |---|---|---|
  | 머리말·상태·집계 | 고정 문구(약 400바이트) | 자르지 않음 |
  | 행 | 6줄, 줄당 200바이트. 열린 행 먼저(막힘, 미충족, 리뷰 대기, 미시작 순) | 마지막 줄을 `- … N more: /storm status`로 |
  | 주의 | 2줄, 줄당 240바이트 | 뒤에서부터 뺌 |
  | 알림(`closeout`만) | 2줄, 줄당 240바이트 | 뒤에서부터 뺌 |
  | 지침·닫는 태그 | 고정 문구(약 300바이트) | **항상 보존** |

  전체 상한은 `FACTS_MAX_BYTES = 3_072`이다. 구역 한도의 합(약 2,860바이트)이 그 아래이고, 시험이 상한을 단언한다. 줄일 순서는 행 → 주의 → 알림이다.
- **정제.** 행 사유·해제 조건·주의·알림은 Storm이 쓴 글이 아닐 수 있다. 모든 값에 `closeout.ts`의 `scrub`(`:596-602`: 한 줄로, 제어 문자 제거, 절대 경로 가림, `<`·`>` 치환)을 건다. 블록을 닫는 글자가 값에 남지 않는다.
- **누적: 블록을 고치지 않는다.** 블록은 실행마다 오르는 `seq`와 `digest`를 싣는다. 감독의 요청마다 `context` 훅이 `findFacts(messages, runId)`를 한다(순수 함수, 읽기만 한다).
  1. 대상은 **마지막 assistant 메시지 뒤에 있는** `storm-facts` 블록 가운데 살아 있는 실행의 마지막 하나다. 감독이 아직 답하지 않은 블록이다.
  2. 찾은 블록의 `seq`와 `digest`를 컨트롤러에 넘긴다(`factsForDirector(seen)`). 컨트롤러가 `own.briefed`와 `own.factsOut`을 맞춘다(5.3절 (2)).
  3. **블록이 낡았어도 고치지 않는다.** 큐에 밀려 늦게 열린 사실 턴의 블록이 지금 지문과 다르면, 같은 요청 끝에 `mode="attach"` 글이 붙고 그 글의 머리말이 "These supersede the earlier storm-facts block seq N"이라고 말한다. 요청마다 같은 붙임이 가므로 턴의 모든 요청이 같은 것을 본다. 저장된 문맥과 모델이 본 글이 어긋나지 않는다.
  4. 이미 답한 블록과 닫힌 실행의 블록도 그대로 둔다. 낡은 블록이 지금의 공식 사실로 읽히지 않게 하는 것은 블록 자신의 문구다: `seq`와 머리말("A later storm-facts block or storm-run round for this run supersedes these"), `run` 속성, 종료 블록의 "The run is closed".
  5. 비용: 블록 하나가 문맥에 남는 크기는 3KB 이하이고 압축 때 다른 메시지와 같이 정리된다. 과거 위치의 글을 바꿔 캐시를 깨는 일은 없다.
- **라운드 메시지의 공식 집계.** `buildRoundMessage`가 `Official results: accepted 1/3 · awaiting review 1 · …` 한 줄을 싣는다(위 `Results:` 줄과 같은 함수 `officialLine`). 라운드를 전달로 치는 근거다.
  - **한계.** 라운드는 집계만 싣고 행별 상태를 싣지 않는다. 지문 A는 행별 `id:state`이므로, 라운드 전송으로 래치를 맞추면 감독이 행별 상태를 라운드에서 받았다고 치는 셈이다. 받아들인다. 행별 상태는 배정이 정산될 때마다 원장 알림(`[storm]` 알림, `noticesForDirector`)으로 감독에게 가고, 라운드의 `Why:`와 `Next:`가 지목된 행을 말한다. 라운드마다 행 목록을 더 싣는 비용(라운드당 수백 바이트)을 쓰지 않는다.
- **TUI가 아닌 호스트.** `display: false`인 메시지가 RPC·ACP의 프레임에서도 그려지지 않는지는 e2e 단언으로 고정한다(10.2절 새 사례 2).

### 5.6 감독이 사용자에게 말할 것

감독은 `<storm-facts>`를 받으면 도구 없이 2~4문장으로 답한다.

- 인정된 것과 아닌 것을 가른다. `reviewable`을 "완료"라고 하지 않고 "고쳤지만 리뷰 전이라 아직 수용되지 않았다"고 한다.
- 막혔으면 해제 조건을, 한도로 끝났으면 어느 한도인지를 한 문장으로 말한다.
- 사용자에게 필요한 것 하나를 말한다. "이어가라고 말하라"고 하지 않는다(무엇을 말해도 이어진다).

### 5.7 `storm brief` 제거

- **도구.** `ACTIONS`(`storm-tool.ts:88`)에서 `"brief"`를 빼고, `stormParams`의 `brief` 스키마(`:201-230`), `DESCRIPTION`의 `brief` 줄(`:104`), `case "brief"`(`:391-399`), `BRIEF_STAGED`를 지운다. `StormToolAction`의 `"brief"`(`src/types.ts:1465`)와 `StormToolParams.brief`(`:1494-1495`)를 지운다.
- **호스트 면.** `StormRuntimeHost.submitCloseout`(`src/tool/host.ts:154`)과 그 배선(`extension.ts:2410`)을 같은 묶음에서 지운다. `RunController.submitCloseout`(`controller.ts:5475`)과 `OwnRun.closeout`은 컨트롤러 묶음이 지운다.
- **인계.** `buildHandoff`의 줄 ``- Stage `storm brief` from evidence, 0-3 typed next; Storm reports after it settles.``(`run.ts:439`)를 지운다.
- **옛 기록.** `RunRecord.closeout`(`types.ts:1077`), `CloseoutDraft`, `storedCloseout`은 남긴다. 옛 기록의 초안은 `/storm status`(`settledDetailLines`, `src/view/render.ts:1259-1268`)와 인계(`closeoutHandoff`)에서 지금처럼 읽힌다. 제출 검증기 `parseCloseout`은 쓰는 곳이 없어지면 지운다.

---

## 6. 표시

### 6.1 상태줄과 레인 뷰

| 상태 | 위젯 | 한 줄 예 | 톤 |
|---|---|---|---|
| 진행 | 지금과 같음 | `≋ STORM · 검증 중 · 라운드 3 · 이행 2/3 · $0.84` | `accent` |
| 대기, 살아 있는 작업 없음 | **한 줄로 접는다**(`compactLines(…, 1)`). 타임라인은 버리지 않아 다음 턴에 이어 그린다 | `≋ STORM · 지시 대기 · 이행 1/3 · 리뷰 필요 1 · $0.42` | `warning` |
| 대기, 워커가 돎 | 지금 위젯 그대로(워커가 보여야 한다) | `≋ STORM · 워커 작업 중 · 지시 대기 · 이행 1/3` | `accent` |
| 정산 대기 | 지금 위젯 그대로. 30초 뒤 `마무리 대기 · 워커 N` | `≋ STORM · 워커 작업 중 · 이행 3/3` | `accent` |
| 종료 뒤 | 위젯을 내리고 상태줄에 직전 실행의 판정 | `≋ STORM · 직전 실행 ✓ 완료 · 결과 3/3 · 리뷰 통과` | 판정의 톤 |
| 유휴 | 지금과 같음(`idleStatusText`) | `≋ STORM · 대기 · 자동 위임 켜짐` | `muted` |

- **라운드 조각.** Storm이 보낸 라운드가 도는 동안 `라운드 N`을 보인다(한도가 있으면 `라운드 N/M`). 둘째 라운드부터 보이고, 첫 턴과 사용자가 연 턴에는 없다. 라운드 글을 대화창에 그리지 않으므로(6.5절) 지금 몇 번째 라운드인지는 이 조각이 알린다. 값은 뷰 전용 `StatusView.runRound`로 간다(컨트롤러가 `roundInFlight`일 때 `record.turns + 1`을 채운다).
- **대기 판정은 기록으로 한다.** `RunPhase`의 `"waiting-user"`는 턴 안의 대화상자 대기다(`controller.ts:6419`). 다시 쓰면 승인·질문 창이 떠 있을 때도 위젯이 접힌다. `#phaseOf`는 바꾸지 않는다. 뷰가 `run.waiting !== undefined`를 보고, phase가 `between-rounds`일 때만 접고 `지시 대기`로 적는다(`src/view/appearance.ts`의 `WAITING_APPEARANCE`와 `waitingOf(run, phase)`). `RunPhase`에 값을 더하지 않으므로 스테이지·레인 효과의 phase 표는 건드리지 않는다.
- **대기 원인 조각.** `stalled`는 조각 없음(리뷰를 기다리는 행이 있으면 `리뷰 필요 N`). `blocked`는 `차단 N`. `interrupt`는 `중단됨`. `send-failed`는 `라운드 전송 실패`. `job-fence`는 `정형 작업 종료 미확인`. `lease`는 `다른 세션이 작업 트리 사용 중`. `config`는 `팀 설정이 계획과 안 맞음`. Storm 쪽 원인 넷에는 `/storm status`를 붙인다.
- **종료 뒤 한 줄.** `settledStatusText(brief)`(`src/view/closeout.ts`)가 `closeoutBrief(record)`의 공식 줄로 만든다. 한 줄 기록이 쓰던 줄과 같은 재료다.
  - `직전 실행 ✓ 완료 · 결과 3/3 · 리뷰 통과`
  - `직전 실행 끝남 · 부모 트리 전후 비교에서 변경 없음`
  - `직전 실행 끝남 · 결과 전부 사용자 제외`
  - `직전 실행 끝남 · 리뷰 역할 없음 · 결과 1/1`(열린 행이 있으면 게이트가 이 사유를 내지 않는다, `rounds.ts:459-466`)
  - `직전 실행 ⚠ 중단 · 라운드 한도 · 결과 1/3 · /storm status`
  - `직전 실행 ⚠ 예산 초과 · 결과 2/3 · $5.00`
  - `직전 실행 중단 · 사용자가 중단 · 결과 1/3`
  - 열린 행이나 주의가 있으면 끝에 `/storm status`를 붙인다. 주의만 있으면 `주의 · /storm status`.
- **종료 뒤 줄의 수명.** 지금 유휴 줄은 직전 실행이 통과했다고 말하지 않는다(`appearance.ts:20` 주석). 실행 밖에서 트리가 바뀌면 "통과"가 거짓이 되기 때문이다. 그래서 줄에 "직전 실행"이라고 적고, **다음 사용자 프롬프트**(일반 입력), 다음 실행 시작, 세션 전환에서 내려 유휴 줄로 돌아간다. 종료 뒤 사실 턴은 사용자 프롬프트가 아니라 그동안 줄이 남는다.
- **조용한 자동 실행은 줄을 남기지 않는다.** 지금 기록을 내지 않는 실행(`quietAuto`, `controller.ts:6978-6982`)은 유휴 줄을 그대로 둔다. 질문에 답하려고 잠깐 열렸다 닫힌 탐색마다 `직전 실행 끝남 · … 변경 없음`이 뜨지 않는다.
- **팀 설정 오류·미승인.** 지금처럼 `idleAppearance`(`:21-32`)의 `설정 오류`·`승인 필요`가 앞선다. 직전 실행 조각은 그 뒤에 붙는다.

### 6.2 대기 중인 실행의 `/storm status`

지금 실행 절의 첫 줄이 `진행 중`(`STATUS_LABEL.running`, `rounds.ts:20`) 대신 대기를 말한다.

```
- run-… · 지시 대기 · $0.42
- 대기 원인: 결과 1건이 막힘 · 대기 시작 14:02 · 활성 시간 12분
- 풀리는 조건: ‹막힌 행의 해제 조건›
- 끝내려면: /storm stop (대화창에 말하면 이 실행에서 이어집니다)
```

원인별 "풀리는 조건"은 4.5절 표의 마지막 열이다. 결과 행 목록은 지금과 같다.

- 리뷰 재촉 상한을 쓴 대기는 "리뷰 필요 N · 감독에게 리뷰를 시키면 이어집니다"를 적는다.
- 미뤄 둔 행이 있으면 "미뤄 둔 결과 N건 · 다시 시키면 이어집니다"를 적는다(4.11절). 값은 뷰 전용 `StatusView.setAside`로 간다.
- `config` 대기는 "지금 계획이 새 팀 설정에서 성립하지 않습니다: ‹사유› · 팀 설정을 다시 고치거나 계획을 바꾸도록 말하세요. 안 되면 /storm stop 뒤 이어가기"를 적는다.
- 정산 대기가 30초를 넘으면 "종료 판정 뒤 워커 N개를 기다리는 중 · 끝내려면 /storm stop"을 적는다(3.4절 8번). 값은 뷰 전용 `StatusView.settling`(`{ workers, since }`)으로 간다.

### 6.3 종료된 실행의 `/storm status`와 카드 정보의 행방

카드를 그리던 투영(`closeoutBrief`)과 렌더러(`renderCloseout`)는 지우지 않는다. **대화창으로 내보내는 것만 없애고, 같은 투영을 `/storm status`의 "최근 실행" 절이 쓴다.** `closeoutBrief`는 이미 공개 함수라 뷰가 비공개 함수(`runReasonLabel`, `residualOf`)에 기대지 않는다.

| 카드에 있던 것 | 옮긴 곳 | 구현 |
|---|---|---|
| 공식 상태 + 종료 사유 + 라운드 + 비용 | 상태줄 한 줄, `/storm status` 최근 실행 첫 줄 | `brief.official.label`. `lastRunLines`(`render.ts:1147`)가 `host-ended`만 붙이던 사유(`:1157`)를 모든 사유로 |
| 수용 집계와 원인별 미해결 | 상태줄(`결과 a/n`), `/storm status` 결과 줄 | 기존 `resultLine` |
| 결과별 상태·사유·제외 | `/storm status` 결과 행 | 기존 `resultRowText` |
| 사용자가 할 일(막힌 행의 해제 조건) | `/storm status` `- 사용자가 할 일:` | `brief.userActions`(열린 행이 있는 실행은 지금도 카드 단계라 이 값이 채워진다) |
| 주의(공유 변경, 위치 미상, 정지와 판정 분리, 미확인 잡, 체크아웃 배치) | 상태줄 `주의` 표지, `/storm status` `- 주의:` | `brief.residual` |
| 요청·대상·소요 시간 | `/storm status` 최근 실행 | `brief.request`·`target`, 활성 시간(7.3절) |
| 보존 산출물 경로·시도 | `/storm status` | 기존 `retainedSourceLine`, 상세에서 `brief.retained` |
| 통합 요약 | `/storm status` | `brief.integration` |
| 목표 누적(이어 간 실행) | `/storm status` | 기존 `goalLine` |
| 사용자 지시·정지 횟수 | `/storm status` | 기존 `userDirectedLine` |
| 이어 갈 수 있다는 안내 | `/storm` 메뉴 첫 행, 유휴 상태줄 `이어가기 가능`, `/storm status` 한 줄 | 기존 `findResumeCandidate` |
| 감독 초안(결과·남은 일·다음 방향) | 새 실행에는 없음. 옛 기록은 `/storm status`에 지금처럼 | 기존 `settledDetailLines` |
| 번호 선택과 안내 문구 | **없앰** | `rememberCloseoutReport`·`takeCloseoutChoice`·`resetCloseoutChoices`, `input`의 번호 가로채기 |

짧고 깨끗한 실행의 한 줄 기록도 대화창에서 없앤다. 같은 줄이 상태줄에 나온다.

### 6.4 대화창에 남는 Storm 알림

`ui.notify`는 TUI에서 대화 영역에 한 줄을 그리고(`host:modes/controllers/extension-ui-controller.ts:1591-1600`), TUI가 아닌 호스트에서는 카드와 같은 `storm-report` 메시지로 대화 기록에 남는다(`src/ui.ts:24-35`, `:88`). 원칙은 이렇다. **시작·진행·완료·대기는 상태줄과 레인 뷰로만 보인다. 대화창에는 보장을 대는 경고, 실패 보고, 사용자가 친 명령의 결과만 남긴다.**

| 알림(위치) | 수준 | 처리 | 이유 |
|---|---|---|---|
| 종료 카드·한 줄 기록(`controller.ts:7034`) | 기록 | **없앰** | D6 |
| 감독에게 가는 인계·라운드·리뷰 라운드·조정 메시지(`:2023`, `:6198`, `:5451`, `:5462`의 `sendUserMessage`가 남기는 사용자 말풍선) | 사용자 메시지 | **대화창에서 숨김(사용자 결정)** | D13, 6.5절. 진행은 상태줄의 `라운드 N`과 레인 뷰가 보인다. 감독에게는 그대로 가고 문맥에 남는다 |
| "Storm 실행을 시작합니다"(`:2021`) | 정보 | **없앰(사용자 결정)** | 시작은 상태줄과 레인 뷰가 보인다. 자동 위임에서는 실행마다 줄이 생기고 TUI가 아닌 호스트에서는 `storm-report`로 남는다 |
| "이번에 만들 결과: …"(`extension.ts:1845`) | 정보 | **없앰(사용자 결정)** | 레인 뷰와 `/storm status`의 계획이 같은 것을 보인다 |
| "N라운드를 시작합니다"(`:6154`) | 정보 | **없앰** | 라운드마다 뜬다. 위젯이 라운드를 보인다 |
| "라운드 메시지를 보내지 못했습니다"(`:6206`) | 경고 | **없앰** | 대기 진입 시점. 상태줄 `라운드 전송 실패`와 `/storm status`가 말한다 |
| 시작 실패(`:1561`, `:1563`, `:2025`) | 경고·오류 | 유지 | 실패 보고. 사용자가 시킨 일이 시작되지 않았다 |
| "소유한 작업이 제한 시간 안에 끝나지 않습니다"(`:6319`) | 경고 | 유지(드레인에서만) | G1·G4: 잠금과 범위를 쥔 채 기다린다는 사실. 정산 대기에서는 띄우지 않는다 |
| 예산 경고선(`:7320`), 예산 도달(`:7336`) | 경고 | 유지 | G3 |
| 사용량 마감 전달 실패(`:7331`, `:7334`) | 오류 | 유지 | G3 |
| 실행 잠금 해제 실패(`:7060`) | 오류 | 유지 | G1·G4 |
| "Storm 실행을 이어가지/끝내지 못했습니다"(`:6110`, `:6126`, `:6337`, `:7351`) | 오류 | 유지 | 실패 보고 |
| 필수 검사 프로세스 종료 미확인(`:6037`) | 경고 | 유지 | G1: 트리를 쓰는 새 작업을 막는 이유 |
| 실행 전 압축(`:2094`, `:2098`), 예약 실행 미시작(`:5524`), 재시도 미적용(`:2499`, `:5369`), 잡 모호(`:4941`) | 정보·경고 | 유지 | 실행 중의 사건 |
| 워커 화면 안내(`tellWorkerView`, `extension.ts:3749`) | 기록 | 유지 | 허브의 워커 세션에 쓰는 글이다. 감독 대화창이 아니다 |
| 확장의 실행 중 경고(`extension.ts:3372` 사용량 마감 전달, `:3404` 리뷰 판정 기록 실패, `:5937`·`:5945` 감독 턴 지출 정산) | 경고·오류 | 유지 | G3과 실패 보고. 고정 조건 1·2(시작·진행·완료·대기 표시)가 아니다 |
| `/storm stop`의 결과(9.1절) | 정보 | 새로 둠 | 사용자가 친 명령의 결과 |

새로 넣는 알림은 마지막 줄 하나다. 대기 진입에도 시작에도 알림이 없다.

**TUI가 아닌 호스트에서 시작·진행·완료를 보는 길.**

| 호스트 | 상태 표면 | 시작·진행·완료·대기 |
|---|---|---|
| TUI | 상태줄, 레인 뷰 위젯 | 6.1절 |
| RPC | `setStatus` 프레임(`extension_ui_request`, `method: "setStatus"`, 키 `storm`. `host:modes/rpc/rpc-mode.ts:1797-1802`) | 같은 한 줄이 프레임으로 간다(`showRunStatus`가 위젯을 못 그리면 `ctx.ui.setStatus`를 쓴다, `extension.ts:1078-1081`). 실행 기록 파일의 `status`·`waiting`·`endReason`이 공식 값이다 |
| ACP | 없음(`setStatus`가 빈 함수다, `host:modes/acp/acp-agent.ts:974`. 알림은 로그로만 간다) | Storm 자체 표시가 없다. 공식 결과는 `/storm status`, 감독의 `storm status` 도구, 실행 기록 파일로 본다. 깨끗하지 않은 종료와 대기는 사실이 감독에게 가므로 감독의 말이 공식 사실을 싣는다. **한계로 둔다**: 사용자가 ACP를 쓰지 않는다. 라운드 메시지는 ACP에서 지금처럼 보이는 경로로 간다(6.5절) |
| 출력 모드 | 없음 | 실행 기록 파일 |

- 어느 호스트에서도 시작·완료를 `storm-report`로 대화 기록에 남기지 않는다. 경고와 오류는 지금처럼 TUI가 아닌 호스트에서 `storm-report`로 남는다(그 밖에 닿을 표면이 없다).
- RPC 소비자에게: 실행이 끝났는지는 기록의 `status`로 본다. `status: "running"`에 `waiting`이 있는 것은 **종료가 아니라 사용자의 다음 말을 기다리는 상태**다. `docs/usage.md`에 적는다.

e2e가 "종료 기록이 대화창에 없다"를 단언할 때는 `customType`이 아니라 **`details.kind === "closeout"`** 으로 센다. RPC 모드에서는 다른 알림도 `storm-report`다.

### 6.5 진행 중 Storm 메시지를 대화창에서 숨긴다 (사용자 결정)

지금 인계(`controller.ts:2023`), 라운드와 리뷰 라운드(`:6198`), 조정 알림(`:5451`, `:5462`)은 `sendUserMessage`로 간다. 호스트는 확장이 보낸 `sendUserMessage`를 사용자의 프롬프트로 다뤄 사용자 말풍선을 그린다(`host:modes/controllers/event-controller.ts:1492-1501`). 라운드마다 `<storm-run …>` 글이 사용자가 친 것처럼 대화창에 남는다. 사용자는 이것을 없애기로 정했다. 감독에게는 그대로 전달한다.

**통로.** `<storm-facts>`와 같은 숨긴 메시지로 보낸다. 글(`content`)은 지금 보내는 글 그대로다(`<storm-run …>`, `<storm-adjust …>` 태그 포함).

```ts
pi.sendMessage(
	{ customType: "storm-run", content, display: false, excludeFromContext: false, attribution: "agent" },
	{ deliverAs: "nextTurn", triggerTurn: true },
);
```

조정 알림의 `customType`은 `"storm-adjust"`다. 확장 API에는 사용자 메시지를 숨겨 보내는 길이 없다. `sendUserMessage`의 선택 값은 `deliverAs`와 `attribution`뿐이고(`host:session/agent-session-types.ts:576-581`), 그려지지 않는 `synthetic` 프롬프트는 호스트 내부 전용이다.

**호스트 코드로 확인한 것.**

| 물음 | 답 | 근거 |
|---|---|---|
| 자동 위임이 사용자 요청으로 오인하는가(G4) | 아니다. 유휴에서 연 숨긴 턴에는 `before_agent_start`가 오지 않는다. `auto.task`가 잡히지 않고 `decisions.nextRequest`도 오르지 않아 그 턴에서 새 실행이 열릴 수 없다 | 준비 단계는 사용자가 쓴 메시지에만 돈다(`#prepareUserAuthoredWake`, `host:session/agent-session.ts:11286-11297`). 사용자가 쓴 것으로 치려면 `display !== false`여야 한다(`host:session/queued-messages.ts:60-72`) |
| 스트리밍 중에 큐에 들어가면 | 그 턴 뒤 프롬프트 경로로 나가고 `before_agent_start`가 글을 받는다. `STORM_MESSAGE_TAGS`가 `<storm-run `과 `<storm-adjust `를 이미 걸러 낸다. 지금의 사용자 메시지 경로가 쓰는 가드와 같다 | `extension.ts:394`, `host:…/agent-session.ts:11195-11217` |
| 호스트가 사용자 과제로 보는가 | 아니다. custom 메시지는 사용자가 부른 스킬일 때만 사용자 과제다 | `#isUserTask`, `host:…/agent-session.ts:9875-9880` |
| 턴을 여는가 | 유휴 상태에서 `nextTurn` + `triggerTurn`은 턴을 연다. 스트리밍 중이면 큐에 들어가 그 턴 뒤에 열린다. Storm은 보류 문(`#held`) 뒤에만 보내므로 보통 유휴다 | `host:…/agent-session.ts:11555-11565` |
| 문맥에 남는가 | 남는다. `excludeFromContext: false`인 custom 메시지는 세션에 저장되고 이후의 모든 요청에 실린다. 모델에는 에이전트가 쓴 사용자 차례의 글로 간다. 압축 때 다른 메시지와 같이 정리된다 | `host:session/messages.ts:1205-1228` |
| 그려지는가 | 아니다. `display`가 거짓인 custom 메시지는 TUI가 그리지 않는다. 세션을 다시 열어도 같다 | `host:modes/controllers/extension-ui-controller.ts:1797` |

**코드만으로 확정하지 못한 것: 숨긴 턴의 시스템 프롬프트.** Storm의 시스템 블록(`AUTO_INSTRUCTION`, `DECISION_INSTRUCTION`)은 `before_agent_start`가 턴마다 덮어쓰는 값으로 실린다(`extension.ts:3592-3594`). 숨긴 턴은 준비 단계 없이 열리므로 그 덮어쓰기가 새로 돌지 않는다.

- 호스트는 턴이 끝날 때 덮어쓰기 표지만 지우고 에이전트에 적용된 프롬프트를 되돌리지 않는다(`clearTurnSystemPromptOverride`, `host:session/session-tools.ts:706-708`. 되돌리는 것은 다음 준비의 확정 `host:…/agent-session.ts:9989-9993`과 기본 프롬프트를 다시 만드는 `#applyAgentSystemPrompt`, `session-tools.ts:682-684`다). 그래서 **직전 턴의 프롬프트가 그대로 나갈 것으로 읽힌다.** 턴 사이에 기본 프롬프트가 다시 만들어지면(도구 목록 변경, MCP 갱신) Storm 블록이 빠질 수 있다.
- **스파이크로 확인한다**(`WP0`). 진짜 호스트에서 숨긴 라운드 턴의 요청에 실린 시스템 프롬프트가 직전 준비된 턴의 것과 같은지, 턴 사이에 도구 목록이 바뀐 경우에도 그런지 본다. 사실 턴(`<storm-facts>`)도 같은 조건이라 같이 본다.
- **블록이 빠져도 보장은 깨지지 않는다.** G1–G4는 훅의 거절이 지키고 시스템 블록은 안내다(`extension.ts:520-527`의 주석: 블록은 거절이나 스키마가 가르칠 수 없는 규칙만 싣고, 고칠 방법은 거절이 싣는다). 잃는 것은 안내 문구와 프롬프트 캐시다(시스템 프롬프트가 바뀌면 그 턴과 다음 턴의 캐시가 통째로 무효가 된다).
- **수동 실행의 인계.** `/storm <요청>`으로 여는 실행은 인계 턴 앞에 Storm 블록을 실은 준비된 턴이 없을 수 있다(`DECISION_INSTRUCTION`은 실행이 열린 뒤의 준비에서만 붙는다). 숨긴 인계 글의 끝에 `DECISION_INSTRUCTION`의 본문을 싣는다(445바이트, 수동 실행의 인계에만). 사용자가 그 실행 중에 말하면 그 턴의 준비가 지금처럼 블록을 붙인다.
- **스파이크 결과에 따른 갈래.** 상수 `HIDDEN_ROUNDS`(`src/runtime/controller.ts`) 하나로 가른다.
  - 블록이 유지된다 → `true`. 아래 설계대로 간다.
  - 블록이 빠진다 → `false`. 인계·라운드·조정은 지금의 `sendUserMessage`로 두고(보인다) 이 결정을 사용자에게 다시 올린다. 사실 턴은 그대로 숨긴다(도구 없이 몇 문장을 말하는 턴이라 블록이 없어도 되고, 치르는 것은 캐시 비용이다. 12절에 적는다).

**숨기는 조건.** 아래가 모두 참일 때만 숨긴 통로를 쓴다. 아니면 지금의 `sendUserMessage`다.

1. `HIDDEN_ROUNDS`가 참이다.
2. 호스트가 TUI다(`ctx.mode === "tui"`). RPC·ACP·출력 모드에서는 지금 경로를 쓴다. 그릴 대화창이 없어 말풍선 문제가 없고, ACP는 에이전트가 연 턴을 미뤄(`deferAgentInitiatedTurns`) 숨긴 라운드가 턴을 열지 못하며, RPC 소비자와 e2e 각본이 라운드를 프레임으로 본다.
3. `deps.pi.sendMessage`가 있다(선택 필드다. 없는 시험 대역은 보이는 경로를 쓴다).
4. 이 실행이 보이는 경로로 물러나지 않았다(`own.visibleRounds !== true`, 아래).

**실패 감지.** `sendMessage`는 `void`라 `#sendRound`의 `.catch`가 듣던 거절(`controller.ts:6198-6208`)을 듣지 못한다. 호스트는 사전 점검이 거짓이면 메시지를 버린다(`host:…/agent-session.ts:11260`).

- 숨긴 라운드를 보낸 뒤 `own.awaitingRound`를 세운 채 감시 타이머를 건다(`roundStartMs`, `src/runtime/timings.ts`에 새 값, 기본 10초).
- 타이머가 울렸을 때 세션이 유휴가 아니면(`!ctx.isIdle()`. 압축이나 준비가 도는 중이다) 다시 건다.
- 유휴인데 `agent_start`가 오지 않았으면 전송 실패로 본다. `awaitingRound`를 지우고, 기준선·조정 표지·`own.briefed`를 보내기 전 값으로 되돌리고, `#enterWaiting(own, "send-failed")`로 간다. 인계였으면 지금의 전송 실패와 같이 `start-failed`로 닫고 기존 오류 알림을 띄운다.
- 그 실행의 남은 라운드는 보이는 경로로 보낸다(`own.visibleRounds = true`). 같은 세션에서 숨긴 전송이 또 사라지지 않는다.
- 준비 중 Esc도 이 길로 온다. 보이는 경로에서는 `promptDropped`가 `interrupt` 대기를 만들고 숨긴 경로에서는 `send-failed` 대기가 된다. 둘 다 Storm이 턴을 열지 않는 대기다.
- **전달은 "본 때" 확정한다.** 숨긴 전송이 버려진 뒤 10초 안에 사용자가 말하면, 그 턴의 `agent_start`가 `awaitingRound`를 가져가 라운드로 세어진다(`controller.ts:2108-2110`). 그래서 턴이 열린 것만으로 전달로 치지 않는다. `awaitingRound`가 선 채 열린 턴의 첫 요청에서 `context` 훅이 마지막 assistant 메시지 뒤에 이 실행의 `storm-run`(조정은 `storm-adjust`) 메시지가 있는지 보고 `runs.roundSeen(found)`로 넘긴다. 봤으면 감시 타이머를 풀고 전달로 확정한다. 못 봤으면 그 턴은 라운드가 아니다: 라운드 표지(`roundInFlight`)를 지워 `record.turns`에 넣지 않고, 기준선·조정 표지·`own.briefed`를 되돌리고, `own.visibleRounds`를 세운다. 사실 블록을 "본 때" 맞추는 것(5.2절)과 같은 규칙이다.

**상태줄.** 6.1절의 `라운드 N` 조각이 라운드 진행을 알린다. 대화창에는 감독의 답만 남는다.

**이미 저장된 세션.** 옛 세션에 사용자 메시지로 남은 라운드는 그대로 보인다. 고쳐 쓰지 않는다.

**시험에 주는 영향.** RPC로 도는 e2e 각본은 보이는 경로라 바뀌지 않는다(`lastUser`가 `<storm-run id="`를 본다). TUI 세션을 띄우는 각본은 숨긴 경로를 탄다: `scripts/e2e/tui.ts`, `plan-mode.ts:76`, `hub-intervention.ts:135`(`e2e-tui`), `decisions.ts:296`·`:398`, `result-direction.ts:197`(`qa`). 가짜 모델이 custom 메시지의 글을 마지막 사용자 차례로 받는지는 스파이크에서 같이 확인하고(`tui.ts:1246`, `:1283`의 `after: '<storm-run id="'` 단계가 기대는 것이다), 화면에 라운드 글이 없고 상태줄에 `라운드 N`이 있음을 단언한다(10.2절).

---

## 7. 기록 호환과 인계 문구

### 7.1 스키마

`schema: "storm.run/v1"`은 그대로다. 선택 필드 셋을 더한다.

```ts
export interface RunWaitingState {
	/** 대기 진입 시각(ISO 8601). */
	since: string;
	cause: WaitCause;
	/** 진입 때의 라운드 수(record.turns). */
	round: number;
	/** 열려 있는 멈춤의 시작(ISO 8601). 대기 중이고 살아 있는 작업이 없을 때만 있다. */
	idleSince?: string;
}

interface RunRecord {
	// …
	/** status가 "running"인 동안에만 뜻이 있다. */
	waiting?: RunWaitingState;
	/** 닫힌 멈춤의 합(ms). 0 이상의 유한수. */
	pausedMs?: number;
	/** 이 실행이 전에 묶였던 설정. 오래된 것부터. configHash는 지금 묶인 설정이다(4.9절). */
	configHistory?: { hash: string; until: string }[];
}
```

감독의 요청에 실린 지문(`own.briefed`), `factsOut`, 미뤄 둔 행(`own.setAside`), 리뷰 재촉 수(`own.reviewAsks`), 리뷰 판정 하한(`own.reviewFloor`)은 기록에 적지 않는다. 프로세스가 죽으면 실행이 닫히므로 복원할 것이 없다. 닫힌 실행을 이어 가면 새 실행이 판정을 새로 받는다.

### 7.2 읽기와 죽은 호스트 정산

- **거부하지 않고 정규화한다.** `isRunRecord`(`run.ts:75-87`)는 지금의 여섯 필드 확인 그대로 둔다. `readRun`이 읽은 뒤 `normalizeRun`으로 다듬는다.
  - `status !== "running"`인데 `waiting`이 있으면 지운다.
  - `waiting`의 모양이 틀리면(`since`가 시각이 아님, `cause`가 일곱 값 밖) 지운다.
  - `pausedMs`가 0 이상의 유한수가 아니면 지운다.
  - `configHistory`의 모양이 틀리면 지운다.
  - 선택 필드 때문에 기록이 통째로 안 읽혀 이어 가기 후보가 사라지는 일이 없다. `isRunRecord`는 비공개라 시험은 `readRun`으로 한다.
- **`stopDeadRuns`(`janitor.ts:264-269`).** 지금은 기록을 펼쳐 `status`와 `endedAt`만 바꾼다. 대기 중 죽은 실행이 `stopped` + `waiting`으로 남는다. 닫을 때 `waiting`을 빼고, `idleSince`가 있으면 `max(0, endedAt − idleSince)`를 `pausedMs`에 더한다.
- **옛 기록.**
  1. `stopped`/`no-progress`: `END_LABEL`("진전 없음")·`END_STATUS`·`stopWords`가 남아 있어 표시와 이어 가기 판정(`resumableRun`, `run.ts:246-251`)이 같다.
  2. `stopped`/`interrupted`: 같다.
  3. `closeout` 초안: `/storm status`에 "감독 보고"로 나온다.
  4. 옛 세션 파일의 `storm-report` 카드와 한 줄: `registerReportRenderer`와 `readCloseoutRecord`(`src/view/closeout.ts:394`)가 그대로 그린다.
- **새 기록을 옛 바이너리가 읽을 때.** `waiting`·`pausedMs`·`configHistory`는 모르는 필드로 무시된다. 대기 중 죽은 실행은 옛 `stopDeadRuns`도 `host-ended`로 닫는다.

### 7.3 활성 시간을 쓰는 곳

`goal.ts`의 `activeMs(run, now?)` 하나가 활성 시간을 낸다. 끝 시각은 `endedAt`이 있으면 그것, 없고 **`now`가 주어졌으면 `now`**, 그것도 없으면 `updatedAt`이다. 거기서 `startedAt`, `pausedMs`, 열린 멈춤을 뺀다. 살아 있는 기록에 `updatedAt`을 먼저 쓰면 시간 한도가 마지막 기록 쓰기 시각으로 재진다. 벽시계 시간을 쓰던 곳을 모두 이 함수로 옮긴다.

| 쓰는 곳 | 지금 | 바꿈 | 묶음 |
|---|---|---|---|
| `#roundDecision`의 `elapsedMs`(`controller.ts:5657`) | `now − startedAt` | `activeMs(liveRecord, now)` | WP6a |
| `activeMs`(`goal.ts:40-45`) | 끝 − 시작(끝은 `endedAt ?? updatedAt`) | 위 규칙. `pausedMs`와 열린 멈춤을 뺌 | WP1 |
| `goalTotals`의 진행 중 분기(`goal.ts:64-67`) | `now − start` | `activeMs(run, now)` | WP1 |
| `carryGoal`(`goal.ts:48-57`) | `activeMs(parent)` | 그대로(함수가 바뀜. 죽은 실행은 `updatedAt`까지) | WP1 |
| `minutesOf`(`closeout.ts:411`): 인계의 "N min", 카드 단계 | 끝 − 시작 | `activeMs(run) / 60_000` | WP1 |
| `closeoutDuration`(`src/view/closeout.ts:88`) | `(startedAt, endedAt)` | 셋째 인자 `pausedMs = 0`을 더함. `CloseoutBrief.activeMs`를 `closeoutBrief`가 채움 | WP1 |
| `/storm status`의 소요 시간 | 없음 | `활성 N분 · 대기 M분` | WP4 |

### 7.4 이어 가기 경로

| 상황 | 기록 | 길 | 새 실행 |
|---|---|---|---|
| 같은 세션에서 대기 중인 실행에 사용자가 말함 | `running` + `waiting` | 일반 입력 | 아니오 |
| 실행이 열려 있는데 감독이 `storm continue`를 부름 | `running` | 오류 없이 "열려 있는 실행이 그대로 이어집니다" + 지금 계획 | 아니오 |
| 닫힌 미완료 실행(`host-ended`, 한도, `/storm stop`, 옛 `no-progress`·`interrupted`) | `stopped`·`budget-exceeded` | `/storm` 메뉴의 "끝나지 않은 실행 이어 가기", `/storm <이어 가자는 말>`, 자동 위임에서 `storm continue` | 예(`resumeOf`, 체크포인트 재검증) |

- **`storm continue`의 분기.** 지금은 `host.runtime.runActive?.() !== false`면 `CONTINUE_ACTIVE`("이 세션에 이미 실행이 진행 중이라 이어 가지 않았습니다.", `storm-tool.ts:302`, `:327`)로 거절한다. `runActive?.() === true`일 때만 오류 없는 안내로 바꾼다. `undefined`(실행 여부를 말하지 못하는 호스트)는 지금처럼 거절한다.
- 카드의 번호가 없어지므로 사용자의 문은 메뉴와 `/storm <요청>` 둘이다.

### 7.5 인계 문구

- **대기에서는 인계가 없다.** 같은 실행이므로 `continuationTask`, `closeoutHandoff`, `<storm-run>` 인계, `importCheckpoint`를 돌리지 않는다. 필요한 것은 `<storm-facts>`뿐이다.
- **닫힌 실행을 이어 갈 때 남는 것.**
  - `continuationTask`(`resume.ts:302`): 이전 계획의 레인과 목표로 과제를 만든다. 그대로다(`scripts/e2e/continue.ts`가 고정한다).
  - `closeoutHandoff`(`closeout.ts:636`): 이전 실행의 최종 사실을 **1,024바이트**(`CLOSEOUT_HANDOFF_MAX_BYTES`, `:49`) 안에서 넘긴다. `storm status`가 직전 실행을 보일 때(`flows.ts:797`)와 이어 가기 인계에 쓴다. 그대로다.
- **덜어내는 것.**
  - 인계의 감독 초안 인용 줄은 옛 기록에 `closeout`이 있을 때만 나온다(새 실행에는 초안이 없다).
  - `closeoutBrief`의 번호 선택지(`actions`의 `run` 방향)는 새 기록에서 비어 있다. 번호 등록·선택 함수는 지운다.
  - 인계의 `followUp` 표지(번호로 고른 새 범위 작업)는 새로 만들 길이 없어진다. 옛 기록의 `followUpOf`는 읽는다(12절 4번).

---

## 8. 보장(G1–G4)과 기록 규칙 대조표

| 보장·규칙 | 이번 변경이 닿는 곳 | 유지되는 이유 |
|---|---|---|
| **G1 쓰기 순서와 범위** | 대기·정산 대기가 실행 잠금과 쓰기 자리 예약을 쥔 채 남는다. 잠금을 낮추지 않는다. 검사 직전 잠금 상승 실패는 종료가 아니라 대기다. Esc 때 시작하지 않은 배치의 예약을 푼다 | 대기 중에도 감독 편집, 워커, 잡, 검사가 같은 표에서 서로를 막는다. 잠금 상승에 실패하면 검사를 돌리지 않는다(효과가 나가지 않는다). 푸는 예약은 워커가 시작하지 않은 것뿐이고 도는 워커의 예약은 그대로다. 종료 때는 지금처럼 살아 있는 작업이 끝난 뒤에만 잠금을 푼다. 다른 세션은 지금의 거절을 받고 푸는 법을 읽는다(4.10절) |
| **G2 승인된 팀과 모델** | (1) 대기 뒤에도 같은 실행이 이어진다. (2) 리뷰 라운드가 리뷰어 스폰을 구동한다. (3) 팀이 다시 승인되면 같은 실행을 새 설정에 묶는다(사용자 결정, 4.9절) | (1) 스폰과 워커 요청의 모델 확인은 지금처럼 현재 승인 상태로 판정한다. (2) Storm은 워커를 띄우지 않는다. 리뷰어는 감독의 `task`로 뜨고 `before_subagent_spawn`의 `decideSpawn`(승인된 역할·모델·강도)과 요청마다의 모델 확인을 그대로 지난다. 리뷰 라운드는 승인된 리뷰 역할을 쓸 수 있을 때만 간다. Storm이 붙이는 리뷰 과제는 판정이 아니라 입력이고, 수용은 리뷰어의 판정을 평가기가 현재 트리에 묶을 때만 난다. (3) 다시 묶는 것은 지금 승인된 설정으로만, 같은 세션·대상에서, 도는 작업이 없을 때만 한다. 통과 판정과 필수 검사는 새 설정에서 다시 받고, 열린 P0 지적은 새 리뷰가 닫을 때까지 남고, 잡은 정의가 같을 때만 남는다. 계획이 새 설정에서 성립하지 않으면 묶지 않고 실행은 `config` 대기로 남는다. 그동안 필수 검사와 잡은 지금처럼 돌지 않는다 |
| **G3 예산과 한도** | (1) 예산을 넘긴 실행은 종료 사실 턴이 0이다(`status === "budget-exceeded"`로 판정). (2) `minutes`는 일한 시간만 센다(**사용자 결정**). (3) `maxRounds`는 Storm이 보낸 라운드의 합계 그대로다. (4) 예산은 실행이 열려 있는 동안의 지출을 모두 센다(대기 중 사용자 턴, 무관한 요청, Esc 뒤의 워커). (5) 리뷰 라운드. (6) 종료 뒤 사실 턴의 비용은 실행 장부 밖이다. (7) 사실 블록의 문맥 비용. (8) 숨긴 턴의 시스템 프롬프트(6.5절) | (1) 한도에 닿은 실행에서 Storm은 유료 턴을 열지 않는다. (2) 사용자를 기다린 시간은 세지 않는다. 워커가 도는 대기 구간은 일한 시간으로 센다. 한도는 판정 때만 확인한다. `docs/usage.md`에 뜻이 바뀌었다고 적는다. (3) 사용자 결정. 대기가 한도를 넓히지 않고, 무관한 일의 후속 라운드와 리뷰 라운드도 합계에 든다. (4) 사용자 결정. 한도를 넓게 지키는 쪽이다. 한도에 닿으면 무관한 답변 중이어도 지금 규칙대로 멈춘다(4.7절). 실행이 열려 있는 한 한도 밖의 지출 경로는 없다. (5) 리뷰 라운드는 라운드 한도와 예산 판정 뒤에만 가고 연속 2회가 상한이다. 상한에 닿으면 사실 턴이 한 번 간다. 리뷰어의 지출은 실행 장부에 든다. (6) 실행당 많아야 한 번, 도구 없는 짧은 턴이고 예산을 넘긴 실행에는 가지 않는다. `/storm status`의 비용에 들지 않는다는 것을 `docs/usage.md`에 적는다. (7) 블록 하나는 3KB 이하이고 과거 위치의 글을 고치지 않아 프롬프트 캐시를 깨지 않는다. (8) 숨긴 턴에서 Storm 블록이 빠지면 캐시가 깨져 비용이 는다. 스파이크로 확인하고, 빠지면 라운드를 숨기지 않는다 |
| **G4 세션과 요청의 소유** | Storm이 여는 턴은 라운드(진전이 있을 때, 리뷰만 남았을 때), 대기의 사실 턴(지문이 달라졌을 때), 종료의 사실 턴(실행당 한 번)이다. Esc 뒤에도 실행이 열려 있다. 라운드·조정·인계 메시지를 숨긴 통로로 보낸다(6.5절) | 셋 다 타이머 뒤 보류 문(`#held`: 스트리밍, 대기 메시지, **계획 모드**, 입력창 초안)을 지난다. Esc 뒤에는 열지 않는다. 사실 턴은 사용자 요청이 아니라 새 실행·통합 승인·이어 가기를 열 수 없다(`auto.task`가 비어 있다). **숨긴 라운드도 사용자 요청으로 잡히지 않는다**: 유휴에서 연 숨긴 턴에는 `before_agent_start`가 오지 않고, 큐를 거친 경우에는 `STORM_MESSAGE_TAGS`가 지금처럼 걸러 낸다. 숨긴 통로는 요청 수(`auto.request`, 결정 질문의 요청)를 올리지 않는다. **Esc로 끊긴 턴이 배치만 해 둔 일은 회수하므로, 사용자가 끊은 일이 Esc 뒤에 시작되지 않는다**(4.6절). 대기에서 돌아온 사용자 턴 뒤에 Storm은 미뤄 둔 옛 결과를 다시 시작시키지 않고, 그 턴이 한 일만 진전으로 센다(4.2절, 4.11절). 세션이 바뀌면 대기 실행도 `shutdown`으로 닫힌다. 한 세션 한 실행의 거절은 그대로다 |
| **기록 규칙** | 카드를 없앤다. 감독이 자기 말로 알린다 | 행 상태는 평가기만 정한다. 상태줄과 `/storm status`가 감독의 말과 따로 공식 판정을 보인다. 감독의 요청에 실리지 않은 공식 사실은 `<storm-facts>`로 넘긴다. 리뷰 없이 끝난 실행과 감독의 말이 가릴 수 있는 사실이 있는 종료는 사실 턴을 쓴다(5.3절). `verified`는 현재 근거를 다시 읽은 뒤에만 적는다(3.4절) |
| **새 거절 금지** | 새 거절 없음 | `storm brief`의 형식 거절과 열린 실행에서의 `storm continue` 거절을 없앴다. 문구가 바뀌는 거절은 셋이다: 한 세션 한 실행(G4), 작업 트리 잠금(G1·G4), Esc가 회수한 항목의 늦은 훅(G4. 배치가 없는 훅은 지금도 막힌다. 조건은 같고 문구만 "사용자가 끊었다"로 맞춘다) |

---

## 9. 사용자·감독이 읽는 문구 변경

한국어 문자열은 `tests/josa-lint.test.ts`의 규칙을 따른다(끼워 넣은 값 바로 뒤에 맨 조사를 두지 않는다. `실행(${runId})이`처럼 쓴다).

### 9.1 사용자가 보는 것

| 표면 | 전 | 후 |
|---|---|---|
| 실행 시작 때 대화창 | "Storm 실행을 시작합니다(run-…)."와 "이번에 만들 결과: …" | 없음. 상태줄과 레인 뷰가 보임 |
| 실행 종료 때 대화창 | `### Storm 실행 결과` 카드나 한 줄 기록, 번호 안내 "이 카드 직후에만 번호로 선택 · 고르지 않으면 시작하지 않습니다" | 없음. 필요할 때만 감독이 2~4문장으로 알림 |
| 종료 뒤 상태줄 | `≋ STORM · 대기 · 자동 위임 켜짐` | `≋ STORM · 직전 실행 ✓ 완료 · 결과 3/3 · 리뷰 통과`(다음 사용자 입력에서 내림) |
| 진전 없이 멈춘 뒤 | 두 라운드 더 돈 뒤 `중단 · 진전 없음` 카드, 상태줄 `이어가기 가능` | `≋ STORM · 지시 대기 · 이행 1/3`. 말하면 이어짐 |
| 감독이 리뷰를 빼먹고 멈춘 뒤 | 재촉 뒤 `중단 · 진전 없음` | Storm이 리뷰 라운드를 보내 리뷰어가 뜸. 두 번 흘려보내면 `≋ STORM · 지시 대기 · 리뷰 필요 1` |
| Esc | 실행이 `사용자가 중단`으로 끝남 | `≋ STORM · 지시 대기 · 중단됨`. 말하면 이어짐 |
| 라운드 시작 | "검증되지 않은 변경이 있어 N라운드를 시작합니다." | 없음(위젯이 보임) |
| 라운드·리뷰 라운드·조정·인계 메시지 | `<storm-run …>`, `<storm-adjust …>` 글이 사용자 말풍선으로 남음 | 대화창에 없음(TUI). 상태줄 `≋ STORM · 검증 중 · 라운드 3 · 이행 2/3` |
| `/storm` 메뉴(실행이 열려 있을 때) | 끝내는 항목 없음 | 맨 위에 `지금 실행 끝내기`. 설명은 `실행(${runId}) · 지시 대기` 또는 `실행(${runId}) · 진행 중` |
| `/storm stop` | 없음 | 끝남: `Storm 실행(${runId})을 끝냈습니다.` 도는 작업이 있음: `Storm 실행(${runId})을 끝내는 중입니다. 워커 ${n}개가 멈추면 닫힙니다.` 예약됨: `예약한 Storm 실행(${runId})을 취소했습니다.` 시작 중: `시작 중이던 Storm 실행을 취소했습니다.` 없음: `끝낼 Storm 실행이 없습니다.` |
| `/storm <새 작업>`(실행이 열려 있을 때) | `이미 Storm 실행(${runId})이 진행 중입니다.`(`controller.ts:1408`) | `이미 Storm 실행(${runId})이 열려 있습니다. 대화창에 말하면 그 실행에서 이어집니다. 새 실행으로 하려면 /storm stop 으로 끝낸 뒤 다시 요청하세요.` |
| `/storm 이어가`(실행이 열려 있을 때) | 위 거절 | `열려 있는 실행(${runId})이 지시를 기다립니다. 대화창에 말하면 이어집니다.`(오류 아님) |
| 다른 세션이 같은 작업 트리에서 시작 | `다른 Storm 실행(…)이 … 쓰고 있습니다. 그 실행이 끝난 뒤 다시 시작하세요.`(`lease.ts:674`, 읽기 쪽 `:669`) | 뒤에 `그 세션의 실행이 지시를 기다리는 중일 수 있습니다. 그 세션에서 말을 이어 끝내거나 /storm stop 으로 끝내세요.` |
| `/storm status` 지금 실행 | `진행 중` | 대기면 `지시 대기`와 원인, 대기 시작, 풀리는 조건, 끝내는 법(6.2절). 미뤄 둔 행이 있으면 `미뤄 둔 결과 ${n}건 · 다시 시키면 이어집니다`. 정산 대기가 길면 `종료 판정 뒤 워커 ${n}개를 기다리는 중 · 끝내려면 /storm stop` |
| `/storm status` 최근 실행 | `host-ended`일 때만 사유. 소요 시간·주의·사용자가 할 일 없음 | 모든 사유, 활성·대기 시간, 주의, 사용자가 할 일(6.3절) |

### 9.2 감독이 읽는 것

| 표면 | 전 | 후 |
|---|---|---|
| 인계 `buildHandoff`(`run.ts:439`) | ``- Stage `storm brief` from evidence, 0-3 typed next; Storm reports after it settles.`` | 삭제 |
| 인계의 리뷰 규칙(`run.ts:446-452`) | `… Without one Storm sends you back.` / `… up to N rounds.` | 뒤에 한 줄: `- If you stop with nothing changed, the run stays open and waits for the user; say what you need from them.` (`maxRounds === 1`의 `Without one the run ends unverified.`는 그대로) |
| `DECIDE_BEFORE_STOP`(`run.ts:386-387`) | `Before stopping, check each lane and result against evidence, or report the blocker. …` | 그대로 |
| `AUTO_INSTRUCTION`(`extension.ts:529-536`) | `… a task opens this request's run; a plan only adds result rows. …` | `… a task opens a run or continues the open one; a plan adds result rows. …` 바꿔 쓰기만 한다. `AUTO_INSTRUCTION + DECISION_INSTRUCTION`은 지금 1,274바이트이고 상한은 1,300바이트다(시험이 단언). 규칙을 더 넣지 않고 아래 응답들이 쓰는 자리에서 가르친다 |
| `DECISION_INSTRUCTION`(`extension.ts:543-546`) | `… Ask once per request.` | 그대로. 요청은 턴의 첫 사용자 프롬프트마다 새로 센다(4.11절 2번) |
| 도구 `DESCRIPTION`(`storm-tool.ts:100-110`) | `- brief {brief}: …` / `- continue: reopen an interrupted run once the user asked to go on; …` | `brief` 줄 삭제. `- continue: reopen a closed unfinished run once the user asked to go on; an open run continues with any user message.` |
| 열린 실행에서 `storm continue` | `이 세션에 이미 실행이 진행 중이라 이어 가지 않았습니다.`(거절, `storm-tool.ts:302`) | `열려 있는 실행(${runId})이 그대로 이어집니다. 새 실행을 열지 않았습니다. 새 일은 이 실행에 레인을 더하거나 계획 없이 task로 보내세요.` + 지금 계획(오류 아님). **열린 실행 확인을 `CONTINUE_MANUAL`(`storm-tool.ts:326-327`)보다 앞에 둔다.** 자동 위임이 꺼진 세션에서도 이 답이 나간다 |
| 끝나는 중인 실행(`own.ending`이 선 드레인)에서 `storm continue`·`storm run`·`storm plan` | 진행 중 거절이나 "끝나는 중" 사유 | `Storm 실행(${runId})이 끝나는 중입니다. 닫힌 뒤 다시 요청하세요.` 위의 "그대로 이어집니다"를 쓰지 않는다. 조건은 `runs.ending()`이 참인 것이다 |
| 열린 실행에서 `storm run`(`requestRun`, `extension.ts:2406`) | `이미 Storm 실행(${runId})이 진행 중입니다.` | 감독용 문구를 따로 둔다: `열려 있는 실행(${runId})이 있어 새 실행을 예약하지 않았습니다. 이 요청은 이 실행에서 처리하세요. 레인을 더하거나 계획 없이 task로 보내면 됩니다.` 명령 안내가 없다 |
| 무진전 재촉 `ROUND_STALLED`(`rounds.ts:959-960`) | `Nothing changed since the last round. Name what you expected to change and why it did not, then act on that or state the blocker; another round without progress ends the run.` | 보내지 않음. 상수 삭제 |
| 라운드 메시지 `<storm-run round="N">` | 원인, 열린 결과, 지시 | 같은 내용 + `Official results: accepted a/n · awaiting review r · unmet u · blocked b · not started p` 한 줄. 미뤄 둔 행이 있으면 `Set aside until the user asks: <id>, <id> (+N). Do not restart them.` |
| 리뷰 라운드(4.3절) | 없음. 리뷰 원인의 라운드는 "Have `storm-reviewer` verify the current state …"(`roundInstruction`, `rounds.ts:902-923`) | 지시 자리에 아래를 싣는다. `Review is the next step, and Storm drives it. Do not report to the user first.` / ``Send one task to `storm-reviewer` now: task({ agent: "storm-reviewer", task: "Review the current tree for this run." })`` / `Storm attaches the review task below to that call; you do not need to restate it.` / 트리 리뷰 과제 전문(4.3절 (나)). 묶음이 있으면 지금의 묶음 지시를 쓴다. "the only step left"라고 쓰지 않는다(필수 검사가 아직 남아 있을 수 있다) |
| 리뷰어의 `task`에 붙는 글 | 범위 지정 제출 묶음(`[storm:answer-review] …`, `controller.ts:836`) | 앞에 트리 리뷰 과제(`[storm:review] …`)가 한 번 붙는다. 묶음은 그대로 |
| 공식 사실 `<storm-facts>` | 없음 | 5.5절. 낡은 블록을 대신하는 붙임의 머리말: `These supersede the earlier storm-facts block seq ${n}.` `config` 대기의 상태 줄: `State: waiting for the user. The current plan does not fit the newly approved team config: ‹사유›. Re-plan to fit it if the user wants, or tell them what to change.` |
| 설정 재결속 알림(감독 알림 통로) | 없음 | `[storm] 팀 설정이 다시 승인되어 이 실행이 새 설정(${shortHash})을 따릅니다. 이전 설정의 리뷰 통과와 검사 보고는 근거로 쓰지 않습니다. 현재 트리의 리뷰를 다시 받으세요.` |
| Esc가 회수한 항목의 늦은 스폰 훅 | 내부 상관 거절(`spawnKeyMismatchReason`, `lanes.ts:1393-1395`) | `CALL_INTERRUPTED`: `The user interrupted this turn before the item started. Do not resend it unless the user asks again.` |
| 수동 실행의 숨긴 인계(6.5절) | `<storm-run id …>` 인계 글 | 같은 글 끝에 `DECISION_INSTRUCTION`의 본문을 싣는다(숨긴 통로로 갈 때만) |
| `BRIEF_STAGED`, `BRIEF_INVALID`, `BRIEF_NO_HOST` | `storm brief`의 응답 | 삭제 |

---

## 10. 시험 계획

### 10.1 단위 시험

1. **턴 판정(`tests/turn-decision.test.ts`, 신설).**
   - 기준선 0에서 계획만 세운 첫 턴(행이 전부 `pending`, 행 표지가 비어 있음) → `wait stalled`.
   - 워커 변경 수·리뷰 수·감독 편집 수가 오른 턴 → `continue`. 결과 게이트가 아닐 때 요청 수가 오른 턴 → `continue`.
   - **행 표지:** 행 둘 가운데 하나만 `reviewable`이 됐고 변경 수가 0이며 지목된 행의 증인이 그대로인 턴 → `continue`(답변 레인 둘 중 하나만 제출). 같은 상태에서 `attemptId`만 바뀐 것은 행 표지를 바꾸지 않는다.
   - 증인이 바뀐 턴(둘 다 있고 다름) → `continue`. 증인이 처음 생기기만 한 턴은 그것만으로 진전이 아니다.
   - `resultRemedy === "blocked"` → 진전과 무관하게 `wait blocked`.
   - `since.tree && gate.by === "tree"` → 리뷰 수가 오르거나 행 표지가 바뀌어도 `wait stalled`.
   - **작업 트리만 바뀌고 수치·행 표지·증인이 같은 턴** → `wait stalled`(외부 작성자 고리).
   - `turns >= maxRounds`는 진전 없는 턴에서도 `round-limit`. 활성 시간이 `minutes`를 넘으면 `time-limit`. `overBudget`이면 `budget`.
   - 전부 제외 + 게이트 통과 → `no-declared-results`.
   - 어떤 입력에서도 `no-progress`를 내지 않는다.
   - `adjusted` → 수치가 같아도 `continue`. 같은 입력으로 두 번 불러도 같은 답이다(판정이 표지를 지우지 않는다).
   - **리뷰 라운드:** 진전 없음 + `reviewDue` + `since.from !== "wait"` + `reviewAsks: 1` → `continue review`. `reviewAsks: 2` → `wait stalled`. 리뷰어를 쓸 수 없음, `gate.unread`, 원인 `incorrect`·`p0`·`coverage`·`lanes`, `since.from === "wait"` → 재촉 없음. `maxRounds`에 닿았으면 재촉보다 `round-limit`이 먼저.
   - **대기 뒤의 편집:** `since.from === "wait"`이고 열린 행이 없는 실행에서 감독 편집 수가 오른 턴 → `continue`(리뷰만 남았으면 `review: true`).
   - **미뤄 둔 행:** 열린 행이 미뤄 둔 것뿐이면 진전이 있어도 `wait stalled`. 미뤄 두지 않은 열린 행이 있으면 그 행이 지목된다. 미뤄 둔 행의 다음 행동이 `blocked`이면 `wait blocked`.
   - `gateCounts`가 게이트의 `changes`·`reviews`·`requests`와 같은 수를 낸다. 바탕 게이트가 `none`·`passed`인 결과 게이트(게이트의 수치가 0으로 채워진다)에서도 `gateCounts`는 실제 수를 내고, 리뷰 판정이 k건 있는 채 대기에서 돌아와 계획만 세운 턴은 진전이 아니다.
   - 시작 기준선: 이어받은 `accepted` 행이 있는 실행의 아무 일도 하지 않은 첫 턴 → `wait stalled`(행 표지가 시작 때 채워져 있다).
   - `buildRoundMessage`가 `official` 줄, 리뷰 라운드의 호출 꼴과 과제, 미뤄 둔 행 줄을 싣는다.
2. **기록과 시간(`tests/host-ended.test.ts`, `tests/goal.test.ts`, `tests/state.test.ts`, `tests/closeout.test.ts`, `tests/closeout-view.test.ts`).**
   - `readRun`이 `stopped` + `waiting`, 모양이 틀린 `waiting`, 음수 `pausedMs`를 가진 기록을 **읽고** 그 필드만 버린다.
   - `stopDeadRuns`가 대기 중 죽은 실행에서 `waiting`을 빼고 열린 멈춤을 `pausedMs`에 더한다. 닫은 기록이 이어 가기 후보로 남는다.
   - `activeMs`가 `pausedMs`와 열린 멈춤을 뺀다. 음수가 되지 않는다. `now`를 주면 `updatedAt`이 아니라 `now`까지 잰다. `carryGoal`·`goalTotals`가 그 값을 쓴다.
   - `no-declared-results` + 전부 제외의 표시가 "결과 전부 사용자 제외"다.
   - **`brief.clean`:** `verified` + 체크아웃 배치 주의·10분 초과·보조 활동 줄 → 참. `unreviewed` → 거짓. 워커가 변경을 기록했고 리뷰 통과가 없는 `no-declared-results` → 거짓. 사용자 제외, 부모 밖 보존, 위치 모르는 캡처, Storm이 멈춘 워커, 통합 관측, 공유 변경 주의 각각 → 거짓.
   - 옛 `no-progress`·`interrupted`·`closeout` 기록의 표시가 바뀌지 않는다.
3. **공식 사실과 리뷰 과제(`tests/briefing.test.ts`, `tests/review-brief.test.ts`, 신설).**
   - 지문: 시도 없는 `pending` 행을 더해도 같다. 행 상태·제외·검사 실패·C의 원인·Storm 쪽 대기 원인이 바뀌면 다르다. 원인이 `results`·`lanes`·`no-review`일 때는 원인이 지문에 들지 않는다. 막힘 문장·비용·시각이 바뀌어도 같다.
   - 턴을 여는 전송: 원인이 `interrupt`·`send-failed`면 없음. `factsOut`이 있으면 없음. 지문이 같으면 없음. 그 밖은 턴.
   - 종료 판정 표의 순서: `round-limit`인데 `budget-exceeded`면 0. 조용한 자동 실행은 0. `clean`이면 0. `interrupted` + 수용 행 있음은 0. `round-limit`, `no-reviewer`, `unreviewed`, `finalized` 표지는 1.
   - 형식: 행 20개·긴 한국어 사유에서도 `FACTS_MAX_BYTES` 이하이고 지침과 닫는 태그가 온전하다. 값에 넣은 `</storm-facts>`·절대 경로·제어 문자가 남지 않는다.
   - `findFacts`: 마지막 assistant 뒤의 블록만 찾아 `seq`와 `digest`를 돌려준다. **메시지 배열을 바꾸지 않는다**(입력과 출력의 바이트가 같다). assistant 메시지 앞의 블록과 닫힌 실행의 블록은 찾지 않는다.
   - 리뷰 과제: 1,536바이트 이하. 열린 `change` 행의 id·기준·경로, 경로 없는 변경의 건수, 필수 검사 이름을 싣는다. 값이 정제된다. 범위 지정 제출만 남았으면 과제를 만들지 않는다. 긴 기준 20행·긴 경로 30개에서 자르는 순서(검사 이름 → 경로 6개 → 결과 3줄 → 경로 건수)를 지키고 고정 문장이 온전하다.
4. **컨트롤러(`tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/finalization.test.ts`와 6번의 파일들).**
   - 진전 없는 턴, 막힘, 전송 실패, 펜스, 잠금 상승 실패가 실행을 닫지 않는다. `runs.active()`가 있고 잠금이 쥐어져 있고 `record.waiting.cause`가 맞다. 알림이 없다.
   - 실행 시작에 알림이 없다.
   - 대기 뒤 사용자 턴이 같은 `runId`로 `verified`까지 간다. `record.turns`는 사용자 턴에 오르지 않는다.
   - 보내기로 한 라운드가 사이에 끼어든 사용자 턴(도구 없음) 뒤에도 간다(기준선이 옮겨지지 않는다).
   - Esc(중단된 턴, 비동기 대기 중 Esc, `PromptDroppedError`)가 `interrupt` 대기로 간다. 라운드도 사실 턴도 재판정도 가지 않는다.
   - **Esc와 배치:** 배치만 되고 시작하지 않은 항목이 Esc 뒤 `revokePending`으로 풀리고 `onRevoked`가 그 호출 id를 받는다. 그 키의 훅이 `CALL_INTERRUPTED`를 받는다. 후속 지시가 잡은 워커 자리가 풀린다. 도는 워커의 예약은 남는다.
   - **Esc 뒤의 기준선:** 워커가 고친 턴을 Esc로 끊고 사용자가 도구 없는 한마디를 하면 라운드가 가지 않는다(프롬프트에서 수치가 흡수된다). 첫 턴을 판정 전에 Esc로 끊어도 기준선이 비지 않는다.
   - `stopByUser`가 턴 중·대기 중·드레인·예약·시작 중·없음 각각에 맞는 결과를 준다.
   - 대기 시간이 `time-limit`을 쓰지 않는다. 워커가 도는 대기는 활성 시간이다.
   - **대기 중 재판정:** `stalled` 대기에서 워커가 끝나면 턴 없이도 라운드가 간다. **워커 둘 가운데 하나만 끝나면 라운드가 가지 않고, 둘째가 끝난 뒤에 한 번 간다.** 워커의 도구 호출(`touchRun`)만으로는 재판정이 돌지 않는다(게이트 계산 0회). 펜스가 풀리면 `job-fence`가 `stalled`로 바뀌거나 라운드가 간다. 밀린 조정 메모가 다음 요청에 실리고 조정 뒤 판정이 진전이다. 재판정이 `wait`로 끝난 뒤에만 사실 전송을 정한다(사실 턴과 라운드가 겹치지 않는다).
   - **닫을 때:** 대기 중 `/storm stop`으로 닫힌 기록에 `waiting`이 없고 열린 멈춤이 `pausedMs`에 들어 있다.
   - **대기 중 예산:** `block-spawns`에서 한도에 닿으면 실행이 열려 있고 다음 턴 끝이 `budget`으로 끝낸다. `stop`이면 그 자리에서 끝난다.
   - **정산 대기:** 게이트가 통과인데 워커가 돌면 `own.ending`·`abort`가 서지 않고 그동안 감독 쓰기와 정산이 거절되지 않는다. 워커가 끝나고 트리가 바뀌어 통과가 깨지면 실행이 살아서 다음 라운드나 대기로 간다. 깨지지 않으면 `verified`로 끝난다.
   - **확정:** 수용된 행의 근거가 사라진 채 게이트가 통과로 보이면 `verified`로 끝나지 않고 행이 다시 열린다. `verified` 기록의 미제외 행은 전부 `accepted`이고 정산 안 된 배정이 열린 채 남지 않는다(닫기 단계가 돈다).
   - 강제 종료의 드레인은 지금과 같다.
   - **리뷰 라운드:** 행이 `reviewable`인 채 감독이 두 번 멈추면 리뷰 라운드가 두 번 가고 세 번째는 대기다. 리뷰 라운드 뒤 리뷰어의 첫 `task`에 트리 리뷰 과제가 한 번 붙고 둘째 `task`에는 붙지 않는다. 묶음이 있으면 과제 뒤에 붙는다. 리뷰 판정이 오면 `reviewAsks`가 0이 된다.
   - **미뤄 둔 행:** 대기 → `onUserPrompt` → 감독이 새 레인만 진행 → 라운드가 옛 행을 지목하지 않는다. 감독이 옛 행의 레인에 워커를 보내면 전부 풀리고 다음 라운드가 남은 옛 행을 지목한다.
   - **래치(B1):** 대기 중 진전 없는 사용자 턴 N번 → 사실 전송 많아야 1건. 사실 턴이 끝난 뒤 재전송 0건. 계획만 세우고 멈춘 첫 턴 → 0건. **Esc 뒤 워커 정산 → 다음 사용자 턴의 요청에 붙임.** **라운드 전송 실패 → `briefed`와 기준선이 되돌아가고 다음 턴에 붙임.** 보낸 사실 블록이 요청에 실리지 않은 채 다음 턴이 오면 붙임이 가고 `factsOut`이 지워진다. `factsOut`이 있는 동안 재판정은 블록을 더 보내지 않는다.
   - **붙임과 블록(M4):** 낡은 블록이 실린 턴에서 첫 요청과 둘째 요청(도구 호출 뒤)의 블록 바이트가 저장본과 같고, 두 요청 모두 같은 붙임이 끝에 있다. 턴이 끝난 뒤의 다음 턴에는 붙임이 없다.
   - **종료 사실:** 보낸 뒤 `#closingFacts`가 비어 다음 턴에 다시 붙지 않는다. 보내기 전에 새 실행이 시작하면 버려진다. 실행이 닫힌 뒤에도 타이머가 살아 있어 1건이 간다.
   - **숨긴 통로:** TUI 문맥에서 라운드·조정·수동 인계가 `sendMessage`(`display: false`, `triggerTurn: true`)로 가고 `sendUserMessage`가 불리지 않는다. RPC 문맥과 `sendMessage`가 없는 대역에서는 `sendUserMessage`로 간다. 숨긴 전송 뒤 `agent_start`가 없으면 감시 타이머가 `send-failed` 대기를 만들고 기준선·`briefed`가 되돌아가며 다음 라운드는 보이는 경로로 간다. 수동 인계의 숨긴 글에 결정 질문 규약이 실린다.
   - 보류: 계획 모드나 입력창 초안이 있으면 사실을 보내지 않고, 사용자 턴이 먼저 열리면 `factsForDirector()`가 한 번 주고 그 뒤에는 주지 않는다.
   - 종료: 깨끗한 `verified`와 예산 초과는 전송 0건. `round-limit`·`unreviewed`는 1건이고 그때 실행은 이미 닫혀 있다. `ui.record`가 불리지 않는다.
   - **재결속:** 필수 검사가 있는 팀에서 설정을 다시 승인한 뒤 사용자 프롬프트 → 해시가 바뀌고 `configHistory`에 이전 해시가 남고 검사가 새 설정으로 돈다. 다시 묶기 전의 리뷰 통과 판정으로는 `verified`가 되지 않는다. **다시 묶기 전에 열려 있던 P0 지적은 새 리뷰가 닫을 때까지 게이트에 남는다.** 리뷰로 수용된 행이 `reviewable`로 내려간다. 정의가 같은 잡의 영수증은 남고 정의가 바뀐 잡의 레인은 다시 열린다. 워커가 돌면 묶지 않고 표지도 서지 않는다. 계획이 새 설정에서 성립하지 않으면 묶지 않고, 진전이 있는 턴 뒤에도 라운드 없이 `config` 대기로 간다. 감독이 계획을 새 설정에 맞게 다시 등록하면 묶이고 표지가 풀린다.
5. **도구·뷰·플로우(`tests/tool.test.ts`, `tests/view.test.ts`, `tests/live-widget.test.ts`, `tests/status-facts.test.ts`, `tests/flows.test.ts`, `tests/extension.test.ts`, `tests/josa-lint.test.ts`).**
   - `{ action: "brief" }`가 스키마에서 거부된다. 열린 실행의 `continue`가 오류 없이 지금 계획을 준다. `runActive`가 없는 호스트는 지금처럼 거절한다. 열린 실행의 `storm run`이 감독용 문구를 주고 그 글에 `/storm`이 없다.
   - 대기 위젯이 한 줄로 접히고, 승인 창이 떠 있을 때(`waiting-user`)는 접히지 않는다.
   - `settledStatusText`의 사유별 줄. 다음 사용자 프롬프트에서 내려간다. 조용한 자동 실행은 줄을 남기지 않는다.
   - `/storm status`가 대기 원인·풀리는 조건·끝내는 법과, 최근 실행의 모든 사유·주의·사용자가 할 일·활성 시간을 보인다.
   - `/storm stop`의 다섯 문구, 메뉴의 "지금 실행 끝내기", 열린 실행에서의 `/storm 이어가`.
   - 종료 직후 `"1"` 입력이 가로채이지 않고 보통 입력으로 간다.
   - 실행이 열린 채 온 턴의 첫 사용자 프롬프트에서만 `auto.request`가 오른다. 같은 턴의 둘째 `before_agent_start`에서는 오르지 않고 도는 `task` 호출이 `turnLost`에 걸리지 않는다.
   - 계획을 적용해도 "이번에 만들 결과" 알림이 없다.
   - `AUTO_INSTRUCTION + DECISION_INSTRUCTION`이 1,300바이트 이하다.
6. **이 변경으로 기대가 바뀌는 다른 시험 파일.** 실행이 `no-progress`나 Esc로 끝난다고 단언하는 파일은 그 동작을 바꾸는 묶음이 고친다(11절). 검색으로 확인한 후보: `follow-up-ledger`(11곳), `job-answer`(8), `orphan-results`(5), `adjust`, `answer-evidence`, `requirements`, `real-run-replay`, `planless-start`, `work-model-v2-replay`, `fc-faults`. 리뷰어의 `task`에 붙는 글을 단언하는 파일: `answer-evidence`, `extension`.

### 10.2 e2e 영향

네 기준으로 `scripts/e2e/` 전체를 훑었다.

- (가) 종료 카드를 기다리거나 읽는다(`closeoutOf`, `stormRecords`, `customMessage(...) === "storm-report"`).
- (나) `storm brief`를 부르거나 `no-progress`를 단언한다.
- (다) 라운드 메시지에 각본 단계를 건다(`after: 'round="…'`, `after: '<storm-run id="'`). 첫 턴이 진전 없이도 라운드를 받는다는 데 기대는지, 사실 턴이나 리뷰 라운드가 생겨 각본 모델의 메인 단계가 밀리는지를 확인해야 한다.
- (라) **중단(`rpc.send({ type: "abort" })`, Esc) 뒤 실행 종료·새 실행·잠금 해제를 기대한다.**

검색으로 잡히지 않는 것이 있다. `finishedRun`만 기다리고 사유를 단언하지 않는 각본은 `no-progress`나 `interrupted`로 끝나던 실행에 기대도 드러나지 않는다. 그래서 `WP0`이 변경 전 코드에서 전체 e2e를 한 번 돌리며 실행마다의 `endReason`을 남기고, 그 결과로 아래 표의 "확인"을 채운다(11절).

| 각본 | 그룹 | (가) | (나) | (다) | (라) | 바꿀 것 |
|---|---|---|---|---|---|---|
| `harness.ts` | 도우미 | `closeoutOf`·`isOneLineCloseout`·`numberedOffers` 등 | `BriefNext`·`runNext` | — | — | 종료 대기 도우미를 `endedRun(files, runId)`(디스크의 최종 기록) 기준으로 바꿈. `waitingRun(files, runId, cause?)`(기록이 `running` + `waiting`이 될 때까지), `factsOf(llm)`(각본 모델이 받은 `<storm-facts>`), `closeoutRecords(frames)`(`details.kind === "closeout"`만) 추가. 옛 카드 도우미는 옛 세션 재생 사례에만 |
| `run.ts` | e2e | 예 | `brief` 2곳(`:925`, `:1163`), `no-progress` 단언(`:742`, `:748`, `:899`, `:903`) | 여러 곳(`:562`–`:839`) | — | 무진전 두 사례를 "실행이 `running` + `waiting`으로 남고, 사용자 프롬프트 뒤 같은 `runId`가 끝난다"로. `round-limit` 사례는 `brief` 없이 종료 사실 턴 1건과 `/storm status`로. 제공 동작 목록에서 `brief` 제거. 심어 둔 옛 `no-progress` 기록(`:1085`)과 재개·목표 누적은 그대로. (다) 확인 |
| `late-async-item.ts` | e2e | — | — | — | **예**(`:55-57`: 중단 뒤 실행 A가 `stopped`, 다음 프롬프트가 실행 B) | 새 규칙으로 다시 쓴다: 중단 뒤 실행 A가 `interrupt` 대기로 남고, 다음 프롬프트가 **같은 실행**에서 돌고, 끊긴 턴이 배치만 해 둔 쓰기 워커는 끝내 시작하지 않는다(파일이 없고, 그 스폰이 있으면 `blocked`·`internal`) |
| `planless-auto.ts` | e2e | 예(`:69`) | — | — | **예**(`:133-155`: 중단 → `stopped` → `storm continue`가 새 실행으로 인계) | 종료 대기를 최종 기록으로. 인계 사례는 중단 대신 `/storm stop`으로 실행을 닫은 뒤 `storm continue`로. 중단 뒤 `storm continue`는 "열려 있는 실행이 이어진다"를 단언하는 사례로 하나 더 |
| `continue.ts` | e2e | 조금 | — | — | —(호스트를 죽인다) | 그대로 통과해야 한다(호스트가 죽어 닫힌 실행의 복구). 종료 기록 0건만 더 확인 |
| `checkpoint-resume.ts` | e2e | 예(`:64`–`:89`) | — | — | — | 카드 단언을 최종 기록과 `/storm status`로. `round-limit` 종료의 사실 턴으로 메인 단계 하나 추가. 재개는 그대로 |
| `auto.ts` | e2e | 예(`:293`, `:557`) | — | 1 | — | 종료 대기를 최종 기록으로. `:557`의 부분 결과 종료는 사실 턴 확인 |
| `read-batch.ts` | e2e | 예(`:58`) | — | — | — | 종료 대기를 최종 기록으로 |
| `same-turn-reopen.ts` | e2e | 예(`:75`) | — | — | — | 같음. 예산 종료는 사실 턴 0건을 단언 |
| `follow-up-ledger.ts` | e2e | 조금 | — | — | — | 종료 대기만 확인 |
| `tui.ts` | e2e-tui | 예 | `brief` 3곳(`:852`, `:936`, `:1045`) | `:1246`, `:1283` | **예**(`:1646-1700`: Esc가 실행을 `interrupted`로 끝내고 카드의 번호로 이어 감) | 깨끗한 실행: 대화창 종료 기록 0건, 상태줄 `직전 실행 ✓ 완료`. 미완료 실행: 감독의 알림이 평문으로 나오고 `"1"`은 보통 입력. Esc 사례: 상태줄 `지시 대기 · 중단됨`, 다음 입력이 같은 `runId`. 번호로 이어 가는 부분은 `/storm stop` 뒤 메뉴의 이어 가기로. 옛 카드가 든 세션 파일을 다시 여는 사례는 고정 픽스처로 유지. (다) 확인 |
| `hub-intervention.ts` | e2e-tui | — | — | — | 확인(`:294`의 Esc는 허브를 닫는 키다) | 그대로일 것으로 본다. 기준 결과로 확인 |
| `director-edit.ts` | e2e-guarantees | — | — | — | **예**(`:344-358`: "중단 직후 실행이 끝났다", "다음 답이 실행을 끝냈다") | 깨끗한 경우: 중단 뒤 턴 끝이 편집 보류를 풀고 실행은 `interrupt` 대기로 남는다(보류가 풀렸는지는 파일과 예약으로 단언). 깨끗하지 않은 경우: 보류가 남고, 다음 완성된 답이 보류를 푼다. 실행 종료 단언은 `/storm stop`으로 닫은 뒤에 |
| `host-facts.ts` | e2e-guarantees | — | — | — | 아니오(`:315` 뒤 `running`을 단언) | 그대로 |
| `implementer-team.ts` | e2e-guarantees | 예(`:133`, `:193`, `:254`, `:302`) | `END_LABEL["no-progress"]` 부재(`:321`) | — | — | 카드 글 단언을 최종 기록과 `/storm status`로. `:193`의 한도 종료는 사실 턴 확인 |
| `wiring-limits.ts` | e2e-guarantees | 예(`:63`) | — | — | — | 종료 대기를 최종 기록으로 |
| `unplanned.ts` | e2e-guarantees | 조금 | — | — | — | 종료 대기만 확인 |
| `acceptance.ts` | qa | 예(`:257`, `:283`) | — | `:1149` | — | 종료 신호를 최종 기록으로. (다) 확인 |
| `admission.ts` | qa | 예(`:287`) | — | — | — | 같음 |
| `decisions.ts` | qa | 예(`:218`) | `brief` 3곳(`:215`, `:311`, `:372`) | — | — | `brief` 단계 제거, "초안이 기록에 남는다" 단언(`:255`) 삭제. 요청마다 결정 질문이 새로 세어지는지 추가 |
| `isolation.ts` | qa | 예(`:141`, `:413`) | 주석과 문구(`:274`) | — | — | 종료 대기를 최종 기록으로 |
| `result-direction.ts` | qa | 예(`:399-408`) | — | — | — | 같음 |
| `rework.ts` | qa | 예(`:145`) | — | 21곳(`:474`–`:899`) | — | 종료 대기를 최종 기록으로. `round="2/4"`에 건 단계가 첫 턴의 진전에 기대는지 확인(`:797`의 재계획, `:474-484`). 리뷰 라운드로 라운드 번호가 밀리는지 확인 |
| `wait-evidence.ts` | qa | 예(`:103`) | — | — | — | 종료 신호를 최종 기록으로 |

나머지 각본은 네 기준에 검색으로 걸리지 않는다. `WP0`의 기준 결과가 `no-progress`·`interrupted`로 끝난 실행을 가진 각본을 더 보이면 그 각본을 그 그룹의 e2e 묶음이 가진다.

**`qa` 그룹은 CI가 돌리지 않는다**(`scripts/e2e/suites.ts:8-9`). 표의 `qa` 일곱 개는 `WP14b`가 `--only`로 직접 돌린다. `qa`의 `integration`·`integration-pin`은 환경 문(`INTEGRATION_REQUIRE_GATES=1`)이 있어 변경과 무관하게 실패할 수 있으므로, 기준 결과와 견주어 판단한다.

**새 e2e 사례.**

1. 대기와 같은 실행 승계(`run.ts`): 계획을 세우고 멈춘 감독 → `<storm-run round="2">`가 가지 않음 → 디스크 기록이 `running` + `waiting` → 사용자 프롬프트 → 같은 `runId`가 `verified`.
2. 사실 턴(`run.ts`): 필수 검사가 실패한 뒤의 대기에서 각본 모델이 `<storm-facts mode="wait">`를 한 번 받는다. 이어진 잡담 프롬프트 둘에서는 받지 않는다. **RPC 프레임에 `storm-facts`가 표시되는 메시지로 나오지 않는다**(`display`가 참인 `message_end`가 없다). **사실 턴의 요청에 실린 시스템 프롬프트가 직전 턴의 것과 같다**(가짜 모델이 받은 요청으로 단언. 스파이크의 결론을 고정한다).
3. `/storm stop`(`run.ts`): 대기 중 명령 → 기록이 `stopped`/`interrupted` → 잠금이 풀려 새 실행이 열린다.
4. Esc(`tui.ts`): 턴 중 Esc → 상태줄 `지시 대기 · 중단됨` → 다음 입력이 같은 `runId`.
5. 계획 모드(`plan-mode.ts`): 계획 모드에서는 사실 턴도 라운드도 열리지 않는다.
6. 리뷰 라운드(`run.ts`): 워커가 고친 뒤 감독이 리뷰어 없이 멈춤 → 리뷰 라운드 → 각본 모델이 리뷰어에게 한 줄짜리 `task`를 보냄 → 리뷰어가 받은 글에 `[storm:review]` 과제가 있다 → `verified`. 감독이 두 번 흘려보내는 변형은 대기와 `리뷰 필요 1`.
7. 최근 요청 우선(`run.ts`): 결과 A가 미충족인 대기 → 무관한 직접 편집을 시키는 프롬프트 → 라운드가 가지 않는다(A가 미뤄져 있다). 새 레인 B를 더하는 프롬프트 → B의 라운드만 가고 A를 지목하지 않는다.
8. 시작 알림(`run.ts`, `tui.ts`): 실행 시작과 계획 적용 때 `storm-report` 프레임이 생기지 않고(RPC), 화면에 "시작합니다" 줄이 없다(TUI). RPC에는 `setStatus` 프레임이 온다.
9. 숨긴 라운드(`tui.ts`): 둘째 라운드가 도는 동안 화면에 `<storm-run` 글이 없고 상태줄에 `라운드 2`가 있다. 각본 모델은 라운드 글을 받는다(다음 단계가 진행된다). 그 턴의 요청에 실린 시스템 프롬프트가 직전 턴의 것과 같다. 수동 `/storm <요청>`의 인계도 화면에 없다. RPC 각본(`run.ts`)에서는 라운드가 지금처럼 사용자 메시지 프레임으로 온다.

### 10.3 일반 회귀 시나리오 (`tests/run-lifecycle-replay.test.ts`, 신설)

1. **막힘 → 설정 수정 → 같은 실행 완주.** 필수 검사가 있는 팀. 감독이 계획을 세웠으나 역할 모델이 승인되지 않아 스폰이 거절되고, 사용자에게 알리고 멈춘다. 라운드 0건, 사실 전송 0건, 대기 진입. 사용자가 팀을 고쳐 승인하고 한마디 한다. 실행이 새 설정에 묶이고 같은 `runId`에서 워커가 돌고, 리뷰가 통과하고, 필수 검사가 새 설정으로 통과해 `verified`로 끝난다. 종료 사실 턴 0건.
2. **리뷰를 빼먹고 멈춤 → Storm이 리뷰를 끌고 감.** 워커가 고쳐 행이 `reviewable`이 된다. 감독이 "수정을 마쳤습니다"라고 하고 멈춘다. 진전이 있으므로 리뷰 라운드가 간다. 감독이 리뷰어에게 `task` 하나를 보내고, 리뷰어는 Storm이 붙인 과제를 받는다. 통과하면 `verified`. **사용자는 아무 말도 하지 않는다.** 변형: 감독이 리뷰 라운드를 두 번 흘려보내면 세 번째는 가지 않고 대기다. 상태줄은 `리뷰 필요 1`이고, 사실 턴이 한 번 가서 감독이 "리뷰 전이라 수용되지 않았다"고 말한다. 그 뒤의 잡담에는 다시 가지 않는다.
3. **깨끗한 완주.** 구현 → 리뷰 라운드 → 리뷰 통과 → `verified`. 사실 턴 0건, 대화창에 시작 알림도 종료 기록도 0건, 상태줄 `직전 실행 ✓ 완료 · 결과 1/1 · 리뷰 통과`.
4. **한도와 리뷰 없는 종료.** `round-limit` 종료는 실행이 닫힌 뒤 사실 턴 1건. `budget` 종료는 0건. `round-limit`인데 예산도 넘긴 실행은 0건. `quick` 단독 변경의 `unreviewed` 종료와 워커가 자기 체크아웃만 바꾼 `no-declared-results` 종료는 1건.
5. **대기 중 잡담.** 대기 중 사용자가 도구가 필요 없는 질문을 세 번 한다. 실행은 같은 `runId`로 남고 라운드도 사실 전송도 0건이다.
6. **Esc.** 워커가 도는 턴에서 Esc. 실행은 `interrupt` 대기. 워커가 끝나 행이 `reviewable`이 된다. Storm이 여는 턴은 없다. 사용자가 한마디 하면 그 턴의 요청에 사실이 붙고 같은 `runId`가 이어진다. 그 턴이 도구 없이 끝나면 라운드는 가지 않는다(워커의 결과는 프롬프트에서 기준선에 흡수됐고 행은 미뤄 둔 채다). 사용자가 "리뷰까지 마저 해"라고 하면 감독이 리뷰어를 보내는 순간 풀린다.
7. **Esc와 시작하지 않은 배치.** 감독이 워커 둘을 배치했고 하나는 돌고 하나는 자리를 기다린다. Esc. 도는 워커는 끝까지 돌아 정산된다. 기다리던 워커는 시작하지 않는다. 그 훅이 늦게 와도 거절된다.
8. **정산 대기.** 결과가 모두 수용됐는데 보조 워커가 아직 돈다. 실행은 닫히지 않고 감독 쓰기가 거절되지 않는다. 워커가 끝나면 `verified`로 끝난다. 워커가 수용된 파일을 되돌리면 실행이 살아서 다음 라운드가 간다.
9. **대기 → 무관한 작업 요청 → 라운드·예산.** 결과 A가 미충족인 채 대기한다. 예산은 한도 가까이 쓴 상태다.
   - 사용자가 A와 무관한 파일을 고쳐 달라고 한다. 감독이 직접 고치고 답한다. 편집은 진전이지만 열린 행이 미뤄 둔 A뿐이라 라운드는 0건, 리뷰 재촉도 0건이고 실행은 다시 대기한다. `/storm status`가 "미뤄 둔 결과 1건"을 적는다. 감독의 지출은 실행 누계에 든다.
   - 사용자가 다른 일 B를 시킨다. 감독이 레인 B를 더해 워커를 보낸다. 라운드가 가고 B를 지목한다. A는 미뤄 둔 채라 라운드가 지목하지 않고, 라운드에 "Set aside" 줄이 실린다. B가 수용되면 실행은 A 때문에 `verified`가 되지 못하고 대기한다. 이 라운드들은 `record.turns`에 든다.
   - 사용자가 "A도 마저 해"라고 한다. 감독이 A의 레인에 워커를 보내는 순간 미뤄 둔 것이 풀리고 평소의 라운드가 A를 끝까지 민다.
   - 변형: 무관한 답변 중 지출이 한도에 닿는다. `onExceed: "stop"`이면 그 턴이 중단되고 실행은 `budget`으로 끝난다. 사실 턴 0건, 예산 알림과 상태줄 `직전 실행 ⚠ 예산 초과`.
10. **대기 중 워커 정산(호스트가 깨우지 않음).** `stalled` 대기에서 백그라운드 워커가 끝나 행이 바뀐다. 턴이 열리지 않아도 재판정이 라운드를 보낸다.
11. **옛 기록.** `stopped`/`no-progress` + `closeout` 초안 기록과 Esc로 끝난 `interrupted` 기록을 읽는다. `/storm status`가 지금과 같이 보이고 `/storm` 메뉴가 이어 가기를 낸다.
12. **열린 행 없이 대기 → 고쳐 달라는 말 → 리뷰 라운드.** 행이 전부 수용됐는데 필수 검사가 실패해 대기한다(사실 턴 1건). 사용자가 "고쳐"라고 한다. 감독이 파일을 직접 고친다. 미뤄 둘 행이 없고 편집이 진전이므로 라운드가 간다. 트리가 바뀌어 리뷰만 남았으면 그 라운드가 리뷰 라운드다. 리뷰가 통과하고 검사가 통과하면 `verified`.
13. **워커 둘, 하나만 끝남.** `stalled` 대기에서 백그라운드 워커 둘이 돈다. 하나가 끝난다. 재판정은 살아 있는 작업을 보고 돌아가고 라운드도 사실 턴도 가지 않는다. 둘째가 끝나면 재판정이 한 번 돌아 라운드가 간다.
14. **대기 중 팀 변경과 맞지 않는 계획.** 대기 중 사용자가 레인이 쓰는 역할을 팀에서 빼고 다시 승인한다. 다음 프롬프트에서 재결속이 계획 때문에 실패하고 실행은 `config` 대기다. 감독이 사실을 받고 사용자에게 알린다. 사용자가 "그 역할 없이 해"라고 하면 감독이 계획을 다시 등록하고, 재결속이 성공해 같은 `runId`가 이어진다.
15. **숨긴 라운드의 실패.** TUI 문맥에서 숨긴 라운드를 보냈는데 호스트가 버린다(`agent_start` 없음). 감시 타이머 뒤 `send-failed` 대기, 상태줄 `라운드 전송 실패`. 사용자의 다음 말이 같은 실행을 잇고, 그 뒤의 라운드는 보이는 경로로 간다.

---

## 11. 구현 묶음 분할과 실행 순서

### 11.1 순서와 원칙

```mermaid
flowchart LR
    WP0["WP0 기준 결과 + 호스트 스파이크"] --> WP1["WP1 기록·시간"]
    WP0 --> WP2["WP2 턴 판정 규칙"]
    WP1 --> WP3["WP3 감독에게 가는 글"]
    WP2 --> WP3
    WP1 --> WP4["WP4 표시"]
    WP1 --> WP5["WP5 도구·인계 문구"]
    WP1 --> WP6a["WP6a 컨트롤러 1a: 턴 판정·대기 진입"]
    WP2 --> WP6a
    WP3 --> J["합류 점검"]
    WP4 --> J
    WP5 --> J
    WP6a --> J
    J --> WP6b["WP6b 컨트롤러 1b: 대기 수명"]
    WP6b --> WP7["WP7 컨트롤러 2: 중단·실패 → 대기, 사용자 정지, 배치 회수"]
    WP7 --> WP8["WP8 컨트롤러 3: 종료 확정"]
    WP8 --> WP9["WP9 컨트롤러 4: 리뷰 라운드·최근 요청 우선"]
    WP9 --> WP10["WP10 컨트롤러 5: 사실 전달·카드 제거"]
    WP10 --> WP10b["WP10b 컨트롤러 6: 숨긴 통로"]
    WP10b --> WP11["WP11 설정 재결속(필수)"]
    WP11 --> WP12["WP12 확장 배선"]
    WP12 --> WP13["WP13 e2e 1: 도우미 + e2e 그룹"]
    WP13 --> WP14a["WP14a e2e 2: e2e-tui"]
    WP14a --> WP14b["WP14b e2e 3: guarantees·qa·전체"]
    WP12 --> WP15["WP15 문서·회귀 재생"]
    WP14b --> WP16["WP16 죽은 코드 삭제"]
    WP15 --> WP16
```

- **0단계:** `WP0`. 변경 전 코드의 e2e 기준 결과를 남기고 숨긴 턴의 호스트 동작을 스파이크로 확인한다.
- **1단계(병렬 2):** `WP1` ∥ `WP2`. 소스 파일이 겹치지 않는다(`WP2`는 `rounds.ts`만).
- **2단계(병렬 4):** `WP3` ∥ `WP4` ∥ `WP5` ∥ `WP6a`. 소스·시험 파일이 겹치지 않는다. `WP3`과 `WP6a`는 `WP2`도 기다린다.
- **합류 점검:** 조정자가 네 묶음을 통합 브랜치에 합치고 `npm run check && npm test`를 돌린다. 녹색이어야 3단계를 시작한다. 붉으면 그 파일을 가진 묶음에 되돌린다.
- **3단계(순차):** `WP6b` → `WP7` → `WP8` → `WP9` → `WP10` → `WP10b` → `WP11`. 일곱 다 `controller.ts`와 `controller.test.ts`를 고치므로 병렬이 아니다. **일곱 다 필수다.** `WP10b`는 `WP0`의 스파이크 결과를 받은 뒤 시작한다.
- **4단계:** `WP12`.
- **5단계:** `WP13` → `WP14a` → `WP14b`(도우미를 `WP13`이 먼저 바꾼다). `WP15`는 `WP12` 뒤 e2e 묶음들과 병렬(파일이 겹치지 않는다).
- **6단계:** `WP16`.

묶음은 20개다.

원칙.

1. **통합 브랜치에서 한다.** 모든 묶음은 통합 브랜치(`feat/run-lifecycle`)에 쌓는다. 기본 브랜치로의 병합은 `WP14b`와 `WP16` 뒤다. `WP5`가 `brief`를 스키마에서 지운 뒤 e2e 묶음들이 각본을 고칠 때까지 e2e 각본(`run.ts:925`, `tui.ts:852`, `decisions.ts:215`)은 실패한다. 그 구간에 통합 브랜치의 CI e2e 잡 셋(`.github/workflows/ci.yml`의 `e2e`·`e2e-guarantees`·`e2e-tui`)은 붉다. 그 구간에도 `npm run check`와 `npm test`는 묶음마다 녹색이어야 한다.
2. **`npm run check`는 `src`·`tests`·`scripts`·`spikes`를 모두 컴파일한다**(`tsconfig.json:17`). 내보내기를 지우는 묶음은 그것을 쓰는 시험과 각본을 모두 가진다. 그럴 수 없으면 지우지 않고 `WP16`으로 미룬다. 그래서 `WP2`는 옛 `decideRound`를 두고 새 함수를 더하기만 하고, `WP10`은 카드 내보내기만 멈추고 번호 선택 함수를 두고, `WP16`이 쓰는 곳이 없어진 것을 한꺼번에 지운다. **의존성 타입에 더하는 필드는 선택 필드로 둔다**(`RunControllerDeps.pi.sendMessage?`, `onRevoked?`). 필수로 두면 대역을 직접 만드는 시험(`tests/planless-start.test.ts:503` 등)이 컴파일되지 않는다.
3. **깨뜨리는 묶음이 고친다.** 동작이나 표면을 바꾸는 묶음(`WP5`–`WP12`)은 자기 변경으로 붉어지는 단위 시험을 모두 가진다. 완료 확인은 두 줄이다: 가진 파일만 도는 빠른 명령과 전체 단위 시험(`npm test`). 전체가 붉은 채 다음 묶음으로 넘기지 않는다. 목록에 없는 파일이 붉어지면 그 파일도 그 묶음이 고친다. **e2e 묶음(`WP13`·`WP14a`·`WP14b`)도 같다.** 완료 명령의 그룹에 든 각본이 표에 없어도, 기준 결과에서 통과하던 것이 실패하면 그 묶음이 고친다.
4. **기준 결과와 견준다.** e2e의 실패는 `WP0`의 기준 결과에서 이미 실패하던 것과 구분한다. 기준에서 실패하던 각본은 고치지 않고 보고에 적는다.
5. **병렬 묶음은 묶음별 워크트리에서 한다.** 워크트리에는 `node_modules`가 없다. 처음 한 번 `npm ci`를 돌린다. 아래 명령은 그 뒤의 것이다.
6. **e2e는 `npm run e2e:all -- --only <이름> --jobs 1`이나 `--group <그룹>`으로 돈다.** 경로 없는 `bun test`는 쓰지 않는다(`package.json`의 `test`는 `tests --parallel`이다).

### 11.2 묶음 사이의 계약

컨트롤러 묶음이 더하고 `WP12`가 부르는 것.

```ts
type StopOutcome =
	| { kind: "stopped"; runId: string }
	| { kind: "draining"; runId: string; workers: number }
	| { kind: "cancelled-pending"; runId: string }
	| { kind: "cancelled-start" }
	| { kind: "none" };

/** context 훅이 요청에서 찾은, 이 실행의 아직 답하지 않은 사실 블록. */
type SeenFacts = { seq: number; digest: string };

class RunController {
	/** 이 세션의 실행이 대기 중이면 그 상태. 뷰와 플로우가 읽는다. (WP6a) */
	waiting(): RunWaitingState | undefined;
	// 워커 종료 통지는 메서드가 아니다. 모듈 함수 noteWorkerEnd(runId)다(아래 "워커 종료 통지").
	/** context 훅이 awaitingRound가 선 턴의 첫 요청에서 부른다. 숨긴 라운드 메시지를 봤는지 넘긴다. (WP10b, 배선 WP12) */
	roundSeen(found: boolean): void;
	/** 드레인 중인가(own.ending이 섰다). 도구가 "끝나는 중" 문구를 고르는 데 쓴다. (WP6b) */
	ending(): boolean;
	/** /storm stop과 메뉴. (WP7) */
	stopByUser(ctx: ExtensionContext): Promise<StopOutcome>;
	/** 승인된 리뷰어의 task·후속 지시에 붙일 글: 이번 라운드의 트리 리뷰 과제(한 번)와 다음 묶음. takeAnswerReviewBatch를 대신한다. callId는 실패 때 되돌리는 데 쓴다. (WP9) */
	takeReviewAttachment(callId: string): string | undefined;
	/** 과제를 붙인 호출이 실패했다. handed를 되돌린다. (WP9) */
	reviewAttachmentFailed(callId: string): void;
	/** 턴의 첫 일반 프롬프트에서, 실행이 열려 있을 때. 기준선이 대기에서 확정됐으면 값싼 수치를 다시 읽고 열린 행을 미뤄 둔다(WP9). 설정 재결속(WP11). */
	onUserPrompt(ctx: ExtensionContext): Promise<void>;
	/** context 훅이 요청마다 부른다. seen은 findFacts의 결과다. 붙일 글이 있으면 그 턴이 끝날 때까지 같은 글을 준다. 실행이 닫힌 뒤의 종료 사실도 여기로 온다. (WP10) */
	factsForDirector(seen?: SeenFacts): string | undefined;
	/** 상태줄의 직전 실행. 다음 사용자 프롬프트·실행 시작·세션 전환에서 지운다. 조용한 자동 실행은 두지 않는다. (WP10) */
	settledBrief(sessionId: string): CloseoutBrief | undefined;
	clearSettled(sessionId: string): void;
}

interface RunControllerDeps {
	pi: {
		sendUserMessage: ExtensionAPI["sendUserMessage"];
		/** 선택 필드. 없으면 사실 턴을 열지 않고(붙임만 쓴다) 라운드는 보이는 경로로 간다. WP10이 더하고 extension.ts 생성부 한 줄과 tests/fake-session.ts를 고친다. */
		sendMessage?: ExtensionAPI["sendMessage"];
	};
	/** Esc가 회수한 배치. 확장이 호출 id마다 releaseFailedCall을 부른다. WP7이 더하고 extension.ts 생성부 한 줄을 고친다. */
	onRevoked?: (runId: string, revoked: { callIds: string[]; handles: string[] }) => void;
	/** 수동 실행의 숨긴 인계 끝에 실을 결정 질문 규약(DECISION_INSTRUCTION의 본문). WP10b가 더하고 extension.ts 생성부 한 줄을 고친다. */
	handoffContract?: () => string;
}

/** 모듈 함수(controller.ts, touchRun 옆). 자식 agent_end에서 확장이 부른다. 실행을 가진 컨트롤러가 sharedMap(workerEndWatchers)에 걸어 둔 재판정을 부른다. 등록이 없으면 아무 일도 하지 않는다. (WP6b, 호출 WP12) */
export function noteWorkerEnd(runId: string): void;

class RunLanes {
	/** 워커가 시작하지 않은 배치와 시작하지 않은 후속 지시 승인을 전부 푼다. 푼 호출 id와 스폰 핸들을 돌려주고 그 키를 기억한다. (WP7) */
	revokePending(running?: ReadonlySet<string>): { callIds: string[]; handles: string[] };
	/** 이 스폰 키가 Esc로 회수됐는가. 스폰 훅이 CALL_INTERRUPTED를 고르는 데 쓴다. (WP7) */
	wasRevoked(spawnKey: string): boolean;
}

interface StatusView {
	/** 뷰 전용. Storm이 보낸 라운드가 도는 동안의 라운드 번호. (타입 WP1, 문구 WP4, 값 WP6b) */
	runRound?: number;
	/** 뷰 전용. 미뤄 둔 행의 수. (타입 WP1, 문구 WP4, 값 WP9) */
	setAside?: number;
	/** 뷰 전용. 정산 대기 중인 워커 수와 시작 시각. (타입 WP1, 문구 WP4, 값 WP8) */
	settling?: { workers: number; since: string };
}
```

- 사실 전달은 지문과 "요청에 실린 것을 봤다"로 정한다. 턴을 식별하는 통지도, 감독이 답한 뒤의 스냅샷도, 메시지를 고치는 일도 없다.
- `WP2`의 순수 함수: `decideTurn`, `turnProgressed`, `reviewDue`, `gateCounts`, `causeSentence`, `ZERO_BASELINE`, `REVIEW_ASK_MAX`, `buildRoundMessage`의 `official`·`review`·`setAside` 입력, `nextRemedy`의 `"set-aside"`.
- `WP3`의 순수 함수: `factsDigest`, `openingBriefing(cause, digest, briefed, factsOut): boolean`, `closeoutBriefing(record, brief, { deliverable, quiet }): 0 | 1`, `buildStormFacts`, `officialLine`, `findFacts(messages, runId): SeenFacts | undefined`, `buildReviewBrief`. `buildReviewBrief`는 `WP2`의 `causeSentence(gate)`로 `Why:` 줄을 만든다.
- **확장 생성부를 건드리는 컨트롤러 묶음은 셋이다**(`WP7`·`WP10`·`WP10b`. 각각 `new RunController({ … })`의 한 줄). 순차라 겹치지 않는다. 그 밖의 `extension.ts`는 `WP12`의 것이다.
- **워커 종료 통지.** 자식 세션의 확장 인스턴스는 자기 `runs`로 실행을 가진 컨트롤러에 닿지 못한다(`extension.ts:1775`, `:5890-5893`). 그래서 `noteLaneAgentEnd`·`touchRun`과 같이 실행 id로 찾는 모듈 함수로 한다. `sharedMap` 등록은 `#begin`이 걸고 `#finalize`가 푼다. 다른 스레드의 자식과 호스트 비동기 잡은 이 통지를 내지 못하므로, 살아 있는 작업이 있는 대기는 `drainPollMs`마다 `#hasLiveWork`만 다시 본다(4.5절).

---

### WP0: 기준 결과와 호스트 스파이크

> - **바꿀 심볼**: `StormFiles.finishedRun`과 스위트 종료 때의 기록(`scripts/e2e/harness.ts`): 각 스위트 작업 폴더에 실행마다 `{ runId, status, endReason, turns }` 한 줄. 스파이크 `spikes/run-lifecycle/hidden-turn.ts`(신설)
> - **만지면 안 되는 것**: `src/*`, 각본의 단언, `scripts/e2e/suites.ts`
> - **선행 묶음**: 없음
> - **완료 확인 명령**: `npm ci && npm run check && npm run e2e:all && node_modules/.bin/bun spikes/run-lifecycle/hidden-turn.ts`(e2e가 실패해도 고치지 않는다. 결과를 표로 남긴다)

- **소유 파일·심볼**: `scripts/e2e/harness.ts`의 기록 한 곳, `spikes/run-lifecycle/hidden-turn.ts`.
- **산출물 1: 기준 표.** 스위트별 통과·실패와 걸린 시간, 그리고 아래 실행을 가진 스위트의 목록. 10.2절 표의 "확인"과 빠진 각본을 이 표로 채운다.
  - `no-progress`나 `interrupted`로 끝난 실행.
  - **`turns >= 2`인 채 `unreviewed`나 `no-declared-results`로 끝난 실행.** 지금은 계획 없는 실행이 두 번 조용하면 이 사유로 끝난다(`rounds.ts:761`). 새 규칙에서는 대기로 남으므로, 이 사유로 끝나기를 기다리는 각본이 걸린다.
- **산출물 2: 스파이크 결과.** e2e 도우미의 RPC 세션과 가짜 모델로 작은 확장을 띄워 6.5절의 물음을 진짜 호스트에서 확인하고 표로 남긴다.
  1. 유휴에서 보낸 `display: false` + `nextTurn` + `triggerTurn` 메시지가 턴을 여는가.
  2. **그 턴의 요청에 실린 시스템 프롬프트가 직전 준비된 턴의 것과 같은가**(`before_agent_start`가 덧붙인 블록이 남아 있는가). 턴 사이에 `setActiveTools`로 도구 목록을 바꾼 경우에도 같은가.
  3. 가짜 모델이 그 메시지의 글을 마지막 사용자 차례로 받는가.
  4. 그 메시지가 표시되는 프레임으로 나오지 않는가. 세션 기록에는 남는가.
  5. `before_agent_start`가 유휴 경로에서는 오지 않고, 스트리밍 중에 보낸 경우에는 그 글을 프롬프트로 받는가.
  6. 저장되지 않는 `developer` 메시지를 요청 끝에 붙인 연속 두 요청에서 둘째 요청의 캐시 읽기 토큰이 첫 요청의 접두를 읽는가(붙임을 턴 동안 요청마다 붙이는 5.3절 (2)의 비용. 캐시 지점이 마지막 메시지에 놓이면 그 턴에 한해 읽지 못한다).
- **결과의 쓰임.** 2번이 참이면 `WP10b`가 `HIDDEN_ROUNDS = true`로 간다. 거짓이면 조정자가 사용자에게 올리고 `WP10b`는 상태줄 조각만 한다(6.5절). 3번이 거짓이면 `WP14a`와 `WP14b`가 TUI 각본의 단계 조건을 바꾼다. 6번이 "읽지 못한다"면 `WP10`이 붙임을 턴의 첫 요청과 블록이 낡은 요청에만 붙이는 쪽으로 줄일지 조정자가 정한다(붙임이 가는 턴은 Esc 뒤와 전송 실패 뒤로 드물다).
- **추가할 시험**: 없음.
- **완료 확인 명령**: `npm ci && npm run check && npm run e2e:all && node_modules/.bin/bun spikes/run-lifecycle/hidden-turn.ts`

---

### WP1: 기록·시간 기초

> - **바꿀 심볼**: `WaitCause`·`RunWaitingState`·`RunRecord`·`CloseoutBrief`(`src/types.ts`); `readRun`·`normalizeRun`(`src/runtime/run.ts`); `stopDeadRuns`(`src/runtime/janitor.ts`); `activeMs`·`goalTotals`(`src/runtime/goal.ts`); `minutesOf`·`closeoutBrief`(`clean`, `activeMs`)·`runReasonLabel`·`scrub`·`clipBytes`(`src/runtime/closeout.ts`); `closeoutDuration`(`src/view/closeout.ts`)
> - **만지면 안 되는 것**: `isRunRecord`의 여섯 필드 확인, `END_LABEL`·`END_STATUS`의 `no-progress` 항목, `closeoutBrief`의 `tier`(옛 카드 렌더링이 쓴다), `src/runtime/controller.ts`, `src/runtime/rounds.ts`, `src/extension.ts`
> - **선행 묶음**: `WP0`(`WP2`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/host-ended.test.ts tests/goal.test.ts tests/state.test.ts tests/closeout.test.ts tests/closeout-view.test.ts && npm test`

- **소유 파일·심볼**
  - `src/types.ts`: `WaitCause`, `RunWaitingState` 신설. `RunRecord`에 `waiting?`·`pausedMs?`·`configHistory?`, `CloseoutBrief`에 `activeMs?`·`clean?`, `StatusView`에 뷰 전용 `runRound?`·`setAside?`·`settling?` 추가(더하기만 한다. 11.2절).
  - `src/runtime/run.ts`: `normalizeRun` 신설, `readRun`이 부른다(7.2절).
  - `src/runtime/janitor.ts`: `stopDeadRuns`가 `waiting`을 빼고 열린 멈춤을 닫는다.
  - `src/runtime/goal.ts`: `activeMs(run, now?)`(7.3절의 끝 시각 규칙). `goalTotals`의 진행 중 분기가 이 함수를 쓴다.
  - `src/runtime/closeout.ts`: `minutesOf`가 `activeMs`를 쓴다. `closeoutBrief`가 `activeMs`와 `clean`(5.3절의 술어)을 채운다. `runReasonLabel`이 `no-declared-results` + 전부 제외에 `ALL_EXCLUDED_VERDICT`를 낸다. `scrub`·`clipBytes`를 내보낸다.
  - `src/view/closeout.ts`: `closeoutDuration`에 셋째 인자 `pausedMs = 0`. `renderCloseout`이 `brief.activeMs`를 쓴다.
- **소유 시험 파일**: `tests/host-ended.test.ts`, `tests/goal.test.ts`, `tests/state.test.ts`, `tests/closeout.test.ts`, `tests/closeout-view.test.ts`
- **추가할 시험**: 10.1절 2번 전부.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/host-ended.test.ts tests/goal.test.ts tests/state.test.ts tests/closeout.test.ts tests/closeout-view.test.ts && npm test`

---

### WP2: 턴 판정 규칙

> - **바꿀 심볼**: `TurnBaseline`·`ZERO_BASELINE`·`TurnWaitCause`·`TurnDecision`·`turnProgressed`·`reviewDue`·`REVIEW_ASK_MAX`·`decideTurn`·`gateCounts`·`causeSentence`(신설), `ResultRemedy`의 `"set-aside"`와 `REMEDY_ORDER`·`nextRemedy`, `buildRoundMessage`의 `official`·`review`·`setAside` 입력(`src/runtime/rounds.ts`)
> - **만지면 안 되는 것**: 옛 `decideRound`·`RoundProgress`·`RoundDecision`·`NO_PROGRESS_ROUNDS`·`ROUND_STALLED`(컨트롤러와 다른 시험이 아직 쓴다. `WP16`이 지운다), `reviewGate`의 판정, `END_LABEL`·`END_STATUS`, `rounds.ts` 밖의 모든 소스
> - **선행 묶음**: `WP0`(`WP1`과 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/turn-decision.test.ts tests/rounds.test.ts tests/model-texts.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/rounds.ts`
    - 4.1·4.2·4.3절의 `decideTurn`, `turnProgressed`, `reviewDue(gate, since, reviewerUsable)`. `TurnWaitCause = "stalled" | "blocked"`(순수 규칙이 내는 것만. `types.ts`의 `WaitCause`에 들어맞는 부분 집합이라 `WP1`을 기다리지 않는다. `config`는 컨트롤러가 덮어쓴다).
    - `TurnDecision = { action: "end"; reason } | { action: "continue"; gate; round; maxRounds?; review?: true } | { action: "wait"; gate; cause }`.
    - `decideTurn`의 입력은 `decideRound`에서 `aborted`·`progressSince`·`stalled`를 빼고 `since: TurnBaseline`, `now: { edits; ledger?; counts }`, `allExcluded?`, `adjusted?`, `reviewerUsable?`, `reviewAsks?`를 더한 것이고 `elapsedMs`는 활성 시간이다. 입력을 바꾸지 않는다(같은 입력에 같은 답).
    - `gateCounts(agents, config): { changes; reviews; requests }`. 게이트가 지금 세는 것을 같은 코드로 내보낸다(게이트가 이 함수를 쓴다). 트리를 읽지 않는다. **`turnProgressed`는 `gate.changes`·`gate.reviews`·`gate.requests`가 아니라 `now.counts`를 `since`와 견준다.** 결과 게이트는 바탕이 `none`·`passed`면 그 수치를 0으로 채우기 때문이다(`:464`. 게이트의 그 동작은 바꾸지 않는다).
    - `causeSentence(gate): string`. 지금 파일 안에서만 쓰는 `CAUSE` 표의 문장을 돌려준다. `WP3`의 리뷰 과제가 쓴다.
    - `CoverageResult`에 선택 표지 `setAside?: true`. `nextRemedy`가 그 행에 `"set-aside"`를 내고 `REMEDY_ORDER`의 맨 뒤다. 그 행의 다음 행동이 `blocked`이면 표지를 무시한다. 표지가 없으면 지금과 같은 결과다.
    - `buildRoundMessage`의 선택 입력: `official?: string`(원인 줄 뒤), `review?: { reviewer; brief?; batches? }`(4.3절 (나)의 지시와 과제, 문구는 9.2절), `setAside?: readonly string[]`(미뤄 둔 행 줄). 입력이 없으면 지금과 같은 글이다.
- **소유 시험 파일**: `tests/turn-decision.test.ts`(신설). `tests/rounds.test.ts`와 `tests/model-texts.test.ts`는 고치지 않고 녹색인지만 본다.
- **추가할 시험**: 10.1절 1번 전부.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/turn-decision.test.ts tests/rounds.test.ts tests/model-texts.test.ts && npm test`

---

### WP3: 감독에게 가는 글 (공식 사실, 리뷰 과제)

> - **바꿀 심볼**: `FACTS_TYPE`·`FACTS_TAG`·`FACTS_MAX_BYTES`·`factsDigest`·`openingBriefing`·`closeoutBriefing`·`buildStormFacts`·`officialLine`·`findFacts`(`src/runtime/briefing.ts`, 신설); `REVIEW_BRIEF_MAX_BYTES`·`buildReviewBrief`(`src/runtime/review-brief.ts`, 신설)
> - **만지면 안 되는 것**: `src/runtime/closeout.ts`(읽기만: `closeoutBrief`, `scrub`, `clipBytes`), `src/runtime/rounds.ts`(읽기만: `causeSentence`), `src/runtime/result-facts.ts`, `src/runtime/answer-review.ts`, `src/runtime/controller.ts`, `src/extension.ts`
> - **선행 묶음**: `WP1`, `WP2`(`WP4`·`WP5`·`WP6a`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/briefing.test.ts tests/review-brief.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/briefing.ts`(신설): 5.2·5.3·5.5절. 시계도 I/O도 컨트롤러 상태도 읽지 않는다. `factsDigest(run, { gate?, cause?, reviewCapped? })`, `openingBriefing`, `closeoutBriefing`, `buildStormFacts({ run, mode, seq, digest, cause?, notices?, supersedes? })`(`supersedes`는 붙임이 대신하는 블록의 `seq`), `officialLine(run)`, `findFacts(messages, runId)`(읽기만 한다. 메시지를 고치지 않는다).
  - `src/runtime/review-brief.ts`(신설): 4.3절 (나)의 `buildReviewBrief({ runId, gate, rows, lanes, unknownChanges, requiredChecks })`. 구역별 한도와 자르는 순서를 지킨다. 트리 판정이 풀 것이 없으면 `undefined`.
- **소유 시험 파일**: `tests/briefing.test.ts`, `tests/review-brief.test.ts`(둘 다 신설)
- **추가할 시험**: 10.1절 3번 전부.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/briefing.test.ts tests/review-brief.test.ts && npm test`

---

### WP4: 표시

> - **바꿀 심볼**: `WAITING_APPEARANCE`·`waitingOf`(`src/view/appearance.ts`); `LiveRunWidget`의 대기 접기(`src/view/live.ts`); `settledStatusText`(`src/view/closeout.ts`); `renderStatus`·`lastRunLines`·`settledDetailLines`와 대기 줄(`src/view/render.ts`)
> - **만지면 안 되는 것**: `RunPhase`의 값 목록과 `RUN_APPEARANCE`(스테이지·레인 효과가 쓴다), `renderCloseout`·`readCloseoutRecord`의 출력, `src/extension.ts`, `src/flows.ts`, `src/runtime/*`
> - **선행 묶음**: `WP1`(`WP3`·`WP5`·`WP6a`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/view.test.ts tests/live-widget.test.ts tests/status-facts.test.ts tests/unplanned-surfaces.test.ts tests/josa-lint.test.ts && npm test`

- **소유 파일·심볼**
  - `src/view/appearance.ts`: `WAITING_APPEARANCE = { label: "지시 대기", tone: "warning", motion: false }`, `waitingOf(run, phase)`(`run.waiting`이 있고 phase가 `between-rounds`일 때 참), 대기 원인 조각의 문구(6.1절), `리뷰 필요 N`, 라운드 조각 `라운드 N`(`StatusView.runRound`). 이름에 "parked"를 쓰지 않는다(컨트롤러의 미뤄 둔 행과 다른 것이다).
  - `src/view/live.ts`: `waitingOf`가 참이면 한 줄로 접고 타임라인을 버리지 않는다. 워커가 도는 대기는 지금 위젯에 `지시 대기` 조각만 더한다.
  - `src/view/closeout.ts`: `settledStatusText(brief): { text; tone }`(6.1절의 줄들). `WP1`이 같은 파일의 `closeoutDuration`을 고친 뒤라 순차다.
  - `src/view/render.ts`: 지금 실행의 대기 줄(6.2절: 원인, 풀리는 조건, 미뤄 둔 결과 `StatusView.setAside`, 정산 대기 `StatusView.settling`, `config` 대기의 길). 최근 실행에 `closeoutBrief`의 공식 줄, 활성·대기 시간, `- 주의:`, `- 사용자가 할 일:`, 이어 가기 안내(6.3절).
  - 뷰 전용 값 셋은 `WP1`의 타입만 읽는다. 값은 뒤의 컨트롤러 묶음이 채우므로 이 묶음의 시험은 값을 직접 넣어 문구를 단언한다.
- **소유 시험 파일**: `tests/view.test.ts`, `tests/live-widget.test.ts`, `tests/status-facts.test.ts`, `tests/unplanned-surfaces.test.ts`. `settledStatusText`의 시험은 `tests/view.test.ts`에 둔다(`tests/closeout-view.test.ts`는 `WP1`의 것이다).
- **추가할 시험**: 10.1절 5번의 뷰 항목. 라운드 조각, 미뤄 둔 결과 줄, 정산 대기 줄.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/view.test.ts tests/live-widget.test.ts tests/status-facts.test.ts tests/unplanned-surfaces.test.ts tests/josa-lint.test.ts && npm test`

---

### WP5: 도구와 인계 문구

> - **바꿀 심볼**: `ACTIONS`·`DESCRIPTION`·`stormParams`·`continueRun`·`CONTINUE_ACTIVE`, `case "brief"` 삭제, 열린 실행의 `run` 응답(`src/tool/storm-tool.ts`); `StormRuntimeHost.submitCloseout` 삭제(`src/tool/host.ts`); `toolHost`의 `submitCloseout` 한 줄 삭제(`src/extension.ts:2410`); `StormToolAction`·`StormToolParams.brief`(`src/types.ts`); `buildHandoff`(`src/runtime/run.ts`)
> - **만지면 안 되는 것**: `RunController.submitCloseout`과 `parseCloseout`(컨트롤러 시험이 아직 쓴다. `WP10`·`WP16`이 지운다), `plan`·`execute`·`candidates`·`integrate` 동작, `src/extension.ts`의 그 한 줄 밖, `scripts/e2e/*`(단계가 `Record<string, unknown>`이라 컴파일이 깨지지 않는다. e2e 묶음들이 고친다. 그때까지 e2e가 붉은 것은 원칙 1)
> - **선행 묶음**: `WP1`(`WP3`·`WP4`·`WP6a`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/tool.test.ts tests/run-text.test.ts tests/runtime.test.ts tests/model-texts.test.ts tests/josa-lint.test.ts && npm test`

- **소유 파일·심볼**
  - `src/tool/storm-tool.ts`: 5.7절의 삭제. `DESCRIPTION`의 `continue` 줄(9.2절). `continueRun`이 **`CONTINUE_MANUAL` 확인보다 먼저** 열린 실행을 본다: `runEnding?.() === true`이면 "끝나는 중" 문구, `runActive?.() === true`이면 오류 없는 안내와 지금 계획. `runActive`가 `undefined`인 호스트는 지금처럼 거절한다. `run` 동작이 열린 실행에서 감독용 문구를 준다(`runActive?.() === true`이면 `requestRun`을 부르지 않는다. 끝나는 중이면 "끝나는 중" 문구).
  - `src/tool/host.ts`, `src/extension.ts:2410`: `submitCloseout` 면과 배선 삭제. 선택적 `activeRunId?(): string | undefined`와 `runEnding?(): boolean`을 더한다. `activeRunId`는 이 묶음이 배선하고, `runEnding`은 `RunController.ending()`이 생기는 `WP6b` 뒤에 `WP12`가 배선한다(그때까지 `undefined`라 "끝나는 중" 문구는 나가지 않는다).
  - `src/types.ts`: `StormToolAction`에서 `"brief"`, `StormToolParams`에서 `brief` 삭제.
  - `src/runtime/run.ts`: `buildHandoff`의 `storm brief` 줄 삭제, 대기 안내 한 줄 추가(9.2절).
- **소유 시험 파일**: `tests/tool.test.ts`, `tests/fake-host.ts`, `tests/run-text.test.ts`, `tests/runtime.test.ts`, `tests/model-texts.test.ts`(인계 문구 부분)
- **추가할 시험**: 10.1절 5번의 도구 항목. 인계에 `storm brief`가 없고 대기 안내가 있다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/tool.test.ts tests/run-text.test.ts tests/runtime.test.ts tests/model-texts.test.ts tests/josa-lint.test.ts && npm test`

---

### WP6a: 컨트롤러 1a — 턴 판정 전환과 대기 진입

> - **바꿀 심볼**: `OwnRun`(`waiting`·`lastSeen`·`lastGate`·`edits`·`adjusted`·`checksOnly`), `#begin`(시작 알림 삭제), `onAgentStart`, `#decide`, `#roundDecision`, `#look`, `#sendRound`(기준선 확정과 라운드 알림 삭제), `#enterWaiting`·`#exitWaiting`·`#syncPause`·`#ledgerMark`(신설), `waiting()`(신설), `noteDirectorEdit`, 조정의 `delete own.progress` → `adjusted`(`src/runtime/controller.ts`)
> - **만지면 안 되는 것**: `finish`·`#deferFinalize`·`#finishDeferred`·`#recheckVerified`·`#finalize`(`WP8`), 대기 중 재판정과 밀린 조정(`WP6b`), Esc와 전송 실패의 처리(`WP7`), 리뷰 재촉·미뤄 둔 행·`onUserPrompt`(`WP9`), 카드 내보내기(`WP10`), `src/runtime/rounds.ts`의 옛 `decideRound`, G1–G4의 잠금·예약·예산 코드
> - **선행 묶음**: `WP1`, `WP2`(`WP3`·`WP4`·`WP5`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/follow-up-ledger.test.ts tests/job-answer.test.ts tests/orphan-results.test.ts tests/adjust.test.ts tests/answer-evidence.test.ts tests/requirements.test.ts tests/real-run-replay.test.ts tests/planless-start.test.ts tests/work-model-v2-replay.test.ts tests/fc-faults.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - `#roundDecision`이 `decideTurn`을 부른다. `elapsedMs`는 `activeMs(record, now)`. `allExcluded`·`adjusted`·`now: { edits, ledger, counts }`를 넘긴다(`counts`는 `gateCounts`의 값). 판정 때의 수치를 `own.lastSeen`에, 게이트를 `own.lastGate`에 둔다(증인은 이어받는다).
    - `#ledgerMark(own)`: 4.2절의 행 표지(미제외 행의 `id:state` 가운데 `pending`이 아닌 것 + 끝난 레인).
    - 기준선: 시작 때 `own.progress = own.lastSeen = { ...ZERO_BASELINE, ledger: this.#ledgerMark(own) }`(이어받은 행이 있어도 첫 턴이 진전으로 잡히지 않는다. `#begin`에서 행을 복원한 뒤에 계산한다). `#roundDecision`은 `gateCounts`의 값을 `now.counts`로 넘기고 `lastSeen`에 둔다. `#sendRound`가 `from: "round"`로, `#enterWaiting`이 `from: "wait"`로 확정하고 그때 `own.adjusted`를 지운다. `onAgentStart`는 기준선을 옮기지 않고 `#exitWaiting`만 부른다.
    - `#decide`: `wait` 판정이면 준비된 필수 검사를 한 번 본 뒤(`checksOnly`) `#enterWaiting`. `#look`의 검사만 보기 분기가 `wait`도 다룬다.
    - `#sendRound`: `stalled`를 넘기지 않는다. "N라운드를 시작합니다" 알림을 지운다. `#begin`의 "Storm 실행을 시작합니다" 알림을 지운다(6.4절).
    - `#enterWaiting`·`#exitWaiting`(4.5절)과 `#syncPause`(4.7절. 이 묶음에서는 대기 진입과 턴 시작에서만 부른다). 사실 전달은 아직 없다(대기는 조용하다). `WP10`이 더한다.
    - 조정: `delete own.progress`(`:5226`, `:5318`, 되돌리는 `:5327`)를 `own.adjusted`로 바꾼다. 밀린 메모의 처리는 `WP6b`다(이 묶음에서는 지금처럼 `adjustNotes`에 둔다).
    - `noteDirectorEdit`가 `own.edits`를 올린다.
  - **이 묶음에서 꺼 두는 것.** `decideTurn`에 `reviewAsks: REVIEW_ASK_MAX`(재촉 없음)를 넘기고 `setAside` 표지를 달지 않는다. `onUserPrompt`가 없으므로 대기에서 돌아온 프롬프트의 기준선 흡수도 없다. `WP9`가 셋을 켠다.
  - **`WP7` 전까지의 중간 상태.** `decideTurn`에는 `aborted` 입력이 없다. Esc는 아직 실행을 끝내야 하므로 `#decide`가 `decideTurn` 앞에 `aborted → #stop(own, "interrupted")` 분기를 임시로 둔다. 펜스와 전송 실패는 `WP7`까지 지금 그대로 실행을 끝낸다(그 두 곳의 `no-progress`는 `WP7`이 없앤다). 종료 카드는 아직 나간다(`WP10`).
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/follow-up-ledger.test.ts`, `tests/job-answer.test.ts`, `tests/orphan-results.test.ts`, `tests/adjust.test.ts`, `tests/answer-evidence.test.ts`, `tests/requirements.test.ts`, `tests/real-run-replay.test.ts`, `tests/planless-start.test.ts`, `tests/work-model-v2-replay.test.ts`, `tests/fc-faults.test.ts`(컨트롤러를 모는 사례. 순수 `decideRound` 사례는 `WP16`)
- **추가할 시험**: 10.1절 4번 가운데 무진전·막힘의 대기 진입, 같은 실행 승계, 라운드 수, 활성 시간, 첫 턴 기준선, 끼어든 사용자 턴 뒤의 라운드, 행 표지로 잡히는 진전(행 둘 중 하나만 제출), 시작 알림 없음.
- **기대가 바뀌는 사례를 고치는 법.** 위 파일에서 "두 번 조용하면 `no-progress`로 끝난다"는 사례를 "한 번 조용하면 대기로 남는다"로 고친다. **리뷰만 남은 채 조용한 사례**(행이 `reviewable`이고 리뷰어를 쓸 수 있다)는 `WP9`가 재촉을 켜면 리뷰 라운드로 바뀐다. 그런 사례는 이 묶음에서 대기를 단언하되 사례 이름에 `review nudge off (WP9)`를 적어 둔다. `WP9`가 그 표시를 찾아 고친다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/follow-up-ledger.test.ts tests/job-answer.test.ts tests/orphan-results.test.ts tests/adjust.test.ts tests/answer-evidence.test.ts tests/requirements.test.ts tests/real-run-replay.test.ts tests/planless-start.test.ts tests/work-model-v2-replay.test.ts tests/fc-faults.test.ts && npm test`

---

### WP6b: 컨트롤러 1b — 대기 수명 (재판정, 멈춤, 밀린 조정, 닫기)

> - **바꿀 심볼**: `#recheckWaiting`·`ending()`·모듈 함수 `noteWorkerEnd`·`sharedMap` 등록 `workerEndWatchers`(신설), `#begin`·`#finalize`의 등록·해제 한 줄씩, `#look`의 대기 중 재판정 분기(살아 있는 작업이면 `drainPollMs` 뒤 다시 봄), `#enterWaiting`의 확인 시작, `#syncPause`의 호출 자리(`touchRun` 통지, `finish`), `finish`의 대기 닫기 두 줄, `#sendAdjustNudge`의 밀린 메모, `active()`의 살아 있는 기록(`waiting`, `runRound`)(`src/runtime/controller.ts`)
> - **만지면 안 되는 것**: `finish`의 그 두 줄 밖과 `#deferFinalize`, `#finalize`의 해제 한 줄 밖(`WP8`), `#threshold`의 조건(읽기만. 대기 중 예산은 시험만 더한다), Esc와 전송 실패(`WP7`), `src/extension.ts`(`noteWorkerEnd`를 부르는 한 줄은 `WP12`가 넣는다)
> - **선행 묶음**: 합류 점검(`WP3`–`WP6a`)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/adjust.test.ts tests/run-spend.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - `#recheckWaiting(own, ctx)`(4.5절): 부르는 자리는 정산 완료(`own.settling.delete` 뒤), 워커 종료 통지, 잡 종료(`delete own.jobBatch` 뒤), 펜스 해제, 밀린 조정이다. `touchRun`의 통지에는 걸지 않는다. 원인이 `interrupt`이거나 턴 중이면 걸지 않는다.
    - **워커 종료 통지는 메서드가 아니라 모듈 함수다.** `workerEndWatchers = sharedMap<string, () => void>("storm.controller.workerEndWatchers")`를 `phaseWatchers`(`:276-281`) 옆에 두고, `#begin`이 `phaseWatchers.set`(`:1984`) 옆에서 `() => this.#recheckWaiting(own, own.ctx)`를 걸고, `#finalize`가 `phaseWatchers`를 푸는 자리 옆에서 푼다. `export function noteWorkerEnd(runId)`를 `touchRun`(`:336-339`) 옆에 둔다. 자식 세션의 확장 인스턴스는 실행을 가진 컨트롤러에 닿지 못하므로 `RunController`의 메서드로 만들지 않는다.
    - `#look`의 대기 중 분기: `#hasLiveWork(own)`이면 판정 없이 `#arm(own, ctx, drainPollMs)`로 다시 건다(게이트와 git을 읽지 않는다). 아니면 `#roundDecision`. `continue`면 라운드, `wait`면 원인과 상태줄을 고친다(사실 전송을 정하는 자리는 `WP10`이 여기에 넣는다).
    - `#enterWaiting`: 원인이 `interrupt`가 아니고 `#hasLiveWork(own)`이면 같은 확인을 건다(사건을 내지 않는 다른 스레드의 자식과 호스트 비동기 잡을 위한 것이다).
    - `#syncPause`를 `touchRun` 통지와 `finish`에서도 부른다. `finish`는 드레인 전에 열린 멈춤을 닫고 `record.waiting`을 지운다.
    - 밀린 조정 메모를 `own.notices`로 보내고 `#recheckWaiting`을 건다(4.5절).
    - `active()`가 `waiting`과 `runRound`(`roundInFlight`일 때 `turns + 1`)를 살아 있는 기록과 `StatusView`에 싣는다.
    - `ending()`: `own.ending !== undefined`.
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/adjust.test.ts`, `tests/run-spend.test.ts`(대기 중 예산 사례만 더한다)
- **추가할 시험**: 10.1절 4번의 대기 중 재판정(워커 하나·둘, `touchRun`만으로는 돌지 않음, 펜스 해제는 `WP7` 뒤라 여기서는 정산·잡·조정), 닫을 때의 `waiting`·`pausedMs`, 대기 중 예산 두 갈래, 워커가 도는 대기의 활성 시간. **사건 없는 근원:** 에이전트 목록에서만 `running`으로 보이는 자식(다른 스레드)과 호스트 비동기 잡 스냅샷이 사건 없이 끝나도 재판정이 한 번 돈다. 그 사이의 확인은 게이트를 계산하지 않는다(계산 0회). **모듈 함수:** 다른 `RunController` 인스턴스가 있는 상태에서 `noteWorkerEnd(runId)`를 부르면 실행을 가진 컨트롤러의 재판정이 걸리고, 실행이 끝난 뒤에는 아무 일도 하지 않는다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/adjust.test.ts tests/run-spend.test.ts && npm test`

---

### WP7: 컨트롤러 2 — 중단·전송 실패·펜스·잠금 실패를 대기로, 사용자 정지, 배치 회수

> - **바꿀 심볼**: `#turnSettled`(Esc), `#decide`의 임시 `aborted` 분기 삭제와 펜스 분기, `#sendRound`의 `.catch`(기준선·`adjusted` 되돌림), `#maybeRunChecks`의 잠금 상승 실패, 펜스 해제 뒤 `#recheckWaiting`, `stopByUser`(신설), `refusal`의 문구, `RunControllerDeps.onRevoked`(`src/runtime/controller.ts`); `RunLanes.revokePending`·`wasRevoked`·`CALL_INTERRUPTED`(신설, `src/runtime/lanes.ts`); 경합 거절 문구(`src/runtime/lease.ts`); 컨트롤러 생성부의 `onRevoked` 한 줄(`src/extension.ts`)
> - **만지면 안 되는 것**: `#threshold`의 예산 정지(턴 중 `own.ending = "budget"` 뒤 `ctx.abort()`), `finish`·`#finalize`, 잠금의 획득·상승·해제 논리(문구만 바꾼다), `RunLanes`의 `place`·`admit`·`releaseCall`의 동작, `src/extension.ts`의 그 한 줄 밖(스폰 훅이 `wasRevoked`를 보는 것은 `WP12`)
> - **선행 묶음**: `WP6b`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/lanes.test.ts tests/reservation-lifetime.test.ts tests/extension.test.ts tests/follow-up-ledger.test.ts tests/planless-start.test.ts tests/answer-evidence.test.ts tests/adjust.test.ts tests/job-answer.test.ts tests/lease.test.ts tests/josa-lint.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - `#turnSettled`: `own.ending`이 없고 턴이 끊겼으면 `own.lanes.revokePending(running)` 뒤 `deps.onRevoked?.(runId, revoked)`, 이어서 `#enterWaiting(own, "interrupt")`(4.1절 2번, 4.6절).
    - 펜스 → `job-fence` 대기, 펜스 해제(`:4924-4930`) 뒤 `#recheckWaiting`. 전송 실패 → 기준선·`adjusted`·(뒤에 `WP10`이 더하는) `briefed`를 보내기 전 값으로 되돌리고 `send-failed` 대기(알림 삭제). `promptDropped` → `interrupt` 대기. 잠금 상승 실패 → `skipped`를 적지 않고, 펜스 때문이면(`#upgradeLease`가 `own.jobFence`로 거절, `:7069`) `job-fence` 대기, 아니면 `lease` 대기.
    - `stopByUser(ctx)`(4.6절, `StopOutcome`). `refusal()`의 문구(9.1절).
  - `src/runtime/lanes.ts`: `revokePending`. `releaseCall`이 호출 하나에 하는 일을 호출 id와 무관하게 하고, 푼 호출 id와 핸들을 돌려주고, 푼 스폰 키를 `revokedKeys`에 기억한다. `wasRevoked(spawnKey)`. `CALL_INTERRUPTED` 문구(9.2절). 시작한 워커와 감독 명령의 보류는 건드리지 않는다.
  - `src/extension.ts`: `new RunController({ … })`에 `onRevoked: (runId, revoked) => { for (const callId of revoked.callIds) releaseFailedCall(runId, callId, revoked.handles); }` 한 줄. 후속 지시가 잡은 워커 자리(`followCapacityCalls`)가 여기서 풀린다.
  - `src/runtime/lease.ts`: 경합 거절 두 문구에 한 문장 추가(4.10절).
- **소유 시험 파일**: `tests/controller.test.ts`(잠금 경합 문구를 단언하는 사례 포함), `tests/lifecycle.test.ts`, `tests/lanes.test.ts`, `tests/reservation-lifetime.test.ts`, `tests/extension.test.ts`(Esc로 실행이 끝난다고 단언하는 사례, 회수된 후속 지시의 자리 해제), `tests/follow-up-ledger.test.ts`, `tests/planless-start.test.ts`, `tests/answer-evidence.test.ts`, `tests/adjust.test.ts`, `tests/job-answer.test.ts`, `tests/lease.test.ts`
- **추가할 시험**: 10.1절 4번의 Esc·전송 실패·펜스·잠금 항목, Esc와 배치, Esc 뒤의 기준선(첫 턴의 Esc), `stopByUser`. `revokePending`: 시작하지 않은 배치와 후속 지시 승인이 풀리고 시작한 것은 남는다. 푼 호출 id가 돌아오고 `wasRevoked`가 참이다. 전송 실패 뒤 기준선이 되돌아가 다음 판정이 그 라운드를 다시 보낸다. 실행을 끝내려고 Esc를 쓰던 사례는 `stopByUser`로 바꾼다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/lanes.test.ts tests/reservation-lifetime.test.ts tests/extension.test.ts tests/follow-up-ledger.test.ts tests/planless-start.test.ts tests/answer-evidence.test.ts tests/adjust.test.ts tests/job-answer.test.ts tests/lease.test.ts tests/josa-lint.test.ts && npm test`

---

### WP8: 컨트롤러 3 — 종료 확정과 정산 대기

> - **바꿀 심볼**: `OwnRun.settleEnd`, `#confirmEnd`(신설), `#decide`·`#look`의 종료 분기, `onAgentStart`(`settleEnd` 해제), `finish`·`#finishDeferred`(`drained` 재확인과 대체값 삭제), `#recheckVerified` 삭제, `#finalize`(확정된 `verified`의 전체 재확인 생략, 방어선 삭제), 정산 대기의 표시용 값(`src/runtime/controller.ts`)
> - **만지면 안 되는 것**: 강제·한도 종료의 드레인(`#deferFinalize`, 드레인 경고), `#finalize`의 닫기 단계·잠금 해제 순서·기록 쓰기, `#revokeUnlocatedAccepted`의 내부, 카드 내보내기(`WP10`)
> - **선행 묶음**: `WP7`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/finalization.test.ts tests/lifecycle.test.ts tests/isolation-truth.test.ts tests/p4-truth.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`: 3.4절 전부와 3.5절 6·7번. 게이트 종료는 `#confirmEnd`를 지난다. `#finalize`에 `confirmed` 입력을 더해 확정된 `verified`에서는 전체 재확인만 건너뛰고 닫기 단계는 돌린다. 정산 대기가 30초를 넘으면 `active()`가 `StatusView.settling`(`{ workers, since }`)을 채운다(타입은 `WP1`, 문구는 `WP4`가 이미 넣었다).
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/finalization.test.ts`, `tests/lifecycle.test.ts`
- **추가할 시험**: 10.1절 4번의 정산 대기와 확정. `tests/finalization.test.ts`에서 "드레인 뒤 통과가 깨지면 `no-progress`"와 "전부 제외는 `no-progress`" 사례를 새 규칙으로 고친다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/finalization.test.ts tests/lifecycle.test.ts tests/isolation-truth.test.ts tests/p4-truth.test.ts && npm test`

---

### WP9: 컨트롤러 4 — 리뷰 라운드와 최근 요청 우선

> - **바꿀 심볼**: `OwnRun`(`reviewAsks`·`reviewTask`·`reviewCapped`·`setAside`), `#roundDecision`(`reviewerUsable`·`reviewAsks`), `#coverageResults`(`setAside` 표지), `#sendRound`(리뷰 라운드. `official`·미뤄 둔 행 줄은 `WP10`), `takeReviewAttachment`·`reviewAttachmentFailed`(신설, `takeAnswerReviewBatch`를 감싼다), `onUserPrompt`(신설: 기준선 흡수와 미뤄 두기), 미뤄 둔 행이 풀리는 자리들, `active()`의 `StatusView.setAside`(`src/runtime/controller.ts`); 붙이는 두 호출부(`src/extension.ts:4631`, `:4987`)
> - **만지면 안 되는 것**: `#pendingAnswerPackets`와 묶음의 내용·전달 표지(`answerHandout`), `reviewGate`, 스폰 판정(`decideSpawn`)과 모델 확인, `src/extension.ts`의 그 두 줄 밖, 사실 전달(`WP10`)
> - **선행 묶음**: `WP8`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/answer-evidence.test.ts tests/answer-review.test.ts tests/extension.test.ts tests/adjust.test.ts tests/follow-up-ledger.test.ts tests/job-answer.test.ts tests/orphan-results.test.ts tests/requirements.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - 4.3절: `#roundDecision`이 `reviewerUsable`과 `own.reviewAsks`를 넘긴다(`WP6a`가 꺼 둔 것을 켠다). `#sendRound`가 `decision.review`이면 `buildReviewBrief`로 `own.reviewTask`를 만들고 `buildRoundMessage`의 `review` 입력을 채우고 `reviewAsks`를 올린다. 판정에서 `gate.reviews`가 늘었거나 `reviewDue`가 거짓이면 0으로. 상한에 닿아 대기에 들어가면 `own.reviewCapped`를 세우고 같은 조건에서 지운다(지문 E, `WP10`이 읽는다).
    - `takeReviewAttachment(callId)`: 아직 붙이지 않은 `own.reviewTask`가 있으면 그 글(붙인 호출 id를 기억한다), 이어서 `takeAnswerReviewBatch()`의 글. `reviewAttachmentFailed(callId)`가 그 호출의 `handed`를 되돌린다.
    - 4.2절 4번과 4.11절: `onUserPrompt`가 `own.progress.from === "wait"`이면 `gateCounts`·`own.edits`·`#ledgerMark`로 기준선의 값싼 수치를 다시 읽고(증인은 지운다) 열린 미제외 행을 `own.setAside`에 넣는다. `#coverageResults`가 `setAside` 표지를 단다. 미뤄 둔 행의 시도가 승인될 때, `storm execute`·`storm integrate`가 그 행의 레인을 다룰 때, 트리 관측·리뷰 판정이 그 행을 바꿀 때, 재시도 조정 때 `own.setAside`를 비운다. 제외는 그 행만 뺀다. `active()`가 미뤄 둔 행의 수를 `StatusView.setAside`에 싣는다.
  - `src/extension.ts`: `runs.takeAnswerReviewBatch()` 두 호출을 `runs.takeReviewAttachment(callId)`로.
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/answer-evidence.test.ts`, `tests/answer-review.test.ts`, `tests/extension.test.ts`(리뷰어 `task`에 붙는 글을 단언하는 사례), `tests/adjust.test.ts`, 그리고 `WP6a`가 `review nudge off (WP9)`로 표시해 둔 사례가 있는 `tests/follow-up-ledger.test.ts`, `tests/job-answer.test.ts`, `tests/orphan-results.test.ts`, `tests/requirements.test.ts`
- **추가할 시험**: 10.1절 4번의 리뷰 라운드와 미뤄 둔 행, Esc 뒤의 기준선(워커가 고친 턴을 끊은 뒤의 잡담), 열린 행 없는 대기 뒤의 편집, 과제를 붙인 호출이 실패하면 다음 리뷰어 `task`에 다시 붙는 것. `onUserPrompt`와 `reviewAttachmentFailed`는 이 묶음에서 시험이 직접 부른다(확장의 배선은 `WP12`). `review nudge off (WP9)` 표시가 붙은 사례를 리뷰 라운드 기대로 고치고 표시를 지운다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/answer-evidence.test.ts tests/answer-review.test.ts tests/extension.test.ts tests/adjust.test.ts tests/follow-up-ledger.test.ts tests/job-answer.test.ts tests/orphan-results.test.ts tests/requirements.test.ts && npm test`

---

### WP10: 컨트롤러 5 — 사실 전달과 카드 제거

> - **바꿀 심볼**: `RunControllerDeps.pi.sendMessage?`, `OwnRun`(`briefed`·`briefedBefore`·`factsDue`·`factsOut`·`factsSeq`·`attachCheck`·`attach`; `closeout` 삭제), `#enterWaiting`·`#look`(재판정 뒤의 사실 판정)·`#sendRound`·`#sendAdjustNudge`·`onAgentStart`·`onAgentEnd`의 사실 처리, `factsForDirector`·`settledBrief`·`clearSettled`(신설), `#closingFacts`·`#closingTimer`, `#finalize`(카드·번호 등록 삭제, 종료 사실), `submitCloseout` 삭제(`src/runtime/controller.ts`); 컨트롤러 생성부 한 줄(`src/extension.ts`); `fakeSession`(`tests/fake-session.ts`)
> - **만지면 안 되는 것**: `closeout.ts`의 번호 선택 함수(확장이 아직 쓴다. `WP16`), `closeoutBrief`·`renderCloseout`, `src/extension.ts`의 그 한 줄 밖, `#threshold`, 라운드를 보내는 통로(`WP10b`), 설정 재결속(`WP11`)
> - **선행 묶음**: `WP9`, `WP3`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/finalization.test.ts tests/run-spend.test.ts tests/extension.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - 5.2절의 래치 표: 시작 때 맞춤. `#sendRound`와 조정 알림은 보낼 때 맞추고 실패하면 기준선과 함께 되돌린다(`WP7`이 넣은 되돌림에 `briefed`를 더한다). `officialLine`과 미뤄 둔 행 줄을 라운드에 싣는다. 지문은 `own.lastGate`와 `own.reviewCapped`로 계산한다.
    - 5.3절 (1): `#enterWaiting`이 `openingBriefing`으로 `factsDue`를 정한다. 대기 중 재판정은 `#look`이 판정을 마치고 `wait`일 때만 같은 판정을 한다. `#look`이 보류 문을 지나 사실을 보내고 `factsOut`을 적는다. `sendMessage`가 없으면 턴을 여는 전송을 하지 않는다(붙임만 쓴다).
    - 5.3절 (2): `onAgentStart`가 대기를 벗어날 때 `attachCheck`를 세우고 `factsDue`를 지운다. `factsForDirector(seen)`이 붙일 글을 `own.attach`에 두고 턴 동안 같은 글을 준다. `onAgentEnd`의 마지막이 `own.attach`를 지운다.
    - `#finalize`: `closeoutBrief` → `renderCloseout` → `ui.record`와 `rememberCloseoutReport`·`resetCloseoutChoices` 호출, `resumable` 계산을 지운다. 알림을 먼저 뽑고, 기록과 잠금 해제 뒤 `closeoutBriefing`이 1이면 `#closingFacts`에 두고 `#closingTimer`를 건다(5.4절: 실행과 무관한 타이머, 보내면 지움, 사용자가 먼저 말하면 그 턴에 붙이고 턴 끝에 지움, 새 실행이 시작하면 버림). `settledBrief`용으로 직전 실행의 투영을 둔다(조용한 자동 실행은 두지 않는다).
    - `submitCloseout`과 `own.closeout` 삭제.
  - `src/extension.ts`: `RunController` 생성부의 `pi`에 `sendMessage: pi.sendMessage.bind(pi)`.
  - `tests/fake-session.ts`: `pi.sendMessage` 스텁과 보낸 메시지의 기록.
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/finalization.test.ts`, `tests/run-spend.test.ts`, `tests/extension.test.ts`(종료 때 카드가 나간다고 단언하는 사례), `tests/fake-session.ts`
- **추가할 시험**: 10.1절 4번의 래치(B1)·붙임과 블록(M4)·종료 사실·보류·종료, 리뷰 재촉 상한 뒤의 사실 턴 1건. 카드 기록을 단언하던 사례를 "기록이 없다"와 최종 기록 단언으로 고친다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/finalization.test.ts tests/run-spend.test.ts tests/extension.test.ts && npm test`

---

### WP10b: 컨트롤러 6 — 숨긴 통로 (라운드·조정·인계)

> - **바꿀 심볼**: `HIDDEN_ROUNDS`·`#deliver`·`roundSeen`(신설), `#begin`의 인계 전송(`:2023`), `#sendRound`의 전송(`:6198`), `#sendAdjustNudge`의 전송(`:5451`, `:5462`), 감시 타이머와 `OwnRun.visibleRounds`, `RunControllerDeps.handoffContract?`(`src/runtime/controller.ts`); `findStormRound`(`src/runtime/briefing.ts`, 더하기만); `roundStartMs`(`src/runtime/timings.ts`); 컨트롤러 생성부의 `handoffContract` 한 줄(`src/extension.ts`)
> - **만지면 안 되는 것**: 보내는 글의 내용(`buildHandoff`·`buildRoundMessage`의 출력), 보류 문 `#held`, `awaitingRound`·`roundInFlight`로 라운드를 세는 논리(`roundSeen(false)`가 그 턴의 표지를 지우는 것만 더한다), `STORM_MESSAGE_TAGS`(이미 두 태그가 있다), `src/extension.ts`의 그 한 줄 밖
> - **선행 묶음**: `WP10`, 그리고 `WP0`의 스파이크 결과
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/adjust.test.ts tests/planless-start.test.ts tests/extension.test.ts tests/briefing.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - `#deliver(own, ctx, kind, text)`: 6.5절의 네 조건이 참이면 `sendMessage`(숨김), 아니면 지금의 `sendUserMessage`. `kind`는 `"handoff" | "round" | "adjust"`.
    - 숨긴 전송 뒤 감시 타이머(`roundStartMs`). 유휴가 아니면 다시 걸고, 유휴인데 `agent_start`가 없으면 `WP7`의 전송 실패 경로를 탄다(인계는 `start-failed`). `own.visibleRounds = true`.
    - `roundSeen(found)`(6.5절 "전달은 본 때 확정한다"): `awaitingRound`가 선 채 열린 턴의 첫 요청에서 불린다. `found`면 감시 타이머를 풀고, 아니면 그 턴의 라운드 표지를 지우고(`record.turns`에 넣지 않는다) 전송 실패와 같이 기준선·조정 표지·`briefed`를 되돌린다. 숨긴 전송이 버려진 뒤 10초 안에 사용자가 말한 턴이 라운드로 세어지지 않는다. 숨긴 메시지를 찾는 순수 함수(`findStormRound(messages, runId)`)는 `src/runtime/briefing.ts`에 `findFacts`와 같은 꼴로 더한다.
    - 수동 실행의 숨긴 인계 끝에 `deps.handoffContract?.()`의 글을 싣는다.
  - `src/runtime/timings.ts`: `roundStartMs`(기본 10,000). 시험용 타이밍에도 더한다.
  - `src/extension.ts`: 생성부에 `handoffContract: () => DECISION_INSTRUCTION` 한 줄.
- **스파이크가 "블록이 빠진다"로 나왔으면.** `HIDDEN_ROUNDS = false`로 두고 위 경로는 구현하되 꺼 둔다. 조정자가 사용자에게 올린다. 이 묶음의 시험은 상수를 주입해 두 갈래를 다 돈다.
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`, `tests/adjust.test.ts`, `tests/planless-start.test.ts`, `tests/extension.test.ts`(수동 `/storm` 시작이 사용자 메시지를 보낸다고 단언하는 사례), `tests/briefing.test.ts`(`findStormRound` 사례만 더한다)
- **추가할 시험**: 10.1절 4번의 숨긴 통로 항목. TUI 문맥과 RPC 문맥, `sendMessage` 없는 대역, 감시 타이머의 세 갈래(턴이 열림, 유휴가 아님, 유휴인데 안 열림), 숨긴 라운드가 `record.turns`에 드는 것. 숨긴 전송이 버려진 뒤 감시 타이머 전에 사용자 턴이 열리면(`roundSeen(false)`) 그 턴이 라운드로 세어지지 않고 기준선·`briefed`가 되돌아간다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/adjust.test.ts tests/planless-start.test.ts tests/extension.test.ts tests/briefing.test.ts && npm test`

---

### WP11: 설정 재결속 (필수, 사용자 결정)

> - **바꿀 심볼**: `onUserPrompt`의 재결속 분기, `setPlan` 성공 뒤의 재시도, `#rebind`(신설), `OwnRun`(`reviewFloor`·`rebindFailed`), `#roundDecision`의 `config` 덮어쓰기, 게이트에 넘기는 리뷰 판정의 거름(통과만), `#planLanes`의 잡 영수증 판정(정의 다이제스트), 리뷰 수용 행의 강등, `record.configHistory`(`src/runtime/controller.ts`)
> - **만지면 안 되는 것**: 스폰 판정과 모델 확인(지금도 현재 상태로 본다), 한도(`maxRounds`·`minutes`·`LedgerRun.budget`), 실행 기준선, 이어 가기 경로(`#restoreCheckpoint`의 동작), 열린 P0 지적과 `incorrect` 판정(거르지 않는다), `src/extension.ts`
> - **선행 묶음**: `WP10b`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/checkpoint-import.test.ts tests/job-answer.test.ts tests/resume.test.ts && npm test`

- **소유 파일·심볼**
  - `src/runtime/controller.ts`
    - 4.9절의 다섯 조건과 표의 열두 줄. `#rebind(own, state)`가 한 동기 구간에서 설정·해시·이력·검사 보고·`reviewFloor`·`reviewAsks`를 바꾸고, 계획 적용과 행 재확인(`#revokeUnlocatedAccepted`)은 그 뒤 `await`로 한다. 그 사이 실행이 바뀌었으면 물러난다(`setPlan`이 쓰는 `planRevision` 확인과 같은 꼴).
    - **진행 중인 판정을 물린다.** 타이머가 건 `#look`이 트리를 읽는 동안 재결속하면 옛 설정으로 계산한 판정이 새 해시의 실행에 적용될 수 있다(`#live`는 턴 시작과 라운드 수만 본다, `:5604`). `#rebind`는 걸린 `own.hold`를 풀고 `#live`가 보는 표지(재결속 횟수)를 올려, 재결속 전에 시작한 판정이 `await` 뒤 물러나게 한다.
    - **`onUserPrompt` 안의 순서는 재결속 → 기준선 흡수 → 미뤄 두기다.** 재결속이 `reviewable`로 내린 행은 미뤄 두지 않는다(알림이 "리뷰를 다시 받으세요"라고 하고, 다음 판정이 리뷰 라운드를 보내야 한다).
    - 조건 1–4가 참이고 5번만 거짓이면 `own.rebindFailed = { hash, reason }`. `#roundDecision`이 표지를 보고 `continue`·`wait`를 `wait config`로 바꾼다(4.1절 5번). 재결속 성공이나 해시가 다시 같아지면 지운다.
    - `setPlan`이 성공한 뒤 표지가 서 있으면 재결속을 다시 시도한다.
- **소유 시험 파일**: `tests/controller.test.ts`, `tests/lifecycle.test.ts`
- **추가할 시험**: 10.1절 4번의 재결속 항목 전부. 다시 묶은 뒤 `verified`로 끝난 기록의 `configHash`가 새 해시이고 `configHistory`에 옛 해시가 있다. `config` 대기의 세 갈래(진전이 있어도 라운드 없음, 재계획 뒤 풀림, 팀을 다시 고친 뒤 풀림). 판정이 트리를 읽는 동안 재결속하면 그 판정이 적용되지 않는다. 재결속이 내린 리뷰 수용 행이 같은 프롬프트에서 미뤄지지 않고 다음 판정이 리뷰 라운드다.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/controller.test.ts tests/lifecycle.test.ts tests/checkpoint-import.test.ts tests/job-answer.test.ts tests/resume.test.ts && npm test`

---

### WP12: 확장 배선

> - **바꿀 심볼**: `STORM_MESSAGE_TAGS`, `AUTO_INSTRUCTION`, `SHORTCUTS`, `AutoEntry.turnOpen`·`AutoEntry.turnLive`, `before_agent_start`·`context`·`input` 처리, 메인 `agent_start`의 `turnLive`, 자식 `agent_end`의 `noteWorkerEnd`(모듈 함수 호출), `context` 훅의 `roundSeen`, 스폰 훅의 `wasRevoked` 확인, `tool_execution_end`의 `reviewAttachmentFailed`, `toolHost.runEnding`, `live` 콜백("이번에 만들 결과" 알림 삭제)·`syncSession`·`idleStatusText`, `/storm` 명령의 `stop`(`src/extension.ts`); `FlowEnv.stopRun`·`MENU.stop`·`HUB.stop`·`hubFlow`·`resumeFlow`(`src/flows.ts`)
> - **만지면 안 되는 것**: `src/runtime/controller.ts`(계약은 11.2절), `src/tool/*`, `src/view/*`, 옛 세션용 `registerReportRenderer`, `parseAdjustment`의 조정 입력, `task` 호출 훅의 `turnLost` 판정
> - **선행 묶음**: `WP4`, `WP5`, `WP11`
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts tests/flows.test.ts tests/ui.test.ts tests/tui-host.test.ts tests/auto-policy.test.ts tests/josa-lint.test.ts && npm test`

- **소유 파일·심볼**
  - `src/extension.ts`
    - `STORM_MESSAGE_TAGS`에 `"<storm-facts "`.
    - `before_agent_start`의 **턴의 첫 일반 프롬프트**(`auto.turnOpen`. 턴이 끝날 때 지운다. Storm 태그로 시작하는 글은 일반 프롬프트가 아니다)에서 4.11절 2번의 셋을 나눠 한다.
      - 요청 갱신(`auto.turnStartedAt`·`auto.request`·`decisions.nextRequest`): 실행이 열려 있고 **턴 밖에서 온** 프롬프트일 때만. 메인 `agent_start`(`:5825-5835`)에서 `auto.turnLive`를 세우고 턴 끝에 지운다. Storm이 연 턴(숨긴 라운드, 사실 턴, 보이는 라운드) 중의 조종 입력은 요청을 올리지 않는다.
      - `await runs.onUserPrompt(ctx)`: 실행이 열려 있으면 부른다(턴 안에서 온 것도).
      - `runs.clearSettled(sessionId)`: **실행이 있든 없든** 부른다. 실행이 열려 있을 때만 부르면 직전 실행 줄이 다음 사용자 프롬프트에서 내려가지 않는다.
    - `context` 훅: 요청마다 `findFacts(messages, runs.runId())`의 결과를 `runs.factsForDirector(seen)`에 넘기고, 돌려받은 글을 `developer` 메시지로 덧붙인다(실행이 없을 때의 이른 반환보다 앞에서. 종료 사실이 이 길로 온다). **메시지 배열을 고치지 않는다.** 턴의 첫 요청에서는 `findStormRound`의 결과를 `runs.roundSeen(found)`로 넘긴다(6.5절).
    - 자식 `agent_end`: `touchRun(ledger.runId)`(`:5877`) 옆에서 **모듈 함수** `noteWorkerEnd(ledger.runId)`를 부른다(`controller.ts`에서 가져온다). `runs`의 메서드로 부르지 않는다. 자식 세션의 `runs`는 실행을 갖지 않은 다른 컨트롤러다(`:5890-5893`).
    - 스폰 훅: 자기 키의 배치가 없을 때 `lanes.wasRevoked(spawnKey)`이면 `CALL_INTERRUPTED`로 막는다. 아니면 지금의 상관 거절.
    - `tool_execution_end`: 리뷰 과제를 붙인 `task` 호출이 오류로 끝나면 `runs.reviewAttachmentFailed(callId)`.
    - `toolHost`: `runEnding: () => runs.ending()`.
    - `live` 콜백과 `syncSession`: 실행이 없고 `runs.settledBrief(sessionId)`가 있으면 `settledStatusText`로 상태줄을 그린다. 대기 실행은 `waitingOf`로 그린다. `announcedResultPlan`과 "이번에 만들 결과" 알림(`:1839-1846`)을 지운다.
    - `input`: `takeCloseoutChoice` 분기와 번호로 여는 시작(`startCloseoutResume`, `followUpOf`)을 지운다. 조정 입력은 그대로.
    - `/storm stop`: `revokeWorkerAdmissionsFor({ runId })` 뒤 `runs.stopByUser(ctx)`. 결과별 문구(9.1절). `SHORTCUTS`에 더한다.
    - `AUTO_INSTRUCTION`의 한 구절(9.2절).
  - `src/flows.ts`: `FlowEnv.stopRun?`, `MENU.stop = "지금 실행 끝내기"`, `HUB.stop = "stop"`. `hubFlow`가 실행이 열려 있으면 맨 위에 그 행을 둔다. `resumeFlow`가 열린 실행에서 오류 없이 알린다.
- **소유 시험 파일**: `tests/extension.test.ts`, `tests/flows.test.ts`, `tests/ui.test.ts`, `tests/tui-host.test.ts`, `tests/auto-policy.test.ts`
- **추가할 시험**: 10.1절 5번의 플로우·확장 항목. `context` 훅이 붙임을 턴의 모든 요청에 같은 글로 싣고 메시지를 고치지 않는 것. 회수된 키의 스폰 훅이 `CALL_INTERRUPTED`를 받는 것. 끝나는 중인 실행에서 `storm continue`가 "끝나는 중" 문구를 주는 것. **별도 자식 인스턴스(`tests/extension.test.ts:5338`처럼 따로 띄운 `fakeOmp`)의 `agent_end` 뒤 감독 컨트롤러의 재판정이 도는 것.** Storm이 연 턴 중의 조종 입력에서 `auto.request`가 오르지 않고 도는 `task` 호출이 거절되지 않는 것. 실행이 없는 세션의 첫 일반 프롬프트에서 직전 실행 줄이 내려가는 것.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/extension.test.ts tests/flows.test.ts tests/ui.test.ts tests/tui-host.test.ts tests/auto-policy.test.ts tests/josa-lint.test.ts && npm test`

---

### WP13: e2e 1 — 도우미와 `e2e` 그룹

> - **바꿀 심볼**: `scripts/e2e/harness.ts`의 종료·대기·사실 도우미(`endedRun`, `waitingRun`, `factsOf`, `closeoutRecords`); `scripts/e2e/run.ts`, `late-async-item.ts`, `planless-auto.ts`, `continue.ts`, `checkpoint-resume.ts`, `auto.ts`, `read-batch.ts`, `same-turn-reopen.ts`, `follow-up-ledger.ts`
> - **만지면 안 되는 것**: `src/*`, `scripts/e2e/fake-llm.ts`의 단계 형식, 다른 그룹의 각본, 옛 세션 재생에 쓰는 카드 도우미, `WP0`이 넣은 기록
> - **선행 묶음**: `WP12`
> - **완료 확인 명령**: `npm run check && npm test && npm run e2e:all -- --group e2e`

- **소유 파일**: 위 열 파일. 10.2절 표의 `e2e` 그룹 줄과 새 사례 1·2·3·6·7·8·9(RPC 쪽). `--group e2e`에 든 각본이 표에 없어도 기준 결과에서 통과하던 것이 실패하면 이 묶음이 고친다(원칙 3).
- **추가할 시험**: 대기와 같은 실행 승계, 사실 턴 한 번과 프레임·시스템 프롬프트 단언, `/storm stop`, 리뷰 라운드, 최근 요청 우선, 시작 알림 없음, RPC에서는 라운드가 사용자 메시지 프레임으로 오는 것, 중단 뒤 미시작 배치(`late-async-item`. 늦은 훅의 거절이 `CALL_INTERRUPTED`다).
- **완료 확인 명령**: `npm run check && npm test && npm run e2e:all -- --group e2e`

---

### WP14a: e2e 2 — `e2e-tui`

> - **바꿀 심볼**: `scripts/e2e/tui.ts`, `plan-mode.ts`, `hub-intervention.ts`(필요하면)
> - **만지면 안 되는 것**: `src/*`, `scripts/e2e/harness.ts`(부족한 도우미는 `WP13` 담당에게 요청), `suites.ts`의 그룹 배정, 다른 그룹의 각본
> - **선행 묶음**: `WP13`
> - **완료 확인 명령**: `npm run check && npm run e2e:all -- --group e2e-tui`

- **소유 파일**: 위 세 파일. 10.2절 표의 `e2e-tui` 줄과 새 사례 4·5·8(TUI 쪽)·9. 그룹에 든 각본이 표에 없어도 기준 결과에서 통과하던 것이 실패하면 이 묶음이 고친다.
- **추가할 시험**: Esc → 대기 → 같은 실행, 계획 모드에서 사실 턴·라운드 없음, 숨긴 라운드(화면에 라운드 글 없음, 상태줄 `라운드 N`, 숨긴 턴의 시스템 프롬프트, 수동 인계도 화면에 없음). 스파이크의 3번이 거짓이었으면 `after: '<storm-run id="'` 단계의 조건을 가짜 모델이 실제로 받는 꼴에 맞춘다(`tui.ts`뿐 아니라 TUI 세션을 띄우는 `plan-mode.ts:76`, `hub-intervention.ts:135`도 숨긴 경로를 탄다).
- **이 묶음을 따로 둔 이유.** `tui.ts`는 1,800행이 넘고 Esc 사례(`:1646-1700`)와 카드 번호 흐름을 통째로 다시 써야 한다. 숨긴 통로는 TUI에서만 타므로 이 각본이 그 유일한 e2e 증거다.
- **완료 확인 명령**: `npm run check && npm run e2e:all -- --group e2e-tui`

---

### WP14b: e2e 3 — `e2e-guarantees`·`qa`·전체 실행

> - **바꿀 심볼**: `scripts/e2e/director-edit.ts`, `implementer-team.ts`, `wiring-limits.ts`, `unplanned.ts`, `acceptance.ts`, `admission.ts`, `decisions.ts`, `isolation.ts`, `result-direction.ts`, `rework.ts`, `wait-evidence.ts`
> - **만지면 안 되는 것**: `src/*`, `scripts/e2e/harness.ts`, `suites.ts`의 그룹 배정, `e2e`·`e2e-tui` 그룹의 각본
> - **선행 묶음**: `WP14a`
> - **완료 확인 명령**: `npm run check && npm run e2e:all -- --group e2e-guarantees && npm run e2e:all -- --only acceptance --only admission --only decisions --only isolation --only result-direction --only rework --only wait-evidence --jobs 2 && npm run e2e:all`

- **소유 파일**: 위 열한 파일. 10.2절 표의 `e2e-guarantees`·`qa` 줄. 그룹에 든 각본이 표에 없어도 기준 결과에서 통과하던 것이 실패하면 이 묶음이 고친다.
- **추가할 시험**: 감독 편집 보류와 중단(`director-edit`), 요청마다 결정 질문이 새로 세어지는 것(`decisions`). `qa` 그룹은 CI가 돌리지 않으므로 이 묶음이 직접 돌린다. **`decisions.ts:296`·`:398`과 `result-direction.ts:197`은 TUI 세션을 띄워 숨긴 경로를 탄다.** 스파이크의 3번이 거짓이었으면 그 각본의 라운드 단계 조건도 `WP14a`와 같은 식으로 고친다.
- **마지막 전체 실행.** `npm run e2e:all`의 결과를 `WP0`의 기준 표와 견준다. 기준에서 통과하던 스위트는 전부 통과해야 한다. 기준에서 실패하던 스위트(예: 환경 문이 있는 `integration`·`integration-pin`)는 고치지 않고 보고에 적는다.
- **완료 확인 명령**: `npm run check && npm run e2e:all -- --group e2e-guarantees && npm run e2e:all -- --only acceptance --only admission --only decisions --only isolation --only result-direction --only rework --only wait-evidence --jobs 2 && npm run e2e:all`

---

### WP15: 문서와 회귀 재생

> - **바꿀 심볼**: `docs/design.md`, `docs/usage.md`, `docs/work-model-v2.md`(표시 원칙 줄과 G3 줄), `README.md`, `CHANGELOG.md`; `tests/run-lifecycle-replay.test.ts`(신설)
> - **만지면 안 되는 것**: `src/*`, `scripts/*`, 다른 시험 파일
> - **선행 묶음**: `WP12`(`WP13`·`WP14a`·`WP14b`와 병렬)
> - **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/run-lifecycle-replay.test.ts tests/docs.test.ts && npm test`

- **소유 파일**
  - `docs/usage.md`
    - "실행 결과 기록"(한 줄·카드·다음 방향·상세, `:132-141`)과 "종료 카드"가 나오는 줄(`:117`, `:118`, `:130`, `:151`, `:160`, `:168`, `:185`)을 상태줄과 `/storm status`로.
    - "계획이 적용되면 이번에 만들 결과를 알려 줍니다"(`:106`)를 레인 뷰와 `/storm status`로. 시작도 상태줄로만 보인다는 것.
    - "중단과 이어 가기"(`:143-160`): Esc는 대기(끊긴 턴이 배치만 해 둔 워커는 시작하지 않고 도는 워커는 계속 돈다), `/storm stop`은 종료, 이어 가기는 닫힌 실행 전용.
    - 리뷰: 남은 것이 리뷰뿐이면 Storm이 리뷰어를 띄우게 하고, 두 번 안에 리뷰가 시작되지 않으면 `리뷰 필요`로 기다린다는 것.
    - 한도 항목(`:209`): "연속 두 번이면 실행을 끝냅니다"를 "변화 없이 끝난 턴 뒤에는 실행이 지시를 기다립니다"로. `rounds`는 실행 전체에서 Storm이 보낸 라운드의 합계이고 대기를 거쳐도 누적되며 리뷰 라운드와 무관한 일의 후속 라운드도 든다는 것. **시간 한도는 일한 시간만 센다는 것(사용자 결정): 사용자를 기다린 시간은 세지 않고, 이전 판과 뜻이 달라졌다는 것.** **예산은 실행이 열려 있는 동안의 지출 전부(대기 중 다른 질문에 쓴 것 포함)에 걸리고, 한도에 닿으면 무관한 답변도 멈춘다는 것. 그 일을 한도 밖에서 하려면 먼저 `/storm stop`.** 종료 뒤 감독의 알림 한 턴은 실행 비용에 들지 않는다는 것. 설정을 바꿔도 열린 실행의 한도는 시작 때 값이라는 것.
    - 대기 중 다른 일을 시키면 같은 실행에서 하고, 미뤄 둔 결과는 다시 말하기 전에는 Storm이 다시 시작시키지 않는다는 것. `/storm status`가 미뤄 둔 결과의 수를 보인다는 것.
    - 대기 중 팀 설정을 다시 승인하면 같은 실행이 새 설정을 따르고 리뷰와 필수 검사를 다시 받는다는 것. 계획이 새 설정과 맞지 않으면 실행이 기다리고, 팀을 다시 고치거나 계획을 바꾸게 하면 풀린다는 것.
    - 진행 중 Storm이 감독에게 보내는 라운드 글은 대화창에 보이지 않고 상태줄의 `라운드 N`으로 보인다는 것(TUI).
    - 같은 작업 트리의 다른 세션은 대기 중인 실행이 끝날 때까지 기다린다는 것.
    - RPC·ACP: 시작·완료가 대화 기록에 남지 않는다는 것, RPC의 `setStatus` 프레임, ACP에는 Storm 표시가 없다는 것(한계). RPC·ACP에서는 라운드 글이 지금처럼 사용자 메시지로 간다는 것. **실행 기록의 `status: "running"` + `waiting`은 종료가 아니라는 것.**
  - `docs/design.md`: 기록 줄의 "종료 카드"(`:17`), 종료 기록 절(`:294-305`), 이어 가기 절(`:311-335`), 실행이 멈추는 시점(`:317`)을 이 문서의 규칙으로. 리뷰 라운드와 "스폰은 감독의 호출로만"을 한 항목으로. e2e 목록.
  - `docs/work-model-v2.md`: "종료 카드"를 말하는 표시 원칙 줄(`:349`)과 G3 줄의 `decideRound`(`:465`)를 지금 이름으로.
  - `README.md`: 명령 표(`:89`)에 `/storm stop`과 대기. "`Esc`로 멈춘 실행은 `/storm`에서 이어 갑니다"(`:49`)를 Esc는 대기이고 말하면 이어진다는 것으로.
  - `CHANGELOG.md`: 사용자에게 보이는 변경(카드와 시작 알림이 없어짐, 라운드 글이 대화창에서 사라짐, 대기, Esc, `/storm stop`, 리뷰 라운드, 시간 한도의 뜻, 대기 중 팀 재승인, `storm brief` 제거).
  - `tests/run-lifecycle-replay.test.ts`: 10.3절의 열다섯 시나리오.
- **완료 확인 명령**: `npm run check && node_modules/.bin/bun test --preload ./tests/native-profile.ts tests/run-lifecycle-replay.test.ts tests/docs.test.ts && npm test`

---

### WP16: 죽은 코드 삭제

> - **바꿀 심볼**: `decideRound`·`RoundDecision`·`RoundProgress`·`roundProgressed`·`NO_PROGRESS_ROUNDS`·`ROUND_STALLED`, `buildRoundMessage`의 `stalled` 입력(`src/runtime/rounds.ts`); `takeAnswerReviewBatch`의 공개(비공개로), `rememberCloseoutReport`·`takeCloseoutChoice`·`resetCloseoutChoices`·`parseCloseout`(`src/runtime/closeout.ts`); `CLOSEOUT_CHOICE_HINT`(`src/view/closeout.ts`); `renderCloseout`의 번호 인자; `scripts/e2e/harness.ts`의 `numberedOffers`·`BriefNext`류
> - **만지면 안 되는 것**: `END_LABEL`·`END_STATUS`·`stopWords`의 `no-progress`, `storedCloseout`·`CloseoutDraft`·`RunRecord.closeout`, `readCloseoutRecord`·`registerReportRenderer`·`CLOSEOUT_TITLE`, `closeoutBrief`·`closeoutHandoff`
> - **선행 묶음**: `WP14b`, `WP15`
> - **완료 확인 명령**: `npm run check && npm test && npm run e2e:all`

- **소유 파일·심볼**: 위 삭제와, 그것을 가져다 쓰는 모든 시험·각본의 정리. 검색으로 확인한 사용처: `tests/rounds.test.ts`(옛 `decideRound` 사례 → `tests/turn-decision.test.ts`에 없는 것만 옮기고 나머지 삭제), `tests/fc-faults.test.ts`, `tests/model-texts.test.ts`(`ROUND_STALLED`), `tests/closeout.test.ts`(번호 선택 사례 삭제), `tests/controller.test.ts`, `tests/extension.test.ts`, `tests/follow-up-ledger.test.ts`, `tests/job-answer.test.ts`, `tests/paid-attempt-wiring.test.ts`, `tests/planless-start.test.ts`, `tests/real-run-replay.test.ts`, `tests/work-model-v2-replay.test.ts`(`resetCloseoutChoices` 가져오기와 호출), `tests/tool.test.ts`(`parseCloseout`), `src/extension.ts`의 남은 `resetCloseoutChoices` 호출(`:5968`, `:6357`).
- **추가할 시험**: 없음. 지우는 것뿐이다. 지운 뒤 `src`에서 `"no-progress"`가 `END_LABEL`·`END_STATUS`·타입 밖에 남지 않는지 검색으로 확인한다.
- **완료 확인 명령**: `npm run check && npm test && npm run e2e:all`(결과는 `WP0`의 기준 표와 견준다)

---

## 12. 남은 쟁점

1. **숨긴 턴의 시스템 프롬프트(6.5절).** 호스트 코드로는 직전 턴의 프롬프트가 그대로 나가는 것으로 읽히지만 확정하지 못했다. `WP0`의 스파이크가 정한다. 블록이 빠지는 것으로 나오면 라운드·조정·인계는 지금처럼 보이는 채로 두고 사용자에게 다시 올린다. 사실 턴은 그 경우에도 숨긴 채 두고 캐시 비용을 치른다.
2. **대기 중 잠금을 낮추지 않는다(4.10절).** 같은 작업 트리에서 두 세션을 쓰는 사용자는 한쪽이 대기하는 동안 다른 쪽에서 실행을 열지 못한다. 거절 문구가 푸는 법을 말한다. 읽기로 낮추는 전이는 G1의 구현을 바꾸므로 따로 설계해야 한다.
3. **재결속이 한도를 옮기지 않는다(4.9절).** 사용자가 대기 중에 예산을 낮춰 다시 승인해도 열린 실행은 시작 때의 예산을 쓴다. 지금 동작과 같지만 대기가 길어져 그 창이 넓어졌다. 더 낮은 쪽을 따르게 할지는 G3의 뜻에 닿는 결정이다.
4. **`followUpOf`로 여는 시작.** 번호 선택이 없어지면 부르는 곳이 없다. 컨트롤러의 시작 경로와 그 시험은 이번에 지우지 않았다. 옛 기록의 필드는 읽는다.
5. **ACP에는 Storm의 표시가 없다(6.4절). 한계로 둔다.** 사용자가 ACP를 쓰지 않는다. 그런 호스트에서만 종료 한 줄을 남기는 것은 고정 조건 1("끼워 넣지 않는다")과 부딪혀 넣지 않았다.
6. **숨긴 통로는 TUI에서만 탄다(6.5절).** RPC·ACP·출력 모드에서는 라운드가 지금처럼 사용자 메시지로 간다. 그 호스트의 소비자가 라운드를 프레임으로 보는 것을 깨지 않으려는 것이고, ACP에서는 숨긴 라운드가 턴을 열지 못하기 때문이다.
7. **숨긴 전송의 실패는 타이머로만 안다(6.5절).** `sendMessage`가 `void`라 거절을 바로 듣지 못한다. 10초 동안 유휴인데 턴이 열리지 않으면 실패로 본다. 준비 중 Esc가 `interrupt`가 아니라 `send-failed` 대기가 된다(둘 다 턴을 열지 않는다).
8. **트리 리뷰 과제의 "바뀐 경로"는 Storm이 아는 것뿐이다.** 계획에 묶이지 않은 워커와 감독 편집의 경로는 건수만 싣는다. 리뷰어는 기준 커밋과의 비교로 찾는다.
9. **e2e의 (다) 기준.** 라운드 메시지에 단계를 건 각본이 첫 턴의 무조건 재촉에 기대는지, 사실 턴·리뷰 라운드로 단계가 밀리는지는 각본을 돌려야 정해진다. `WP0`의 기준 결과와 e2e 묶음들이 정한다.
10. **라운드를 전달로 치는 범위(5.5절).** 라운드는 집계 한 줄만 싣고 행별 상태는 원장 알림에 기댄다. 라운드마다 약 100바이트가 는다.
11. **Esc 뒤 행 없는 실행.** 선언 결과가 없는 실행에서 Esc 뒤 워커가 고친 것은 다음 사용자 프롬프트에서 기준선에 흡수된다. 사용자가 그 일에 대해 말하지 않으면 리뷰 라운드가 가지 않고 상태줄에 `리뷰 필요 1`만 남는다. Esc의 뜻("Storm이 스스로 다시 시작하지 않는다")을 따른 것이다.

---

## 부록: 리뷰 r1 반영 기록

> 이 부록의 절 번호는 라운드 1 당시의 것이다. 라운드 2에서 4.3절(리뷰 라운드)이 들어가 4.3–4.10절이 4.4–4.11절로 밀렸고, 묶음 번호도 바뀌었다(11절).

판정 열림(B 2 · M 13 · m 9). 지적의 근거 `경로:행`을 코드와 호스트 소스에서 다시 확인했다. 전부 반영했고, 고칠 방향을 그대로 따르지 않은 곳은 이유를 적었다.

- **B1 (종료 철회).** 반영. 3.1–3.5절을 다시 썼다. 게이트 종료는 `finish()` 앞의 `#confirmEnd`에서 확정하고, 살아 있는 작업이 있으면 `ending`·`abort`를 건드리지 않는 정산 대기에서 기다렸다가 다시 판정한다. 드레인은 강제·한도 종료 전용이고 한 방향이다. `#finalize`가 `#own`을 놓은 뒤 하던 전체 재확인은 `verified`에 한해 확정 단계로 옮겼다. `deferredEnd`·`finalizing = false`는 없앴다.
- **B2 (브리핑 턴 식별과 반복).** 반영. 5.2절의 지문 래치로 바꿨다. `briefed`를 `RunWaitingState`에서 빼고 `OwnRun`의 지문으로 뒀다. 턴을 식별하지 않는다. 라운드 메시지를 전달로 친다(공식 집계 한 줄을 싣는다). 지문에서 시도 없는 `pending` 행과 막힘 문장을 빼 계획만 세우고 멈춘 턴과 스폰 거절 뒤의 막힘이 0턴이 되게 했다.
- **M1 (다른 알림).** 반영. 6.4절에 알림 목록표를 뒀다. 라운드 시작과 전송 실패 알림을 없애고, 대기 진입에 알림을 두지 않는다. e2e는 `details.kind === "closeout"`으로 센다.
- **M2 (대기 중 설정 변경).** 반영. 4.8절의 재결속 규칙과 G2 근거, 묶을 수 없을 때의 `config` 대기. 시나리오 1을 필수 검사가 있는 팀으로 바꿨다.
- **M3 (잠금).** 부분 반영. 거절 문구에 대기와 `/storm stop`을 넣었고(4.9절), `controller.ts:5998`의 `interrupted` 종료를 `lease` 대기로 바꿔 표에 넣었다(3.3·4.4절). **읽기로 낮추는 안은 채택하지 않았다.** 지금 없는 전이이고 G1의 구현을 바꾼다(12절 2번).
- **M4 (전송 시점과 보류).** 반영. 5.4절. 사실은 타이머 뒤 `#look`에서 `#held`를 지나 보낸다. 보류 중 사용자가 먼저 말하면 턴 없이 그 턴의 첫 요청에 붙인다. 붙이는 통로는 고칠 방향의 `nextTurn`(턴 없음)이 아니라 `context` 훅의 `developer` 메시지다. 사용자 턴이 이미 시작된 뒤의 `nextTurn`은 그다음 프롬프트로 밀리기 때문이다(`host:…:11531-11533`).
- **M5 (종료 판정 표).** 반영. 5.3절의 표를 순서가 있는 표로 바꿨다. 예산은 `status === "budget-exceeded"`로 본다. 종료 뒤 사실 턴의 비용이 장부 밖이라는 것을 5.3절과 8절 G3에 적었다.
- **M6 (진전의 정의).** 반영. 4.2절. 트리 지문을 뺐고 귀속할 수 있는 변화만 센다. `jobsSettled`·`checksRun`을 뺐다. `hasEvaluatedOrSubmittedRow`를 없애고 게이트의 `resultState`·`resultAttempt`로 정한다. `gate.resultProgress`를 "지목된 열린 행 하나의 증인"으로 고쳐 썼다.
- **M7 (`maxRounds`).** 반영(사용자 결정). 발화마다 다시 세던 것을 뺐다. `minutes`의 활성 시간 변경은 유지하고 8절 G3과 문서 묶음의 `docs/usage.md:209` 항목에 적었다.
- **M8 (`#finalize` 대체 사유).** 반영. 그 분기를 지웠다. `unreviewed`는 `quick` 단독의 뜻으로만 쓴다.
- **M9 (기록 호환).** 반영. 7.2절(읽기 정규화, `stopDeadRuns`가 `waiting`을 뺌)과 7.3절(활성 시간 소비처 표와 묶음 배정).
- **M10 (무관한 새 요청).** 반영. 감독은 같은 실행에서 처리하고 거절·안내하지 않는다. "끝내고 새로 시작" 확인 창을 뺐다. `AUTO_INSTRUCTION`·`DECISION_INSTRUCTION`·인계의 라운드 문구를 9.2절에 넣었다. `AUTO_INSTRUCTION`은 바이트 상한(1,300) 때문에 구절을 바꿔 쓰기만 하고 나머지는 도구 응답이 가르친다.
- **M11 (`<storm-facts>`).** 반영. 5.5절. 구역별 예산과 줄이는 순서, 모든 값에 `scrub`, `seq`·`digest`, 종료 알림은 `#finalize` 전에 뽑기.
- **M12 (묶음).** 반영. 11절을 다시 나눴다. 도구 면과 `extension.ts:2410`을 같은 묶음이 지운다. `renderCloseout`·`closeoutBrief`는 지우지 않는다. 번호 선택 함수는 사용처를 모두 가진 마지막 묶음이 지운다. 뷰가 공개 함수 `closeoutBrief`만 쓰게 했다. 동작을 바꾸는 묶음마다 `npm test`가 완료 조건이다. 컨트롤러와 e2e를 쪼갰다. `types.ts:1465`·`:1494-1495`를 지우는 묶음을 정했다. 계약은 11.2절. `npm ci`, `npm test`, e2e 명령을 적었다.
- **M13 (e2e 목록).** 반영. 10.2절의 표를 다시 채웠다. `qa` 그룹은 e2e 묶음이 직접 돌린다. 새 e2e 사례를 정했다.
- **m1 (인용).** 반영. `ROUND_STALLED`(`rounds.ts:959-960`)와 문구, 인계의 `brief` 줄(`run.ts:439`), `CONTINUE_ACTIVE`(`storm-tool.ts:302`), 실행 중 거절(`controller.ts:1408`), `startWithPlan`(`storm-tool.ts:687-689`), `isRunRecord`(`run.ts:75`), `pruneRuns`(`:223`), 인계 한도 1,024바이트(`closeout.ts:49`).
- **m2 (현재 동작).** 반영(라운드 2의 m4에서 근거를 다시 고쳤다).
- **m3 (`STORM_MESSAGE_TAGS` 근거).** 반영. 5.3절(`auto.task`가 비어 있다)과 5.4절(태그는 큐를 거친 경로용).
- **m4 (`waiting-user`).** 반영. 6.1절. phase를 더하지 않고 `record.waiting`으로 판정한다.
- **m5 (이름).** 반영. `HUB.stop = "stop"`, `WaitCause`의 `stalled`(없애는 종료 사유와 다른 이름), 예시의 `cause`를 일곱 값 안으로.
- **m6 (대기 실행의 `/storm status`).** 반영. 6.2절.
- **m7 (종료 뒤 상태줄의 수명).** 반영. 6.1절. "직전 실행"이라고 적고 다음 사용자 프롬프트에서 내린다.
- **m8 (Esc).** 반영(사용자 결정). Esc는 대기다. 워커와 G3의 관계를 적었다.
- **m9 (그 밖).** 반영. `storm continue`는 `runActive?.() === true`일 때만 바뀐다(7.4절). 사실 턴에서 도구를 쓰면 보통 턴으로 판정한다(5.2절). `send-failed`·`interrupt` 대기는 턴을 열지 않는다(5.3절). 지침은 "in their language"다(5.5절).

---

## 부록: 리뷰 r2 반영 기록

판정 열림(B 1 · M 8 · m 13). 지적의 근거 `경로:행`을 코드와 호스트 소스에서 다시 확인했다. B와 M은 전부 반영했고 m은 열셋 다 타당해 반영했다. 사용자 결정 넷을 함께 넣었다.

### 사용자 결정

| 결정 | 반영한 곳 |
|---|---|
| 1. 리뷰는 Storm이 끌고 가는 기본 단계다 | 1.1절 7번(근거), 1.2절(스폰은 감독의 호출로만), D11, **4.3절**((가) 리뷰만 남은 때 · (나) 리뷰 과제와 묶음의 합침 · (다) 상한 · (라) 예외인 이유 · (마) 보장), 4.1절 4-9·4-10, 8절 G2·G3 줄, 9.1·9.2절의 문구, 10.1절 1·3·4번, 10.2절 새 사례 6, 10.3절 2번, `WP2`·`WP3`·`WP9` |
| 2. 대기 중 무관한 요청: 최근 요청 우선, 예산은 열려 있는 동안 전부 | D5·D10, 4.2절 2번(좁은 규칙), **4.11절 4번**(미뤄 둔 행), 4.4절, **4.7절**(예산), 8절 G3·G4 줄, 10.2절 새 사례 7, **10.3절 9번**, `WP15`의 `docs/usage.md` 항목, `WP2`·`WP9` |
| 3. 리뷰 없이 끝난 실행은 1턴 | D7, **5.3절 (3)** 의 표와 깨끗한 종료의 술어(`settled`에 맞추고 뺀 것 넷을 표로), 10.1절 2·3번, 10.3절 4번, `WP1`(`brief.clean`) |
| 4. 시작 알림을 없앤다 | D6, **6.4절**(알림 표, TUI가 아닌 호스트의 표), 9.1절, 10.1절 4·5번, 10.2절 새 사례 8, `WP6`(시작 알림)·`WP12`("이번에 만들 결과") |

### 지적별 처리

- **B1 (턴 없이 사실이 바뀔 때, 전송 실패 뒤).** 반영. 5.2–5.4절을 다시 썼다.
  - 붙이는 전송의 판정을 대기 진입에서 읽는 시점으로 옮겼다(대기를 벗어나는 턴의 첫 요청, `attachCheck`).
  - 턴을 여는 전송은 대기 진입에 더해 대기 중 재판정(`#recheckWaiting`: 워커 정산·펜스 해제·조정)에서도 정한다. `interrupt`에서는 하지 않는다. 호스트가 턴을 미루는지는 알 필요가 없게 했다: 보낸 블록이 아직 실리지 않았으면(`factsOut`) 더 보내지 않는다.
  - `briefed`는 요청에 실린 것을 본 때 맞춘다. 라운드와 조정 알림은 보낼 때 맞추고 거절되면 되돌린다.
  - 시험을 10.1절 4번의 "래치(B1)"에 넣었다.
- **M1 (대기 원인이 풀렸을 때).** 반영. 4.5절 표에 "원인이 풀리는 사건 → 처리" 열을 넣었다. 펜스 해제는 `#recheckWaiting`으로 다시 판정한다. 밀린 조정 메모는 감독 알림 큐로 보내 다음 요청에 싣는다. 조정은 `adjusted` 표지로 다음 판정 한 번을 진전으로 친다(`delete own.progress`를 대신한다, 4.2절 0번).
- **M2 (Esc 뒤 시작하지 않은 배치, G4).** 반영. 4.6절과 8절 G4 줄. `interrupt` 대기에 들어갈 때 `RunLanes.revokePending`으로 시작하지 않은 배치를 전부 푼다. 늦게 온 훅은 지금의 상관 거절을 받는다. 턴 세대 값 대신 회수를 골랐다. 지금 있는 풀기 경로(`releaseCall`)를 넓히는 것이라 새 판정 자리가 생기지 않는다. `late-async-item` 각본을 새 규칙으로 다시 쓴다(10.2절).
- **M3 (재결속).** 반영. 4.9절에 설정에서 나온 실행 상태의 표를 두고 항목마다 처리를 정했다. 리뷰 판정은 다시 받고(`reviewFloor`), 리뷰 수용 행은 내리고, 잡은 정의가 같을 때만 남기고, 해시 이력을 기록에 남긴다(`configHistory`). 별도 묶음 `WP11`로 뗐고 뺄 때의 처리를 적었다.
- **M4 (`projectFacts`가 지난 메시지를 고침).** 반영. 5.1절 5번과 5.5절의 누적. 마지막 assistant 메시지 뒤의 블록 하나만 고치고 `briefed`도 그때만 맞춘다. 고칠 방향보다 한 걸음 더 갔다: 앞 블록을 지우는 규칙(1번)과 닫힌 실행의 블록을 빼는 규칙(3번)도 없앴다. 이미 답한 메시지는 어느 것도 건드리지 않고, 낡음은 블록 자신의 문구로 가린다. 그래서 캐시가 깨지는 일이 한 번도 없다. 비용은 8절 G3 줄에 적었다.
- **M5 (대기 중 무관한 요청).** 반영(사용자 결정 2). 위 표.
- **M6 (깨끗한 종료 0턴의 범위).** 반영(사용자 결정 3). 술어를 `settled`에 맞췄다. **한 곳이 다르다:** 보조 활동 줄은 술어에서 뺐다. 이유는 5.3절 표와 12절 1번에 적었고, 조정자가 뒤집을 수 있게 쟁점으로 남겼다.
- **M7 (e2e: 중단이 실행을 끝낸다).** 반영. 10.2절에 넷째 기준 (라)를 넣고 `late-async-item`·`planless-auto`·`director-edit`·`tui`(Esc 흐름)·`hub-intervention`·`host-facts`를 표에 넣었다. 검색으로 안 잡히는 것은 `WP0`의 기준 결과(실행별 `endReason`)로 찾는다. `waitingRun` 도우미를 `WP13`에 넣었다.
- **M8 (묶음).** 반영. 11절.
  1. 재결속을 `WP11`로 뗐다.
  2. 원칙 3을 e2e 묶음에도 적용한다고 썼다.
  3. `WP5`의 완료 조건에 `npm test`를 넣었다(순수 묶음 `WP1`–`WP4`에도 넣었다).
  4. `WP0`이 변경 전 e2e 기준 결과를 남기고, 마지막 전체 실행을 그것과 견준다.
  5. 통합 브랜치에서 진행하고 기본 브랜치 병합은 `WP14`·`WP16` 뒤라고 적었다. e2e가 붉은 구간을 원칙 1에 밝혔다.
  6. 2단계 뒤에 합류 점검을 뒀다.
- **m1 (확정된 `verified`의 `#finalize`).** 반영. 3.4절 4·5번. 닫기 단계는 돌리고, 행 확인은 `#confirmEnd`의 동기 구간으로 옮겼다.
- **m2 (기준선의 세부).** 반영. 증인을 이어받는다(4.2절). Esc로 끊긴 라운드도 세고 그 귀결을 의도로 적었다(4.4절). 기준선을 확정하는 때를 턴 시작에서 "시작·라운드 전송·대기 진입"으로 바꿨다. 턴 시작마다 옮기면 보내기로 한 라운드가 끼어든 사용자 턴에 사라진다.
- **m3 (`activeMs`).** 반영. 7.3절. `now`가 주어지면 `now`를 쓴다.
- **m4 (4.10절 2번의 근거).** 반영. 4.11절 2번. 틀린 문장을 지웠고, 갱신을 턴의 첫 일반 프롬프트로 좁혔다.
- **m5 (감독이 받는 거절 문구).** 반영. 4.11절 6번과 9.2절. 열린 실행의 `storm run`에 감독용 문구를 따로 뒀다.
- **m6 (낡은 서술).** 반영. 나올 수 없는 상태줄 예를 고쳤고 12절의 결정된 쟁점을 뺐다.
- **m7 (`/storm stop`과 정산 대기).** 반영. `StopOutcome`과 다섯 문구(4.6절, 9.1절). 정산 대기가 30초를 넘으면 상태줄과 `/storm status`가 알린다(3.4절 8번). 상한은 두지 않았다.
- **m8 (조용한 자동 실행).** 반영. 줄을 남기지 않는다(6.1절, 5.3절 (3)의 4번).
- **m9 (시작 알림).** 반영(사용자 결정 4).
- **m10 (크기 단위와 노출).** 반영. 바이트로 통일했다(`FACTS_MAX_BYTES`, `REVIEW_BRIEF_MAX_BYTES`, `clipBytes`). 프레임 단언을 e2e 새 사례 2에 넣었다.
- **m11 (지문의 범위).** 반영. 지문 C에 Storm이 관측해 바뀌는 미검증 원인을 넣었다. 감독의 호출이 만드는 원인은 넣지 않았다(넣으면 계획만 세운 첫 턴이 사실 턴을 쓴다).
- **m12 (`WP6` 뒤의 중간 상태).** 반영. `WP6`이 `aborted → interrupted` 분기를 임시로 두고 `WP7`이 지운다.
- **m13 (문서 묶음에서 빠진 곳).** 반영. `WP15`에 `docs/usage.md:106`·`:160`·`:168`·`:185`, `README.md:49`, `docs/work-model-v2.md:349`·`:465`, `CHANGELOG.md`, RPC 소비자 문장을 넣었다.

### 바뀐 묶음 구조 (14개 → 17개)

| 라운드 1 | 라운드 2 | 바뀐 점 |
|---|---|---|
| — | `WP0` 기준 결과 | 새로 둠(M7·M8) |
| `WP1` 기록·시간 | `WP1` | `brief.clean`, `configHistory` 타입, `activeMs`의 끝 시각 |
| `WP2` 턴 판정 규칙 | `WP2` | 리뷰 재촉, 좁은 규칙, 미뤄 둔 행, `adjusted` |
| `WP3` 공식 사실 빌더 | `WP3` 감독에게 가는 글 | 리뷰 과제 빌더(`review-brief.ts`) 추가, 바이트 단위 |
| `WP4` 표시, `WP5` 도구·인계 | `WP4`, `WP5` | `WP5`에 `storm run`의 감독용 문구, 완료 조건에 `npm test` |
| — | 합류 점검 | 새로 둠(M8) |
| `WP6` 컨트롤러 1 | `WP6` | 시작 알림 삭제, `#recheckWaiting`, 조정, 기준선 확정 시점, 임시 `aborted` 분기 |
| `WP7` 컨트롤러 2 | `WP7` | 배치 회수(`lanes.ts`), `StopOutcome` |
| `WP8` 컨트롤러 3 | `WP8` | 닫기 단계 유지, 행 확인 이동, 정산 대기 표시 |
| — | `WP9` 컨트롤러 4: 리뷰 라운드·최근 요청 우선 | 새로 둠(사용자 결정 1·2) |
| `WP9` 컨트롤러 4(사실·카드·재결속) | `WP10` 사실 전달·카드 제거 | 재결속을 뗌. 래치를 "본 때"로 |
| — | `WP11` 설정 재결속 | 따로 뗌(M3·M8). 라운드 3에서 필수 묶음으로 확정했다 |
| `WP10` 확장 배선 | `WP12` | 첫 프롬프트 표지, "이번에 만들 결과" 삭제, `projectFacts` 순서 |
| `WP11`·`WP12` e2e | `WP13`·`WP14` | (라) 기준의 각본, 기준 결과와 견줌 |
| `WP13` 문서·회귀 | `WP15` | 빠진 문서 줄, 시나리오 열하나 |
| `WP14` 죽은 코드 | `WP16` | 그대로 |

---

## 부록: 리뷰 r3 반영 기록

> 라운드 3에서 바뀐 이름과 번호. 6.5절(숨긴 통로)이 새로 생겼다. 묶음 `WP6`이 `WP6a`·`WP6b`로, `WP14`가 `WP14a`·`WP14b`로 나뉘고 `WP10b`가 생겼다(나머지 번호는 그대로다). 컨트롤러의 미뤄 둔 행은 `own.setAside`·`"set-aside"`로, 뷰의 대기 표시는 `WAITING_APPEARANCE`·`waitingOf`로 이름을 바꿨다. `projectFacts`·`liveFacts`는 `findFacts`·`factsForDirector(seen)`으로 바뀌었다. 12절은 번호를 다시 매겼다. 앞의 두 부록에 나오는 옛 이름은 그때의 것이다.

판정 조건부(B 0 · M 6 · m 15). 지적이 인용한 `경로:행`과 호스트 소스를 다시 확인했다. 전부 반영했다.

### 사용자 결정

| 결정 | 반영 위치 |
|---|---|
| 1. 보조 활동이 있어도 깨끗한 종료는 추가 턴 0 | D7. 5.3절 (3)의 `settled`와 다른 점 표에 사용자 결정과 근거("감독이 직접 띄운 워커라 결과를 이미 받았다")로 적었다. 12절에서 뺐다 |
| 2. 진행 중 라운드 메시지를 대화창에서 숨긴다 | D13. 6.5절(통로, 호스트 코드로 확인한 여섯 물음, 확정하지 못한 시스템 프롬프트와 스파이크, 숨기는 조건, 실패 감지, 상태줄). 6.1절의 `라운드 N` 조각. 6.4절 표의 둘째 줄. 8절 G3 (8)·G4. 9.1절·9.2절. 10.1절 4번의 숨긴 통로, 10.2절 새 사례 9, 10.3절 시나리오 15. `WP0`(스파이크), `WP10b`, `WP14a`. 12절 1·6·7번 |
| 3. 시간 한도는 일한 시간만 센다 | D5. 3.3절 `time-limit` 줄. 4.7절. 8절 G3 (2). `WP15`의 `docs/usage.md` 한도 항목 |
| 4. 대기 중 팀 재승인은 같은 실행에 새 설정 적용 | D12. 4.9절(필수라고 적고 "뺄 수 있다"와 뺄 때의 처리를 지웠다). 4.1절 5번(`config` 판정의 자리). 4.5절 표의 `config` 줄. 6.2절. 8절 G2 (3). 11.1절 3단계("일곱 다 필수다"). `WP11`의 제목과 본문. `WP12`의 선행 묶음. 10.3절 시나리오 14 |
| ACP(12절 5번) | 6.4절 호스트 표의 ACP 줄과 12절 5번에 "한계로 둔다: 사용자가 ACP를 쓰지 않는다"로 적었다. ACP에서는 라운드가 지금처럼 보이는 경로로 간다(6.5절) |

**결정 2에서 확인한 것과 남은 것.**

- 자동 위임의 오인(G4): 유휴에서 연 숨긴 턴에는 `before_agent_start`가 오지 않아 `auto.task`가 잡히지 않는다. 큐를 거친 경우에는 `STORM_MESSAGE_TAGS`가 이미 `<storm-run `·`<storm-adjust `를 걸러 낸다.
- 턴: 유휴의 `nextTurn` + `triggerTurn`은 턴을 연다. ACP는 미루므로 숨기는 것을 TUI로 좁혔다.
- 문맥: `excludeFromContext: false`라 저장되고 이후 요청에 실린다.
- **남은 것:** 숨긴 턴은 준비 단계를 타지 않아 Storm의 시스템 블록이 직전 턴의 것으로 남는지가 호스트의 동작에 달려 있다. 코드로는 남는 것으로 읽히지만 확정하지 못해 `WP0`의 스파이크로 넘겼다. 빠지는 것으로 나오면 라운드는 보이는 채로 두고 다시 올린다.
- `sendMessage`가 `void`라 전송 실패를 감시 타이머로 안다. 실패하면 그 실행의 남은 라운드는 보이는 경로로 물러난다.
- 수동 `/storm` 실행의 인계는 그 앞에 블록을 실은 턴이 없을 수 있어, 숨긴 인계 글 끝에 결정 질문 규약을 싣는다.

### 지적별 처리

- **M1 (열린 행이 여럿일 때의 진전).** 반영. 행 표지 `ledger`를 평소 규칙의 진전 항목(4.2절 4번)으로 올리고 `attemptId`·`contentVersion`을 뺐다. "증인이 처음 생겼을 때" 규칙은 지웠다(행 표지가 대신한다). 10.1절 1번에 "행 둘 중 하나만 `reviewable`, 변경 수 0 → `continue`"를 넣었다.
- **M2 (좁은 규칙이 리뷰를 건너뜀).** 반영. 좁은 규칙을 지우고 미뤄 두기만 남겼다. 대신 대기에서 돌아오는 사용자 프롬프트에서 기준선의 값싼 수치를 다시 읽어 "그 턴이 한 일만" 세게 했다(4.2절 4번). 열린 행이 없는 실행에서 사용자가 시킨 편집은 진전이고 리뷰 라운드가 간다(4.11절, 10.1절 1번, 10.3절 시나리오 12). `TurnBaseline.from`의 쓰임은 재촉 억제와 미뤄 두기 둘로 줄었고 `declared` 입력은 없앴다.
- **M3 (재판정의 방아쇠).** 반영. `touchRun`이 아니라 이름 있는 다섯 사건에 건다(4.5절). 살아 있는 작업이 있으면 판정하지 않고 다음 사건을 기다린다. 사실 전송은 재판정이 `wait`로 끝난 뒤에만 정한다. `#syncPause`는 `touchRun`에 남겼다. 워커 턴 종료는 확장이 `runs.onWorkerEnd`로 알린다(`WP6b`가 더하고 `WP12`가 배선).
- **M4 (답하지 않은 블록의 치환).** 반영. 치환을 지웠다. `findFacts`는 읽기만 하고, 낡은 블록은 요청 끝의 붙임이 보완한다. 붙임은 그 턴이 끝날 때까지 요청마다 같은 글로 간다(5.1절 5번, 5.3절 (2), 5.5절). 10.1절에 첫 요청과 둘째 요청의 블록 바이트와 붙임 단언을 넣었다. 11.2절의 계약을 `factsForDirector(seen)`으로 바꿨다.
- **M5 (`WP11`을 뺀 흐름).** 사용자 결정 4로 필수가 됐다. 뺄 때의 서술을 전부 지웠다. `config` 판정의 자리를 4.1절 5번에 적었다(`own.rebindFailed`가 서 있으면 `#roundDecision`이 `continue`·`wait`를 `wait config`로). `config` 대기는 계획이 새 설정에서 성립하지 않을 때만 나고, 감독의 재계획이나 팀 재수정으로 풀린다.
- **M6 (묶음의 독립 완료).**
  1. 정산 대기 표시: 타입 `WP1`, 문구 `WP4`, 값 `WP8`(11.2절의 `StatusView.settling`).
  2. `WP2`가 `causeSentence(gate)`를 내보내고 `WP3`의 선행에 `WP2`를 넣었다.
  3. `sendMessage`를 선택 필드로 했다(11.1절 원칙 2). `tests/planless-start.test.ts`는 `WP6a`·`WP7`·`WP10b`의 소유에 있다.
  4. `revokePending`이 푼 호출 id를 돌려주고 `deps.onRevoked`로 확장의 `releaseFailedCall`을 부른다. 그 한 줄은 `WP7`이 한다.
  5. `finish()`의 대기 닫기는 `WP6b`.
  6. `WP6`을 `WP6a`(판정 전환, 2단계 병렬)와 `WP6b`(대기 수명, 합류 뒤)로, `WP14`를 `WP14a`(`e2e-tui`)와 `WP14b`(나머지와 전체 실행)로 나눴다.
  7. `WP6a`가 리뷰만 남은 채 조용한 사례에 `review nudge off (WP9)` 표시를 달고, `WP9`의 소유에 `follow-up-ledger`·`job-answer`·`orphan-results`·`requirements`를 넣었다.
- **m1 (`lastSeen` 초깃값).** 반영. `ZERO_BASELINE`에서 시작한다. 게이트 없이 들어간 대기의 뜻을 4.2절에 적었다(펜스는 재판정이 진전으로 잡고, Esc는 다음 사용자 프롬프트가 흡수한다).
- **m2 (`adjusted`를 지우는 때).** 반영. 기준선을 확정할 때 지운다. 판정은 표지를 바꾸지 않는다.
- **m3 (전송 실패와 기준선).** 반영. 전송이 실패하면 `briefed`와 함께 기준선·조정 표지를 되돌린다(5.2절, `WP7`).
- **m4 (미뤄 두기).** 반영. 막힌 행은 가리지 않는다. `/storm status`에 "미뤄 둔 결과 N건"을 적는다. 풀리는 사건에 `storm execute`·`storm integrate`를 넣었다. 열쇠를 `own.progress.from === "wait"` 하나로 맞췄다. 뷰의 이름을 `WAITING_APPEARANCE`·`waitingOf`로 바꿔 충돌을 없앴다.
- **m5 (회수한 항목의 늦은 훅).** 반영. 회수한 키를 기억하고 `CALL_INTERRUPTED` 문구를 준다(4.6절, 9.2절). 조건은 지금과 같고 문구만 바뀌는 거절이라 8절에 그렇게 적었다.
- **m6 (닫을 때의 대기).** 반영. `finish()`가 열린 멈춤을 닫고 `record.waiting`을 지운다(4.5절).
- **m7 (대기 중 예산).** 반영. `onExceed: "stop"`일 때만 그 자리에서 끝난다고 4.5절·4.7절에 적었다.
- **m8 (드레인 중의 문구와 `storm continue`의 순서).** 반영. 끝나는 중이면 "끝나는 중" 문구를 주고, 열린 실행 확인을 `CONTINUE_MANUAL`보다 앞에 둔다(9.2절, `WP5`).
- **m9 (종료 사실의 타이머와 수명).** 반영. 실행과 무관한 타이머, 보내면 지움, 새 실행이 시작하면 버림(5.4절).
- **m10 (지문 C의 게이트).** 반영. 마지막 판정의 게이트(`own.lastGate`)로 계산한다.
- **m11 (리뷰 과제).** 반영. 구역별 한도와 자르는 순서(4.3절), `reviewDue(gate, since, reviewerUsable)`, 문구 "Review is the next step", 붙인 호출이 실패하면 `handed`를 되돌림. 재촉 상한 뒤에는 사실 턴을 한 번 보내기로 했다(리뷰 없이 끝난 실행에 1턴을 쓰는 것과 같은 이유. 지문 E).
- **m12 (펜스 때문에 실패한 잠금 상승).** 반영. `job-fence`로 적는다(4.5절 표).
- **m13.** 사용자 결정 2.
- **m14 (사실 턴의 시스템 프롬프트).** 반영. `WP0`의 스파이크와 e2e 새 사례 2·9의 단언으로 고정한다. 숨긴 라운드와 같은 물음이라 6.5절에 함께 적었다.
- **m15.**
  - `WP0`의 기준에 `turns >= 2`인 `unreviewed`·`no-declared-results`를 넣었다.
  - 재결속은 통과 판정만 거르고 열린 P0와 `incorrect`는 새 리뷰까지 남긴다(4.9절 표).
  - 라운드를 전달로 치는 범위는 한계로 적었다(5.5절, 12절 10번). 행별 상태는 정산 때의 원장 알림으로 간다.
  - `minutes`는 사용자 결정 3.
  - 6.4절 표에 확장의 실행 중 경고 한 줄을 넣었다.

### 바뀐 묶음 구조 (17개 → 20개)

| 라운드 2 | 라운드 3 | 바뀐 점 |
|---|---|---|
| `WP0` 기준 결과 | `WP0` 기준 결과와 호스트 스파이크 | 숨긴 턴의 시스템 프롬프트 스파이크. 기준에 `turns >= 2`인 두 사유 |
| `WP1`, `WP2` | `WP1`, `WP2` | `WP1`에 `StatusView`의 뷰 전용 필드 셋. `WP2`에 `gateCounts`·`causeSentence`, `"set-aside"`, `declared` 삭제 |
| `WP3` | `WP3` | 선행에 `WP2`. `projectFacts` → `findFacts`(읽기만) |
| `WP4`, `WP5` | `WP4`, `WP5` | `WP4`에 라운드 조각·미뤄 둔 결과·정산 대기 줄. `WP5`에 `storm continue`의 순서와 "끝나는 중" 문구 |
| `WP6` 컨트롤러 1 | `WP6a` 턴 판정·대기 진입 | 2단계 병렬. 행 표지 |
| | `WP6b` 대기 수명 | 합류 뒤 순차. 이름 있는 사건의 재판정, 닫을 때의 대기 |
| `WP7` | `WP7` | `onRevoked`와 확장 생성부 한 줄, `CALL_INTERRUPTED`, 전송 실패의 기준선 되돌림, 펜스의 잠금 실패 |
| `WP8` | `WP8` | 정산 대기의 값만(타입·문구는 앞 묶음) |
| `WP9` | `WP9` | 좁은 규칙 삭제, 프롬프트의 기준선 흡수, `reviewAttachmentFailed`, 소유 시험 넷 추가 |
| `WP10` | `WP10` | 붙임을 턴 동안 유지, 종료 사실의 타이머, `sendMessage` 선택 필드 |
| — | `WP10b` 숨긴 통로 | 새로 둠(사용자 결정 2). 스파이크 결과를 기다린다 |
| `WP11` 설정 재결속(뺄 수 있음) | `WP11` 설정 재결속(필수) | 사용자 결정 4. `rebindFailed`와 `config` 판정, 재계획 뒤 재시도 |
| `WP12` | `WP12` | `onWorkerEnd`·`wasRevoked`·`reviewAttachmentFailed`·`runEnding` 배선, `context` 훅이 메시지를 고치지 않음 |
| `WP13` | `WP13` | 사실 턴의 시스템 프롬프트 단언, RPC의 라운드 프레임 |
| `WP14` e2e 2 | `WP14a` `e2e-tui` | 숨긴 라운드의 e2e 증거 |
| | `WP14b` `e2e-guarantees`·`qa`·전체 | 나머지와 마지막 전체 실행 |
| `WP15`, `WP16` | `WP15`, `WP16` | `WP15`에 새 문서 줄과 시나리오 열다섯 |

실행 순서: `WP0` → (`WP1` ∥ `WP2`) → (`WP3` ∥ `WP4` ∥ `WP5` ∥ `WP6a`) → 합류 점검 → `WP6b` → `WP7` → `WP8` → `WP9` → `WP10` → `WP10b` → `WP11` → `WP12` → `WP13` → `WP14a` → `WP14b`(`WP15`는 `WP12` 뒤 병렬) → `WP16`.

---

## 부록: 리뷰 r4 반영 기록

판정 닫힘(B 0 · M 1 · m 10). 재리뷰는 하지 않는다. M1과, m 가운데 구현에 닿는 것을 해당 묶음의 지시에 넣었다. 묶음의 수와 순서는 라운드 3과 같다(20개).

| 지적 | 처리 | 고친 곳 |
|---|---|---|
| **M1** 대기 중 재판정의 사건 배선 | 워커 종료 통지를 `RunController`의 메서드에서 모듈 함수 `noteWorkerEnd(runId)`와 `sharedMap` 등록(`workerEndWatchers`)으로 바꿨다. 살아 있는 작업이 있어 돌아간 재판정은 `drainPollMs`마다 `#hasLiveWork`만 다시 보고, 대기에 들어갈 때 살아 있는 작업이 있으면 사건 없이도 그 확인을 건다(다른 스레드의 자식, 호스트 비동기 잡) | 4.5절, 11.2절, `WP6b`, `WP12`(별도 자식 인스턴스 시험 한 줄) |
| m1 시작 기준선의 행 표지 | 시작 때 `{ ...ZERO_BASELINE, ledger: #ledgerMark(own) }` | 4.2절 1번, 10.1절 1번, `WP6a` |
| m2 `gateCounts`와 결과 게이트의 0 채움 | 기준선과 견주는 수치를 게이트가 아니라 `gateCounts`의 `now.counts` 하나로 맞췄다. 게이트의 동작은 바꾸지 않는다 | 4.2절, 10.1절 1번, `WP2`, `WP6a` |
| m3 Storm이 연 턴의 조종 입력 | 요청 갱신은 턴 밖에서 온 프롬프트에만 한다(`auto.turnLive`). `onUserPrompt`는 그대로 | 4.11절 2번, `WP12` |
| m4 재결속과 진행 중인 판정, 프롬프트 처리의 순서 | `#rebind`가 걸린 판정을 물린다. `onUserPrompt`의 순서는 재결속 → 기준선 흡수 → 미뤄 두기이고 재결속이 내린 행은 미뤄 두지 않는다 | `WP11` |
| m5 숨긴 라운드 뒤 10초 | 전달을 "본 때" 확정한다(`roundSeen`, `findStormRound`). 못 본 턴은 라운드로 세지 않는다 | 6.5절, 11.2절, `WP10b`, `WP12` |
| m6 숨긴 경로를 타는 다른 TUI 각본 | `plan-mode`·`hub-intervention`(`WP14a`), `decisions`·`result-direction`(`WP14b`)을 적었다 | 6.5절, `WP14a`, `WP14b` |
| m7 붙임과 캐시 | 스파이크 물음 6번으로 넣었다 | `WP0` |
| m8 `clearSettled`의 조건 | 실행 유무와 무관하게 턴의 첫 일반 프롬프트에서 부른다 | 4.11절 2번, `WP12` |
| m9 붙임 문구 | "your next answer" | 5.5절 |
| m10 낡은 표기 | `own.timer` → `own.hold`. 11.1절의 "지금 시작할 수 있는 묶음" 문장 삭제 | 4.5절, 5.4절, 11.1절 |

리뷰의 판단대로 `WP0`–`WP6a`는 지금 문서 그대로 시작할 수 있다. M1은 `WP6b`를 시작하기 전에 반영하면 되는 것이었고 이 판에 들어 있다.
