<div align="center">

<img src="https://raw.githubusercontent.com/dhkimxx/omp-storm/assets/storm-cyclone.webp" alt="어두운 배경 왼쪽에 'OMP STORM'과 'MULTI-AGENT ORCHESTRATION'이라는 글자가 있고, 오른쪽에서는 회색 폭풍 소용돌이 둘레로 여섯 개의 모델 로고 사이를 빛줄기가 차례로 오갑니다" width="880">

<br>
<br>

**맡기면 승인한 팀이 나눠 일하고, 결과마다 근거를 보여 줍니다.**

[![CI](https://img.shields.io/github/actions/workflow/status/dhkimxx/omp-storm/ci.yml?branch=main&label=CI&labelColor=black&style=flat-square)](https://github.com/dhkimxx/omp-storm/actions/workflows/ci.yml)
[![버전](https://img.shields.io/github/package-json/v/dhkimxx/omp-storm?label=%EB%B2%84%EC%A0%84&color=58a6ff&labelColor=black&style=flat-square)](package.json)
[![OMP](https://img.shields.io/badge/OMP-19.2%2B-3fb950?labelColor=black&style=flat-square)](https://github.com/can1357/oh-my-pi)
[![라이선스](https://img.shields.io/github/license/dhkimxx/omp-storm?label=%EB%9D%BC%EC%9D%B4%EC%84%A0%EC%8A%A4&color=white&labelColor=black&style=flat-square)](LICENSE)

**OMP Storm**은 [OMP](https://github.com/can1357/oh-my-pi)에서 여러 단계의 조사·실험·구현을 맡기는 플러그인입니다.<br>
승인한 팀이 일을 나눠 맡고, 요청한 결과가 어디까지 됐는지 근거와 함께 보여 줍니다.<br>
작업마다 모델이나 실행 모드를 고를 필요는 없습니다.

</div>

## 설치

OMP 19.2 이상이 필요합니다.

```sh
omp plugin install github:dhkimxx/omp-storm
```

19.0·19.1에서는 0.24.0을 쓰세요(`release/omp-19.0`). 0.25 이상을 더 오래된 OMP에 설치하면 `/storm`이 이 안내만 보여 줍니다.

## 이런 점이 다릅니다

- **팀은 한 번만 승인합니다.**<br>
  `/storm`의 추천 팀을 승인하면 끝입니다. 작업마다 모델이나 실행 모드를 고르지 않으며, 역할별 모델·effort는 승인 화면에서 바꿀 수 있고, 승인하지 않은 모델이나 더 높은 effort로는 워커가 돌지 않습니다(로그인이 끊겨 승인된 모델을 쓸 수 없으면 다른 모델로 대신 돌리지 않고 스폰하지 않습니다). 이것은 워커 자신의 요청에 대한 약속입니다. 도구가 omp의 보조 역할로 따로 부르는 모델(검색 판정, 편집 복구, 압축 등)은 사용자의 omp 설정이 고르고, Storm은 그 비용을 합계에 셉니다.

- **평소 요청이 자동으로 위임됩니다.**<br>
  자동 위임이 켜져 있으면 일반 대화는 메인이 답하고, 큰 수정이나 명령을 돌리는 작업은 팀에 넘깁니다. 메인은 읽고 검색하는 일을 직접 하고, 실행이 열린 뒤에는 한 줄 수정 같은 파일 편집도 직접 합니다(쓰는 워커와는 순서가 정해집니다). 끄고 싶으면 `/storm auto`를 씁니다.

- **결과마다 근거와 함께 추적합니다.**<br>
  계획을 내면 만들 결과를 먼저 알려 주고, 계획 없이 보낸 팀 작업은 계획 밖 활동으로 기록합니다. 결과별 상태와 근거는 `/storm status`에서 볼 수 있습니다. 종료 자체는 검증 통과가 아닙니다. 배포본 omp 19.2.1에서는 격리 결과를 부모 밖에 보관하고 합치는 일은 직접 합니다. 0.30.0의 정확한 후보 선택·통합은 디스패치마다 격리 경계를 증명하는 호스트에서만 열립니다. [통합 문서](docs/integration.md)

- **실행 중에 방향을 바꿉니다.**<br>
  입력창에 “UI는 빼고 API만 계속해”처럼 말하면 시작하지 않은 결과를 빼거나, 실패한 결과를 다시 시도합니다.

- **감독과 모든 레인이 실시간으로 보입니다.**<br>
  입력창 아래에 감독 줄기와 레인별 한 줄이 뜨고, 레인이 시작·제출·수용되는 모습이 움직임으로 나타납니다. 넓은 터미널에서는 왼쪽 무대에 지금 일하는 모양이 동물로 나옵니다(일을 나누면 문어, 조사하면 꿀벌, 하나씩 쓰면 개미, 리뷰하면 범고래, 감독 혼자면 올빼미). 동물은 실행 기록에 있는 일만 연기합니다.

- **중단한 실행을 이어 갑니다.**<br>
  `Esc`로 멈춘 실행은 `/storm`에서 이어 갑니다. 현재 파일과 출처로 다시 확인된 결과는 유지하고, 달라진 결과와 거기에 기댄 작업만 다시 엽니다.

## 실행 화면

<div align="center">

<img src="https://raw.githubusercontent.com/dhkimxx/omp-storm/assets/lane-view-stage.webp" alt="OMP 입력창 아래에 뜨는 레인 뷰: 왼쪽 동물 무대에서는 찌르레기가 팀을 모으고, 읽기 레인만 돌 때는 꿀벌, 읽기와 쓰기가 섞이면 레인마다 팔 하나를 뻗은 문어, 파일 범위가 없는 쓰기 하나가 돌고 다른 쓰기가 차례를 기다리면 개미, 검토 중에는 범고래가 차례로 나오고 무대 아래 한 줄 문구가 지금 상황을 말합니다. 오른쪽 레인 그래프에서는 감독 줄기 아래 레인마다 빛이 흐르다 결과가 수용되면 줄기로 합류하고, 모든 결과가 수용되면 범고래가 피날레를 펼칩니다" width="880">

</div>

현재 무대에는 동물 이름과 설명 없이 그림과 상태 집계만 표시합니다. 자세한 내용은 [사용 안내](docs/usage.md#실행-중-화면)에 있습니다. `/storm view`로 레인 뷰를 끄고 켭니다.

## 빠른 시작

1. OMP 터미널에서 `/storm`을 열고 추천 팀을 승인합니다.
2. `로그인 장애 원인을 조사하고 수정한 뒤 재발 여부를 확인해줘`처럼 평소대로 요청하세요. 자동 위임을 껐다면 `/storm <요청>`으로 맡깁니다.
3. 실행 중에는 레인 뷰와 `/storm status`에서 결과를 확인합니다. 끝나면 이행한 결과, 확인한 근거, 남은 일을 브리핑합니다.

팀과 자동 위임 선택은 이 **OMP 세션**에 저장됩니다. 새 세션·포크에는 승인을 물려주지 않습니다. 그 대상에서 승인한 적이 있으면 새 세션의 `/storm`이 그 팀의 승인 창을 바로 열어 한 번에 다시 승인할 수 있습니다. 같은 세션에서 작업 트리를 바꾸면 새 대상에 대해 승인받습니다.

<details>
<summary><b>실행 중 방향 바꾸기</b></summary>

<br>

OMP 터미널의 실행 중 입력창에서 바로 요청할 수 있습니다.

- **“UI는 빼고 API만 계속해”** — 아직 시작하지 않은 독립 결과를 제외합니다. 제외 항목은 이행으로 세지 않습니다.
- **“실패한 API 검증만 다시 해”** — 끝났지만 미충족인 읽기 전용 결과의 재시도를 한 번 예약합니다. 완료된 독립 결과는 유지합니다.
- **워커에게 직접** — omp 허브(`/hub`, 기본 키 `alt+a`)에서 워커를 골라 말하면, 감독의 후속 지시와 같은 검사를 거쳐 그 레인의 새 시도가 됩니다. 다른 레인이 쓰는 중이면 읽기 전용으로 진행합니다. 어느 워커가 어느 레인인지는 `/storm agents`가 알려 줍니다.

대상이 모호하면 [결과 ID로 지정](docs/usage.md#결과-확인과-방향-수정)하세요. Storm은 워커를 강제 종료하거나 이미 반영된 변경을 되돌리지 않습니다. 워커를 멈추려면 허브에서 `x`를 누르면 되고, Storm은 그 시도를 `사용자 정지`로 적습니다.

</details>

## 자주 쓰는 명령

| 명령 | 용도 |
|---|---|
| `/storm` | 팀 설정, 현황, 중단된 실행 이어 가기 |
| `/storm status` | 결과별 상태·근거와 실행 현황 보기 |
| `/storm agents` | 워커 목록: 레인, 허브에서 보이는 이름, 상태 |
| `/storm auto` | 이 세션의 자동 위임 켜기·끄기 |
| `/storm view` | 이 세션의 실행 중 레인 뷰 켜기·끄기 |
| `/storm <요청>` | 자동 위임과 관계없이 명시적으로 요청 보내기 |

[자세한 사용법·문제 해결](docs/usage.md) · [설계·개발](docs/design.md) · [변경 기록](CHANGELOG.md)
