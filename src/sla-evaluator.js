import { checkRoundInvariants } from './power-cap-controller.js';

export const SLA_SCHEMA = 'power-cap-budget-controller/sla@1';

export const DEFAULT_SLA_THRESHOLDS = Object.freeze({
  minCriticalThroughputRatio: 0.8,
  maxCriticalDeadlineMissRatio: 0,
  deadlineToleranceW: 0,
  oscillationWindowRounds: 5,
  maxReversalsInWindow: 2,
  reversalDeadbandRatio: 0.02,
  reversalMinDeltaW: 25,
});

const HARD_COOLING_EVENT_TYPES = new Set([
  'cooling_fault',
  'cooling_recovered',
  'cooling_capacity_derate',
  'cooling_capacity_recover',
]);

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function ratio(numerator, denominator) {
  if (denominator <= 0) return 1;
  return numerator / denominator;
}

function roundedRatio(value) {
  return Math.round(value * 10000) / 10000;
}

function allocationForRound(round, nodeId) {
  return (round.allocations ?? []).find((allocation) => allocation.nodeId === nodeId);
}

function isForcedRound(round, nodeId) {
  for (const event of round.events ?? []) {
    if (!HARD_COOLING_EVENT_TYPES.has(event?.type)) continue;
    if (event.nodeId == null) return true;
    if (event.nodeId === nodeId) return true;
    if (event.scope === 'rack') return true;
    if (Array.isArray(event.nodeIds) && event.nodeIds.includes(nodeId)) return true;
  }
  const allocation = allocationForRound(round, nodeId);
  if (allocation?.clampedByCooling === true || allocation?.coolingBudgetClamped === true) return true;
  return Array.isArray(allocation?.reasons)
    && allocation.reasons.some((reason) => reason === 'COOLING_HARD_CLAMP'
      || reason === 'COOLING_BUDGET_HARD_LIMIT');
}

function analyzeStability(node, thresholds) {
  const records = node.records;
  const reversalEvents = [];
  const reversalRounds = [];
  const forcedReversalRounds = [];
  const targetDrivenReversalRounds = [];
  const controllerInducedReversalRounds = [];
  let lastSign = 0;

  for (let index = 1; index < records.length; index += 1) {
    const record = records[index];
    const previous = records[index - 1];
    const deltaW = record.deltaW ?? record.allocatedW - previous.allocatedW;
    const thresholdW = Math.max(
      thresholds.reversalMinDeltaW,
      thresholds.reversalDeadbandRatio
        * Math.max(Math.abs(record.allocatedW), Math.abs(previous.allocatedW)),
    );
    const sign = Math.abs(deltaW) >= thresholdW ? Math.sign(deltaW) : 0;
    record.directionSign = sign;

    if (sign === 0) continue;
    if (lastSign !== 0 && sign !== lastSign) {
      const targetDeltaW = record.targetW - previous.targetW;
      const confirmedDeltaW = record.confirmedDemandW - previous.confirmedDemandW;
      const targetThresholdW = Math.max(
        thresholds.reversalMinDeltaW,
        thresholds.reversalDeadbandRatio
          * Math.max(Math.abs(record.targetW), Math.abs(previous.targetW)),
      );
      const targetDriven = (
        Math.abs(targetDeltaW) >= targetThresholdW && Math.sign(targetDeltaW) === sign
      ) || (
        Math.abs(confirmedDeltaW) >= targetThresholdW
        && Math.sign(confirmedDeltaW) === sign
      );
      const event = {
        index,
        round: record.round,
        forced: record.forcedRound,
        targetDriven,
      };
      reversalEvents.push(event);
      reversalRounds.push(record.round);
      if (record.forcedRound) forcedReversalRounds.push(record.round);
      else if (targetDriven) targetDrivenReversalRounds.push(record.round);
      else controllerInducedReversalRounds.push(record.round);
    }
    lastSign = sign;
  }

  const oscillationRounds = new Set();
  let sustainedOscillation = false;
  const windowSize = Math.max(2, Math.floor(thresholds.oscillationWindowRounds));
  for (let endIndex = 0; endIndex < records.length; endIndex += 1) {
    const startIndex = Math.max(0, endIndex - windowSize + 1);
    const eventsInWindow = reversalEvents.filter((event) =>
      event.index >= startIndex && event.index <= endIndex);
    if (eventsInWindow.length <= thresholds.maxReversalsInWindow) continue;

    const explainedByHardEvent = eventsInWindow.some((event) => event.forced);
    const explainedByDemandTarget = eventsInWindow.some((event) => event.targetDriven);
    if (explainedByHardEvent || explainedByDemandTarget) continue;

    sustainedOscillation = true;
    for (const event of eventsInWindow) oscillationRounds.add(event.round);
  }

  const maxDeltaW = records.reduce((maximum, record) => {
    const delta = record.deltaW ?? 0;
    return Math.max(maximum, Math.abs(delta));
  }, 0);

  return {
    reversals: reversalRounds.length,
    reversalRounds,
    forcedReversals: forcedReversalRounds.length,
    forcedReversalRounds,
    targetDrivenReversals: targetDrivenReversalRounds.length,
    targetDrivenReversalRounds,
    controllerInducedReversals: controllerInducedReversalRounds.length,
    controllerInducedReversalRounds,
    controllerOscillationRounds: [...oscillationRounds].sort((a, b) => a - b),
    sustainedOscillation,
    controllerOscillation: sustainedOscillation,
    maxDeltaW: Math.round(maxDeltaW),
  };
}

function evaluateNode(node, thresholds) {
  const activeRecords = node.records.filter((record) => record.taskStatus === 'running');
  const activeRounds = activeRecords.length;
  const requestedW = activeRecords.reduce((sum, record) => sum + record.requestedDemandW, 0);
  const deadlineDemandW = activeRecords.reduce((sum, record) => sum + record.deadlineDemandW, 0);
  const servedW = activeRecords.reduce((sum, record) =>
    sum + Math.min(record.allocatedW, record.requestedDemandW), 0);
  const feasibleWantedW = activeRecords.reduce((sum, record) => {
    const coolingCeiling = record.coolingLimitW == null ? Infinity : record.coolingLimitW;
    const ratedCeiling = record.ratedPowerW == null ? Infinity : record.ratedPowerW;
    return sum + Math.min(record.requestedDemandW, coolingCeiling, ratedCeiling);
  }, 0);
  const feasibleServedW = activeRecords.reduce((sum, record) => {
    const coolingCeiling = record.coolingLimitW == null ? Infinity : record.coolingLimitW;
    const ratedCeiling = record.ratedPowerW == null ? Infinity : record.ratedPowerW;
    return sum + Math.min(
      record.allocatedW,
      record.requestedDemandW,
      coolingCeiling,
      ratedCeiling,
    );
  }, 0);

  const deadlineMisses = [];
  for (const record of activeRecords) {
    const deficitW = Math.max(0, record.deadlineDemandW - record.allocatedW);
    if (deficitW > thresholds.deadlineToleranceW) {
      deadlineMisses.push({
        round: record.round,
        requestedDemandW: record.deadlineDemandW,
        allocatedW: record.allocatedW,
        deficitW: Math.round(deficitW),
      });
    }
  }

  const stability = analyzeStability(node, thresholds);
  const throughputRatio = ratio(servedW, requestedW);
  const feasibleThroughputRatio = ratio(feasibleServedW, feasibleWantedW);

  return {
    nodeId: node.nodeId,
    critical: node.critical,
    activeRounds,
    requestedW: Math.round(requestedW),
    deadlineDemandW: Math.round(deadlineDemandW),
    servedW: Math.round(servedW),
    feasibleWantedW: Math.round(feasibleWantedW),
    feasibleServedW: Math.round(feasibleServedW),
    rawThroughputRatio: roundedRatio(throughputRatio),
    throughputRatio: roundedRatio(throughputRatio),
    feasibleThroughputRatio: roundedRatio(feasibleThroughputRatio),
    coolingLimitedRounds: activeRecords.filter((record) => record.coolingLimitW != null
      && record.requestedDemandW > record.coolingLimitW).length,
    deadlineMissRounds: deadlineMisses.length,
    deadlineMissRatio: roundedRatio(ratio(deadlineMisses.length, activeRounds)),
    missRounds: deadlineMisses,
    ...stability,
  };
}

function verifyHardConstraints(report) {
  const violations = [];
  for (const round of report.rounds ?? []) {
    const invariant = round.invariants ?? checkRoundInvariants(round);
    if (!invariant.ok) violations.push(...invariant.violations);
    const totalAllocatedW = (round.allocations ?? [])
      .reduce((sum, allocation) => sum + finiteNumber(allocation.allocatedW), 0);
    const coolingCapacityW = round.budget?.coolingCapacityW;
    if (coolingCapacityW != null && totalAllocatedW > coolingCapacityW + 1e-6) {
      violations.push({
        code: 'COOLING_BUDGET_EXCEEDED',
        round: round.round,
        totalAllocatedW,
        coolingCapacityW,
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function evaluateReport(report = {}, options = {}) {
  const thresholds = { ...DEFAULT_SLA_THRESHOLDS, ...options };
  thresholds.minCriticalThroughputRatio = finiteNumber(
    thresholds.minCriticalThroughputRatio, DEFAULT_SLA_THRESHOLDS.minCriticalThroughputRatio);
  thresholds.maxCriticalDeadlineMissRatio = finiteNumber(
    thresholds.maxCriticalDeadlineMissRatio, DEFAULT_SLA_THRESHOLDS.maxCriticalDeadlineMissRatio);

  const nodeOrder = [];
  const nodesById = new Map();

  for (let roundIndex = 0; roundIndex < (report.rounds ?? []).length; roundIndex += 1) {
    const round = report.rounds[roundIndex];
    const roundNumber = finiteNumber(round.round, roundIndex + 1);
    for (const allocation of round.allocations ?? []) {
      const nodeId = String(allocation.nodeId ?? allocation.id ?? `node-${nodeOrder.length + 1}`);
      if (!nodesById.has(nodeId)) {
        const node = { nodeId, critical: Boolean(allocation.critical), records: [] };
        nodesById.set(nodeId, node);
        nodeOrder.push(nodeId);
      }
      const node = nodesById.get(nodeId);
      node.critical = node.critical || Boolean(allocation.critical);
      node.records.push({
        round: roundNumber,
        taskStatus: allocation.taskStatus ?? 'running',
        requestedDemandW: finiteNumber(allocation.requestedDemandW),
        deadlineDemandW: finiteNumber(
          allocation.deadlineDemandW,
          allocation.requestedDemandW ?? 0,
        ),
        allocatedW: finiteNumber(allocation.allocatedW ?? allocation.targetW),
        targetW: finiteNumber(allocation.targetW ?? allocation.allocatedW),
        previousAllocatedW: finiteNumber(allocation.previousAllocatedW, NaN),
        confirmedDemandW: finiteNumber(
          allocation.confirmedDemandW,
          allocation.requestedDemandW ?? 0,
        ),
        coolingLimitW: allocation.coolingLimitW == null
          ? null : finiteNumber(allocation.coolingLimitW),
        ratedPowerW: allocation.ratedPowerW == null ? null : finiteNumber(allocation.ratedPowerW),
        deltaW: typeof allocation.deltaW === 'number' ? allocation.deltaW : null,
        forcedRound: isForcedRound(round, nodeId),
      });
    }
  }

  const nodes = nodeOrder.map((nodeId) => evaluateNode(nodesById.get(nodeId), thresholds));
  const criticalNodes = nodes.filter((node) => node.critical);
  const activeCriticalRounds = criticalNodes.reduce((sum, node) => sum + node.activeRounds, 0);
  const criticalRequestedW = criticalNodes.reduce((sum, node) => sum + node.requestedW, 0);
  const criticalServedW = criticalNodes.reduce((sum, node) => sum + node.servedW, 0);
  const criticalFeasibleWantedW = criticalNodes.reduce((sum, node) => sum + node.feasibleWantedW, 0);
  const criticalFeasibleServedW = criticalNodes.reduce((sum, node) => sum + node.feasibleServedW, 0);
  const criticalDeadlineMissRounds = criticalNodes.reduce(
    (sum, node) => sum + node.deadlineMissRounds, 0);
  const minimumCriticalThroughputRatio = criticalNodes.length === 0
    ? 1 : Math.min(...criticalNodes.map((node) => node.throughputRatio));
  const hardConstraints = verifyHardConstraints(report);

  const criticalThroughputRatio = ratio(criticalServedW, criticalRequestedW);
  const criticalFeasibleThroughputRatio = ratio(
    criticalFeasibleServedW, criticalFeasibleWantedW);
  const criticalDeadlineMissRatio = ratio(criticalDeadlineMissRounds, activeCriticalRounds);
  const criticalThroughputOk = criticalNodes.length > 0
    && criticalThroughputRatio + 1e-9 >= thresholds.minCriticalThroughputRatio
    && minimumCriticalThroughputRatio + 1e-9 >= thresholds.minCriticalThroughputRatio;
  const criticalFeasibleThroughputOk = criticalNodes.length > 0
    && criticalFeasibleThroughputRatio + 1e-9 >= thresholds.minCriticalThroughputRatio;
  const criticalDeadlineOk = criticalDeadlineMissRatio
    <= thresholds.maxCriticalDeadlineMissRatio + 1e-9;
  const stabilityOk = nodes.every((node) => !node.controllerOscillation);
  const hardConstraintOk = hardConstraints.ok;
  const allOk = hardConstraintOk
    && criticalThroughputOk
    && criticalFeasibleThroughputOk
    && criticalDeadlineOk
    && stabilityOk;

  const globalRequestedW = nodes.reduce((sum, node) => sum + node.requestedW, 0);
  const globalServedW = nodes.reduce((sum, node) => sum + node.servedW, 0);
  const globalFeasibleWantedW = nodes.reduce((sum, node) => sum + node.feasibleWantedW, 0);
  const globalFeasibleServedW = nodes.reduce((sum, node) => sum + node.feasibleServedW, 0);
  const globalDeadlineMissRounds = nodes.reduce((sum, node) => sum + node.deadlineMissRounds, 0);
  const globalActiveRounds = nodes.reduce((sum, node) => sum + node.activeRounds, 0);

  return {
    schema: SLA_SCHEMA,
    unit: 'W',
    rounds: report.rounds?.length ?? 0,
    thresholds: {
      minCriticalThroughputRatio: thresholds.minCriticalThroughputRatio,
      maxCriticalDeadlineMissRatio: thresholds.maxCriticalDeadlineMissRatio,
      deadlineToleranceW: thresholds.deadlineToleranceW,
      oscillationWindow: thresholds.oscillationWindowRounds,
      maxReversalsInWindow: thresholds.maxReversalsInWindow,
      reversalDeadbandRatio: thresholds.reversalDeadbandRatio,
      reversalMinDeltaW: thresholds.reversalMinDeltaW,
    },
    nodes,
    critical: {
      configured: criticalNodes.length > 0,
      nodeIds: criticalNodes.map((node) => node.nodeId),
      requestedW: Math.round(criticalRequestedW),
      servedW: Math.round(criticalServedW),
      throughputRatio: roundedRatio(criticalThroughputRatio),
      minimumNodeThroughputRatio: roundedRatio(minimumCriticalThroughputRatio),
      feasibleWantedW: Math.round(criticalFeasibleWantedW),
      feasibleServedW: Math.round(criticalFeasibleServedW),
      feasibleThroughputRatio: roundedRatio(criticalFeasibleThroughputRatio),
      activeRounds: activeCriticalRounds,
      deadlineMissRounds: criticalDeadlineMissRounds,
      deadlineMissRatio: roundedRatio(criticalDeadlineMissRatio),
      controllerInducedReversals: criticalNodes.reduce(
        (sum, node) => sum + node.controllerInducedReversals, 0),
      sustainedOscillation: criticalNodes.some((node) => node.controllerOscillation),
      controllerOscillation: criticalNodes.some((node) => node.controllerOscillation),
    },
    global: {
      requestedW: Math.round(globalRequestedW),
      servedW: Math.round(globalServedW),
      throughputRatio: roundedRatio(ratio(globalServedW, globalRequestedW)),
      feasibleWantedW: Math.round(globalFeasibleWantedW),
      feasibleServedW: Math.round(globalFeasibleServedW),
      feasibleThroughputRatio: roundedRatio(ratio(globalFeasibleServedW, globalFeasibleWantedW)),
      activeRounds: globalActiveRounds,
      deadlineMissRounds: globalDeadlineMissRounds,
      deadlineMissRatio: roundedRatio(ratio(globalDeadlineMissRounds, globalActiveRounds)),
      sustainedOscillation: nodes.some((node) => node.controllerOscillation),
      controllerOscillation: nodes.some((node) => node.controllerOscillation),
      controllerInducedReversals: nodes.reduce(
        (sum, node) => sum + node.controllerInducedReversals, 0),
    },
    hardConstraints,
    acceptance: {
      minCriticalThroughputRatio: thresholds.minCriticalThroughputRatio,
      hardConstraintOk,
      criticalConfigured: criticalNodes.length > 0,
      criticalThroughputOk,
      criticalFeasibleThroughputOk,
      criticalDeadlineOk,
      stabilityOk,
      allOk,
    },
  };
}
