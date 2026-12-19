/**
 * A standing rule, named by id. A changed rule gets a new version under the same id, so a
 * message or a brief says which text it carried and a later count can tell them apart.
 */
export type Rule = { readonly id: string; readonly version: number; readonly text: string };

// The first six are Q's parallel-work doctrine of 2026-11-17, verbatim; the last three are the
// lane contract a worker and its verifier share (K5, K6, K7).
export const RULES: readonly Rule[] = [
  {
    id: "dependency-parallelism",
    version: 1,
    text: "작업의 실행 순서는 의존성 기반 병렬화(Dependency-Aware Parallelism)와 선택적 직렬화(Selective Serialization)를 기준으로 결정하세요. 독립적인 작업은 병렬로 실행하고, 의존성이 있는 작업에만 순서를 강제하세요. 병렬 실행에 앞서 작업 간 의존성과 공유 상태를 철저히 분석하세요.",
  },
  {
    id: "root-cause-scope",
    version: 1,
    text: "문제에 대한 보호 조치는 근본 원인 분석(Root Cause Analysis)을 바탕으로 실제 영향 범위에 한정(Scoping)하세요. 문제의 원인을 명확히 규명하고 필요한 부분에만 제약을 적용하세요. 원인을 해결하지 못했다면 광범위한 제약으로 문제를 은폐하지 말고, 사용자에게 상황을 알린 뒤 작업을 중단하세요.",
  },
  {
    id: "decision-consolidation",
    version: 1,
    text: "누적된 의사결정은 주기적으로 재검토하고 통합(Decision Consolidation)하세요. 과거의 결정과 새로운 결정을 비교하여 중복과 모순을 해소하고, 일관된 기준을 유지하세요. 통합 과정에서 사용자의 판단이 필요하다면 확인을 요청하세요.",
  },
  {
    id: "computation-reuse",
    version: 1,
    text: "이미 지불한 작업 비용은 계산 재사용(Computation Reuse)을 통해 최소화하세요. 동일한 계산이나 처리를 불필요하게 반복하지 않도록 설계하세요. 여러 영역에 공통으로 적용되는 처리는 횡단 관심사(Cross-Cutting Concerns)로 식별하고, 비용 효율성과 추상화의 적절성을 검토한 뒤 AOP 관점에서 분리하세요.",
  },
  {
    id: "dependency-inversion",
    version: 1,
    text: "외부 환경에 대한 의존성은 의존성 역전(Dependency Inversion)을 통해 교체 가능한 경계로 분리하세요. 시계, 프로세스, 데이터베이스 등의 외부 자원에 직접 의존하지 않도록 설계하세요. 가상 시계(Virtual Clock)와 선택적 장애 주입(Targeted Fault Injection)을 활용하여 실제 시간을 기다리거나 외부 장애를 발생시키지 않고도 동작을 제어하고 검증할 수 있어야 합니다.",
  },
  {
    id: "fail-fast-order",
    version: 1,
    text: "검증 절차는 조기 실패(Fail-Fast)와 비용 기반 검사 순서 최적화(Cost-Aware Test Ordering)를 통해 실패 발견 비용을 최소화하세요. 실행 비용이 낮고 빠르게 실패를 판별할 수 있는 검사를 먼저 수행하고, 이를 통과한 경우에만 비용이 높은 검사를 진행하세요.",
  },
  {
    id: "report-status",
    version: 1,
    text: "Report delivered, partial or blocked. Only the verifier says done.",
  },
  {
    id: "check-counts",
    version: 1,
    text: "Report every check with its exit code, how many tests ran, how many failed, the input hash it ran against and until when it stays valid. Exit 0 alone is not a pass.",
  },
  {
    id: "address-line",
    version: 1,
    text: "Start every reply with the address line. A receiver not named in to= answers MISROUTED and does nothing else.",
  },
];

export const ruleTag = (rule: Rule): string => `${rule.id}@${rule.version}`;

export const ruleLine = (rule: Rule): string => `[${ruleTag(rule)}] ${rule.text}`;
