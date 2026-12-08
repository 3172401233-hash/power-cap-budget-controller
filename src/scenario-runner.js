/**
 * Replay a scripted rack power-cap scenario round by round.
 *
 * A scenario is plain JSON (all power values in W):
 * {
 *   title, scenarioId?,
 *   controller: { totalBudgetW, safetyMarginW?, safetyMarginRatio?,
 *                 roundingW?, smoothing?: {...} },
 *   nodes: [ { id, kind, priority, critical?, coolingZone?, coolingLimitW,
 *              ratedPowerW?, standbyW?, taskStatus? } ],
 *   cooling?: { zones?, nodes? },          // baseline cooling state
 *   rounds: [ { at?, budgetW?, nodes: [...observations], cooling?: {...} } ]
 * }
 */

import {
  PowerCapController,
  SCHEMA_REPORT,
  checkRoundInvariants,
} from './power-cap-controller.js';
import { evaluateReport } from './sla-evaluator.js';

export function runScenario(scenario = {}) {
  if (!scenario || typeof scenario !== 'object') {
    throw new Error('[power-cap] 场景必须是 JSON 对象');
  }
  const controllerConfig = scenario.controller ?? {};
  const controller = new PowerCapController({
    ...controllerConfig,
    coolingCapacityW: controllerConfig.coolingCapacityW ?? scenario.coolingCapacityW,
    nodes: scenario.nodes ?? [],
    cooling: scenario.cooling ?? controllerConfig.cooling,
  });

  const roundSpecs = Array.isArray(scenario.rounds) ? scenario.rounds : [];
  if (roundSpecs.length === 0) {
    throw new Error('[power-cap] 场景缺少 rounds 时间线');
  }

  const rounds = [];
  roundSpecs.forEach((spec, index) => {
    if (!spec || typeof spec !== 'object') {
      throw new Error(`[power-cap] 第 ${index + 1} 轮场景必须是对象`);
    }
    const round = controller.allocate({
      round: Number.isInteger(spec.at) ? spec.at : index + 1,
      budgetW: spec.budgetW,
      coolingCapacityW: spec.coolingCapacityW,
      nodes: spec.nodes ?? [],
      cooling: spec.cooling,
    });
    rounds.push(round);
  });

  const report = {
    schema: SCHEMA_REPORT,
    scenarioId: scenario.scenarioId ?? null,
    title: scenario.title ?? 'rack-power-cap-scenario',
    unit: 'W',
    simulated: true,
    summary: buildScenarioSummary(rounds),
    rounds,
    events: rounds.flatMap((round) => round.events),
  };
  report.sla = evaluateReport(report, scenario.sla ?? controllerConfig.sla ?? {});
  return report;
}

export function buildScenarioSummary(rounds) {
  const lastRound = rounds[rounds.length - 1];
  const eventsByType = {};
  const violations = [];
  let burstRounds = 0;
  let coolingFaultRounds = 0;
  let coolingRecoveryRounds = 0;
  let breachCount = 0;

  for (const round of rounds) {
    const invariant = checkRoundInvariants(round);
    if (!invariant.ok) violations.push({ round: round.round, violations: invariant.violations });
    const types = new Set(round.events.map((event) => event.type));
    if (types.has('burst_debounced')) burstRounds += 1;
    if (types.has('cooling_fault')) coolingFaultRounds += 1;
    if (types.has('cooling_recovered')) coolingRecoveryRounds += 1;
    if (types.has('cooling_breach')) breachCount += round.events.filter((e) => e.type === 'cooling_breach').length;
    for (const event of round.events) {
      eventsByType[event.type] = (eventsByType[event.type] ?? 0) + 1;
    }
  }

  return {
    rounds: rounds.length,
    invariantOk: violations.length === 0,
    violations,
    eventsByType,
    burstRounds,
    coolingFaultRounds,
    coolingRecoveryRounds,
    coolingBreachEvents: breachCount,
    finalBudget: lastRound ? lastRound.budget : null,
    finalAllocations: lastRound
      ? Object.fromEntries(lastRound.allocations.map((allocation) => [allocation.nodeId, allocation.allocatedW]))
      : {},
    finalCoolingStatus: lastRound?.cooling.status ?? 'unknown',
  };
}
