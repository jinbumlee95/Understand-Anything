# Understand Anything (fork)

[Egonex-AI/Understand-Anything](https://github.com/Egonex-AI/Understand-Anything)의 개인 포크입니다.

## 안내

원본 대시보드 디자인(골드-블랙 테마)이 마음에 들지 않아 포크했습니다. 대시보드 UI를 새로 만들고, 속도 개선과 정리는 개인적인 호불호에 따라 진행했습니다. 분석 파이프라인(스킬, 에이전트, core)은 원본을 그대로 따릅니다. 원본 기능과 문서는 [upstream 저장소](https://github.com/Egonex-AI/Understand-Anything)를 참고하세요.

## 설치

Claude Code에서:

```bash
/plugin marketplace add jinbumlee95/Understand-Anything
/plugin install understand-anything
```

프로젝트에서 `/understand`를 실행하면 지식 그래프를 만든 뒤 대시보드가 열립니다.

## 수정 사항

**UI**
- shadcn/ui 기반으로 대시보드를 다시 만들었습니다. 라이트/다크/시스템 테마를 지원합니다.
- 레이아웃: 상단 바(⌘K 노드 검색), 캔버스 하단의 플로팅 툴바, 오른쪽 인스펙터.

**속도** (10,000노드 그래프, 프로덕션 빌드 기준)

| 동작 | 원본 | 포크 |
|---|---|---|
| 검색 입력(키 하나당) | 780 ms | 17 ms |
| 노드 선택 | 1.9 s | 0.13 s |
| 축소 상태 팬/줌 | 3 fps | 33 fps |
| 레이어 진입 시 최장 멈춤 | 2.9 s | 0.8 s |

- 레이아웃(ELK)과 검색을 Web Worker로 옮기고, 선택·검색 때 그래프 전체를 다시 그리지 않게 했습니다.
- 트레이드오프: 파일 단위 엣지 라벨 제거, 큰 레이어는 더 빠르지만 덜 다듬어진 레이아웃 사용, 확대 상태의 팬은 약간 느려짐.

**분석 파이프라인 속도** (4,220파일 / 84만 줄 프로젝트 기준)
- import 맵 추출 8.8 s → 3.8 s, 배치 계산 7.2 s → 3.5 s (파싱을 워커 스레드로 분산, 출력은 동일)
- 레이어 배치 4,000노드 22 s → 0.03 s (O(N²) 알고리즘 교체, 결과는 동일)

**정리**
- 지원 언어를 영어/한국어로 줄였습니다.
- Figma 지원, 모바일 레이아웃, 데모 빌드, 홈페이지, 벤치마크 도구, 과거 설계 문서를 삭제했습니다.
- 스크립트마다 복붙되어 서로 달라져 있던 헬퍼와 언어별 call-graph 탐색 코드를 하나로 합쳤습니다.

**테스트**
- 과거 버그 수정 내역을 fast-check property test로 옮겼고, 그 과정에서 찾은 버그 13개를 고쳤습니다 (그래프 재검증 시 `kind` 유실, NaN 복잡도로 인한 merge 중단, step 노드 ID 증식, 노드 순서에 따라 바뀌는 클러스터 이름 등).

## 라이선스

MIT. 원본 저작권은 Yuxiang Lin and Infinite Universe, Inc.에 있습니다.
