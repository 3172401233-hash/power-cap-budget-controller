/**
 * Rack power-cap budget controller.
 *
 * All power quantities are expressed in watts (W) for one control round.
 * The controller allocates a per-round power cap to every rack node
 * (servers and accelerators) from a shared rack budget.
 *
 * Budget order (see README.md):
 *   1. safety margin is reserved off the total budget and never allocated;
 *   2. hard cooling / nameplate ceilings are applied (non-negotiable);
 *   3. task status gates eligibility (only running nodes draw full demand;
 *      paused nodes keep their standby wattage; queued/completed/failed get 0);
 *   4. critical nodes first, then priority descending (id as tie-break);
 *   5. nodes in the same priority class share the remaining pool
 *      proportionally to confirmed demand (largest-remainder integer watts);
 *   6. unclaimed budget stays as rack headroom.
 *
 * Dynamics against oscillation: raw demand is EWMA-tracked and a material
 * move must be confirmed over `confirmRounds` consecutive rounds; a single
 * burst therefore changes nothing. Commanded caps move with per-round ramp
 * limits, while cooling/budget hard limits are enforced immediately.
 *
 * Zero dependencies. Target runtime: Node.js 24.16.0.
 */

export const SCHEMA_ROUND = 'power-cap-budget-controller/round@1';
export const SCHEMA_PLAN = 'power-cap-budget-controller/plan@1';
export const SCHEMA_REPORT = 'power-cap-budget-controller/report@1';
export const POWER_UNIT = 'W';

export const PRIORITY_TIERS = Object.freeze({
  critical: 1000,
  high: 100,
  normal: 50,
  low: 10,
});

/** Default derate factors when a cooling source reports a fault. */
export const DEFAULT_COOLING_DERATE = Object.freeze({
  degraded: 0.6,
  failed: 0.2,
});

export const DEFAULT_SMOOTHING = Object.freeze({
  ewmaAlpha: 0.5,
  confirmRounds: 2,
  deadbandRatio: 0.02,
  deadbandW: 0,
  burstJumpRatio: 0.25,
  burstMinDeltaW: 50,
  maxRampUpRatio: 0.25,
  maxRampDownRatio: 0.5,
});

export const DEFAULT_CRITICAL_GUARANTEE_RATIO = 0.8;

const STATUS_ALIASES = new Map([
  ['running', 'running'], ['active', 'running'], ['online', 'running'], ['up', 'running'],
  ['healthy', 'running'], ['run', 'running'],
  ['运行', 'running'], ['运行中', 'running'], ['正常运行', 'running'], ['在线', 'running'], ['正常', 'running'],
  ['queued', 'queued'], ['queue', 'queued'], ['pending', 'queued'], ['waiting', 'queued'],
  ['scheduled', 'queued'], ['waiting_for_schedule', 'queued'],
  ['排队', 'queued'], ['排队中', 'queued'], ['等待', 'queued'], ['等待中', 'queued'], ['已排队', 'queued'],
  ['paused', 'paused'], ['pause', 'paused'], ['suspended', 'paused'], ['hold', 'held'], ['held', 'paused'],
  ['暂停', 'paused'], ['已暂停', 'paused'], ['暂停中', 'paused'], ['挂起', 'paused'],
  ['completed', 'completed'], ['complete', 'completed'], ['done', 'completed'], ['finished', 'completed'],
  ['succeeded', 'completed'], ['success', 'completed'],
  ['已完成', 'completed'], ['完成', 'completed'], ['结束', 'completed'],
  ['failed', 'failed'], ['fail', 'failed'], ['error', 'failed'], ['errored', 'failed'],
  ['fault', 'failed'], ['faulted', 'failed'], ['down', 'failed'], ['crash', 'failed'],
  ['失败', 'failed'], ['已失败', 'failed'], ['故障', 'failed'], ['故障中', 'failed'], ['错误', 'failed'],
  ['cancelled', 'cancelled'], ['canceled', 'cancelled'], ['cancel', 'cancelled'],
  ['已取消', 'cancelled'], ['取消', 'cancelled'],
]);

const COOLING_STATUS_ALIASES = new Map([
  ['ok', 'ok'], ['normal', 'ok'], ['healthy', 'ok'], ['good', 'ok'], ['recovered', 'ok'],
  ['recovery', 'ok'], ['recovering', 'ok'], ['online', 'ok'], ['正常', 'ok'], ['恢复', 'ok'], ['已恢复', 'ok'],
  ['degraded', 'degraded'], ['derated', 'degraded'], ['warning', 'degraded'], ['partial', 'degraded'],
  ['throttled', 'degraded'], ['降级', 'degraded'], ['退化', 'degraded'], ['告警', 'degraded'],
  ['failed', 'failed'], ['fault', 'failed'], ['failure', 'failed'], ['down', 'failed'],
  ['off', 'failed'], ['error', 'failed'], ['broken', 'failed'], ['故障', 'failed'], ['失效', 'failed'], ['停机', 'failed'],
]);

const COOLING_STATUS_RANK = Object.freeze({ ok: 0, unknown: 0, degraded: 1, failed: 2 });

export function normalizeTaskStatus(value) {
  if (value == null || value === '') return 'running';
  const key = String(value).trim().toLowerCase();
  return STATUS_ALIASES.get(key) ?? key;
}

export function normalizeCoolingStatus(value) {
  if (value == null || value === '') return 'unknown';
  const key = String(value).trim().toLowerCase();
  return COOLING_STATUS_ALIASES.get(key) ?? 'unknown';
}

export function priorityScore(node = {}) {
  if (typeof node.priority === 'number' && Number.isFinite(node.priority)) return node.priority;
  const tier = node.priorityTier ?? node.tier ?? node.priorityLevel;
  if (typeof tier === 'string') {
    const mapped = PRIORITY_TIERS[tier.trim().toLowerCase()];
    if (mapped != null) return mapped;
  }
  if (typeof tier === 'number' && Number.isFinite(tier)) return tier;
  return PRIORITY_TIERS.normal;
}

export function isCriticalNode(node = {}) {
  if (node.critical === true || node.isCritical === true) return true;
  const tier = String(node.priorityTier ?? node.tier ?? node.priorityLevel ?? '').trim().toLowerCase();
  return tier === 'critical';
}

export function nodeClassOf(node = {}) {
  const kind = String(node.kind ?? node.nodeType ?? node.type ?? 'node').toLowerCase();
  if (/(accelerator|gpu|npu|tpu|asic|加速器|加速卡|显卡)/.test(kind)) return 'accelerator';
  if (/(server|cpu|host|compute|node|服务器|主机|计算节点)/.test(kind)) return 'server';
  return 'other';
}

/** Unit helpers. Canonical internal unit is watt (W). */
export const kwToW = (kw) => Number(kw) * 1000;
export const wToKw = (w) => Number(w) / 1000;

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function assertNonNegativeNumber(value, label) {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`[power-cap] ${label} 必须是非负有限数（功率单位 W），收到: ${String(value)}`);
  }
  return value;
}

function assertPositiveNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`[power-cap] ${label} 必须是正有限数（功率单位 W），收到: ${String(value)}`);
  }
  return value;
}

export function roundWatts(value, quantumW = 1) {
  if (!Number.isFinite(value)) return 0;
  const quantum = quantumW > 0 ? quantumW : 1;
  return Math.round(value / quantum) * quantum;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/**
 * Resolve the effective hard cooling cap for one node.
 *
 * Constraints are combined as the tightest candidate: the node's baseline
 * `coolingLimitW`, a per-node cooling override (absolute `limitW` or
 * `derateRatio`/status), the observation-local `cooling` block, and the
 * node's cooling zone override. A failed/degraded source without an explicit
 * factor applies DEFAULT_COOLING_DERATE.
 */
export function resolveCoolingLimit(configNode = {}, observationNode = {}, coolingState = {}) {
  const candidates = [];
  const baseline = firstNumber(configNode.coolingLimitW, observationNode?.coolingLimitW);
  if (baseline != null) candidates.push(baseline);

  let worstStatus = 'ok';
  let explicitDerate = null;
  let sawUnknownStatus = false;

  const applyOverride = (override) => {
    if (!override || typeof override !== 'object') return;
    const status = normalizeCoolingStatus(override.status);
    if (override.status != null && status === 'unknown') sawUnknownStatus = true;
    if (COOLING_STATUS_RANK[status] > COOLING_STATUS_RANK[worstStatus]) worstStatus = status;
    const absoluteLimit = firstNumber(override.limitW, override.coolingLimitW);
    if (absoluteLimit != null) {
      candidates.push(Math.max(0, absoluteLimit));
      return;
    }
    let factor = firstNumber(override.derateRatio, override.derate);
    if (factor == null) {
      factor = status === 'failed' ? DEFAULT_COOLING_DERATE.failed
        : status === 'degraded' ? DEFAULT_COOLING_DERATE.degraded
          : 1;
    }
    factor = clamp01(factor);
    explicitDerate = factor;
    if (baseline != null && factor < 1) candidates.push(baseline * factor);
  };

  applyOverride(coolingState?.nodes?.[configNode.id]);
  applyOverride(observationNode?.cooling);
  if (configNode.coolingZone) {
    applyOverride(coolingState?.zones?.[configNode.coolingZone]);
  }

  const limitW = candidates.length > 0 ? Math.min(...candidates) : null;
  const coolingLimitW = limitW == null ? null : Math.max(0, Math.round(limitW));
  const derateRatio = baseline != null && baseline > 0 && coolingLimitW != null
    ? Number((coolingLimitW / baseline).toFixed(4))
    : (explicitDerate ?? 1);
  const coolingStatus = worstStatus === 'ok' && sawUnknownStatus ? 'unknown' : worstStatus;
  return { coolingLimitW, coolingStatus, derateRatio };
}

/**
 * Resolve the aggregate rack cooling budget in watts.
 *
 * Node cooling limits describe one node/zone. This separate aggregate value
 * is the total heat-removal capacity available to the whole rack. The tightest
 * explicit current candidate wins; zone `capacityW` values can be summed when
 * they are the only aggregate capacity signals.
 */
export function resolveRackCoolingCapacity(input = {}, options = {}, coolingState = {}) {
  const candidates = [];
  const addCandidate = (value) => {
    const number = firstNumber(value);
    if (number != null && Number.isFinite(number) && number >= 0) candidates.push(number);
  };

  addCandidate(input.coolingCapacityW);
  addCandidate(input.coolingBudgetW);
  addCandidate(input.rackCoolingCapacityW);
  addCandidate(input.rackCoolingLimitW);
  addCandidate(input.cooling?.capacityW);
  addCandidate(input.cooling?.capacity);
  addCandidate(input.cooling?.rackCapacityW);
  addCandidate(input.cooling?.totalCapacityW);
  addCandidate(input.cooling?.coolingBudgetW);
  addCandidate(input.cooling?.limitW);

  addCandidate(options.coolingCapacityW);
  addCandidate(options.coolingBudgetW);
  addCandidate(options.rackCoolingCapacityW);
  addCandidate(options.cooling?.capacityW);
  addCandidate(options.cooling?.rackCapacityW);

  addCandidate(coolingState?.capacityW);
  addCandidate(coolingState?.rackCapacityW);
  addCandidate(coolingState?.totalCapacityW);
  addCandidate(coolingState?.coolingBudgetW);

  const zones = coolingState?.zones ?? input.cooling?.zones ?? options.cooling?.zones;
  if (zones && typeof zones === 'object') {
    let zoneCapacitySum = 0;
    let foundZoneCapacity = false;
    for (const zone of Object.values(zones)) {
      const zoneCapacity = firstNumber(zone?.capacityW, zone?.coolingCapacityW);
      if (zoneCapacity != null) {
        zoneCapacitySum += Math.max(0, zoneCapacity);
        foundZoneCapacity = true;
      }
    }
    if (foundZoneCapacity) candidates.push(zoneCapacitySum);
  }

  if (candidates.length === 0) return null;
  return Math.max(0, Math.round(Math.min(...candidates)));
}

/**
 * One-shot, stateless allocation for a single round.
 *
 * `nodes[].demandW` (or requestedPowerW/measuredPowerW) is the demand signal
 * for this round; the controller class applies temporal debouncing before
 * calling this planner. Returns target caps (pre-smoothing) plus budget and
 * reason details.
 */
export function planAllocation(input = {}) {
  const totalBudgetW = assertPositiveNumber(
    firstNumber(input.totalBudgetW, input.budgetW), 'totalBudgetW',
  );
  const safetyMarginRatio = input.safetyMarginRatio ?? 0.05;
  if (typeof safetyMarginRatio !== 'number' || !Number.isFinite(safetyMarginRatio)
    || safetyMarginRatio < 0 || safetyMarginRatio >= 1) {
    throw new Error('[power-cap] safetyMarginRatio 必须在 [0, 1) 区间');
  }
  const safetyMarginW = input.safetyMarginW != null
    ? assertNonNegativeNumber(input.safetyMarginW, 'safetyMarginW')
    : totalBudgetW * safetyMarginRatio;
  if (safetyMarginW > totalBudgetW + 1e-9) {
    throw new Error('[power-cap] 安全余量不能超过总预算');
  }
  const quantumW = input.roundingW ?? 1;
  if (typeof quantumW !== 'number' || !Number.isFinite(quantumW) || quantumW <= 0) {
    throw new Error('[power-cap] roundingW 必须是正数');
  }
  const allocatableBudgetW = Math.floor((totalBudgetW - safetyMarginW) / quantumW) * quantumW;
  const criticalGuaranteeRatio = input.criticalGuaranteeRatio ?? DEFAULT_CRITICAL_GUARANTEE_RATIO;
  if (typeof criticalGuaranteeRatio !== 'number' || !Number.isFinite(criticalGuaranteeRatio)
    || criticalGuaranteeRatio < 0 || criticalGuaranteeRatio > 1) {
    throw new Error('[power-cap] criticalGuaranteeRatio 必须在 [0,1] 区间');
  }
  const coolingSafetyMarginRatio = input.coolingSafetyMarginRatio ?? 0;
  if (typeof coolingSafetyMarginRatio !== 'number' || !Number.isFinite(coolingSafetyMarginRatio)
    || coolingSafetyMarginRatio < 0 || coolingSafetyMarginRatio >= 1) {
    throw new Error('[power-cap] coolingSafetyMarginRatio 必须在 [0,1) 区间');
  }
  const coolingCapacityW = resolveRackCoolingCapacity(
    input,
    {},
    input.cooling ?? { zones: {}, nodes: {} },
  );
  const coolingSafetyMarginW = coolingCapacityW == null
    ? 0
    : roundWatts(coolingCapacityW * coolingSafetyMarginRatio, quantumW);
  const coolingPoolW = coolingCapacityW == null
    ? allocatableBudgetW
    : Math.max(0, roundWatts(coolingCapacityW - coolingSafetyMarginW, quantumW));
  const effectivePoolW = Math.min(allocatableBudgetW, coolingPoolW);

  const rawNodes = Array.isArray(input.nodes) ? input.nodes : [];
  if (rawNodes.length === 0) throw new Error('[power-cap] planAllocation 至少需要一个节点');
  const coolingState = input.cooling ?? { zones: {}, nodes: {} };

  const entries = rawNodes.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`[power-cap] 第 ${index + 1} 个节点必须是对象`);
    }
    const id = String(raw.id ?? raw.nodeId ?? `node-${index}`);
    const status = normalizeTaskStatus(raw.taskStatus);
    const cooling = resolveCoolingLimit(raw, raw, coolingState);
    const ratedPowerW = firstNumber(raw.ratedPowerW, raw.maxPowerW, raw.nameplatePowerW) ?? null;
    const ceilingCandidates = [cooling.coolingLimitW, ratedPowerW].filter((v) => v != null);
    const ceilingW = ceilingCandidates.length ? Math.min(...ceilingCandidates) : null;

    const rawDemandW = firstNumber(
      raw.demandW, raw.requestedPowerW, raw.requestedDemandW, raw.powerW, raw.measuredPowerW,
    ) ?? 0;
    if (rawDemandW < 0) throw new Error(`[power-cap] 节点 ${id} 需求功率不能为负`);

    let demandUsedW = rawDemandW;
    let eligible = false;
    let wantW = 0;
    if (status === 'running') {
      eligible = true;
      wantW = ceilingW == null ? rawDemandW : Math.min(rawDemandW, ceilingW);
    } else if (status === 'paused') {
      demandUsedW = firstNumber(raw.standbyW, raw.standbyPowerW) ?? 0;
      if (demandUsedW < 0) throw new Error(`[power-cap] 节点 ${id} standbyW 不能为负`);
      eligible = true;
      wantW = ceilingW == null ? demandUsedW : Math.min(demandUsedW, ceilingW);
    }
    const criticalFloorRatio = clamp01(
      firstNumber(raw.criticalGuaranteeRatio, raw.criticalMinimumRatio) ?? criticalGuaranteeRatio,
    );
    const guaranteeW = status === 'running' && isCriticalNode(raw)
      ? roundWatts(wantW * criticalFloorRatio, quantumW)
      : 0;

    return {
      id,
      raw,
      label: raw.label ?? raw.name ?? id,
      kind: raw.kind ?? raw.nodeKind ?? 'node',
      nodeClass: nodeClassOf(raw),
      status,
      priority: priorityScore(raw),
      critical: isCriticalNode(raw),
      cooling,
      ratedPowerW,
      ceilingW,
      rawDemandW,
      demandUsedW,
      eligible,
      wantW,
      groupConstrained: false,
      criticalFloorRatio,
      guaranteeW,
    };
  });

  // Priority classes: critical class first, then numeric priority desc.
  // Members of one class share proportionally to demand.
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.eligible) continue;
    const key = `${entry.critical ? 'critical' : 'normal'}::${entry.priority}`;
    if (!groups.has(key)) {
      groups.set(key, { critical: entry.critical, priority: entry.priority, members: [] });
    }
    groups.get(key).members.push(entry);
  }
  const sortedGroups = [...groups.values()].sort((a, b) => {
    if (a.critical !== b.critical) return a.critical ? -1 : 1;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return 0;
  });
  for (const group of sortedGroups) {
    group.members.sort((a, b) => a.id.localeCompare(b.id));
  }

  const poolQ = Math.round(effectivePoolW / quantumW);
  const targetById = new Map();
  for (const entry of entries) {
    targetById.set(entry.id, 0);
    entry.guaranteedW = 0;
  }
  let remainingBudgetQ = poolQ;

  for (const group of sortedGroups) {
    const ids = group.members.map((entry) => entry.id);
    const floorQ = group.critical
      ? group.members.map((entry) => Math.round(entry.guaranteeW / quantumW))
      : group.members.map(() => 0);
    const floorTotalQ = floorQ.reduce((sum, value) => sum + value, 0);
    const initialQ = floorTotalQ <= remainingBudgetQ
      ? floorQ
      : allocateQuantum(remainingBudgetQ, floorQ, ids);
    const initialUsedQ = initialQ.reduce((sum, value) => sum + value, 0);
    group.members.forEach((entry, index) => {
      entry.guaranteedW = initialQ[index] * quantumW;
      targetById.set(entry.id, entry.guaranteedW);
    });

    const groupRemainingQ = remainingBudgetQ - initialUsedQ;
    const wantsQ = group.members.map((entry, index) =>
      Math.max(0, Math.round(entry.wantW / quantumW) - initialQ[index]));
    const grantsQ = allocateQuantum(groupRemainingQ, wantsQ, ids);
    const groupDemandQ = wantsQ.reduce((sum, value) => sum + value, 0);
    const constrained = groupRemainingQ < groupDemandQ && groupDemandQ > 0;
    group.members.forEach((entry, index) => {
      const targetW = (initialQ[index] + grantsQ[index]) * quantumW;
      targetById.set(entry.id, targetW);
      entry.groupConstrained = constrained && group.members.length > 1
        && targetW < entry.wantW - 1e-9;
    });
    remainingBudgetQ -= initialUsedQ + grantsQ.reduce((sum, value) => sum + value, 0);
  }

  const allocations = entries.map((entry) => {
    const targetW = targetById.get(entry.id) ?? 0;
    const budgetConstrained = entry.eligible && targetW < entry.wantW - 1e-9;
    const demandMet = entry.eligible && targetW >= entry.wantW - 1e-9;
    const reasons = buildReasons(entry, targetW, budgetConstrained);
    if ((entry.guaranteedW ?? 0) > 0) reasons.push('CRITICAL_SLA_GUARANTEE');
    return {
      nodeId: entry.id,
      label: entry.label,
      kind: entry.kind,
      nodeClass: entry.nodeClass,
      taskStatus: entry.status,
      priority: entry.priority,
      critical: entry.critical,
      requestedDemandW: roundWatts(entry.rawDemandW, quantumW),
      demandUsedW: roundWatts(entry.demandUsedW, quantumW),
      measuredPowerW: firstNumber(entry.raw.measuredPowerW, entry.raw.powerW) ?? null,
      coolingLimitW: entry.cooling.coolingLimitW,
      coolingStatus: entry.cooling.coolingStatus,
      derateRatio: entry.cooling.derateRatio,
      ratedPowerW: entry.ratedPowerW,
      ceilingW: entry.ceilingW,
      targetW,
      wantW: roundWatts(entry.wantW, quantumW),
      guaranteedW: roundWatts(entry.guaranteedW ?? 0, quantumW),
      criticalFloorRatio: entry.criticalFloorRatio ?? 0,
      budgetConstrained,
      demandMet,
      reasons,
    };
  });

  const totalTargetW = allocations.reduce((sum, allocation) => sum + allocation.targetW, 0);
  const coolingStatus = entries.reduce((worst, entry) => (
    COOLING_STATUS_RANK[entry.cooling.coolingStatus] > COOLING_STATUS_RANK[worst]
      ? entry.cooling.coolingStatus : worst
  ), 'ok');

  return {
    schema: SCHEMA_PLAN,
    unit: POWER_UNIT,
    budget: {
      totalBudgetW,
      safetyMarginW: roundWatts(safetyMarginW, quantumW),
      safetyMarginRatio: safetyMarginRatio,
      allocatableBudgetW,
      coolingCapacityW,
      coolingSafetyMarginW: roundWatts(coolingSafetyMarginW, quantumW),
      effectivePoolW,
      totalTargetW: roundWatts(totalTargetW, quantumW),
      unusedBudgetW: roundWatts(effectivePoolW - totalTargetW, quantumW),
      unusedElectricalBudgetW: roundWatts(allocatableBudgetW - totalTargetW, quantumW),
      headroomW: roundWatts(totalBudgetW - totalTargetW, quantumW),
    },
    cooling: { status: coolingStatus },
    allocations,
  };
}

/**
 * Largest-remainder proportional allocation in integer quantum units.
 * When budget covers all wants every member gets its want; otherwise shares
 * are proportional to wants and leftover quanta go to the largest fractional
 * remainders (id tie-break for determinism).
 */
function allocateQuantum(budgetQ, wantsQ, ids) {
  const count = wantsQ.length;
  const grants = new Array(count).fill(0);
  const totalWantQ = wantsQ.reduce((sum, value) => sum + value, 0);
  if (budgetQ <= 0 || totalWantQ <= 0) return grants;
  if (budgetQ >= totalWantQ) return wantsQ.slice();

  const exact = wantsQ.map((want) => (budgetQ * want) / totalWantQ);
  const floors = exact.map((value) => Math.floor(value));
  const leftoverQ = budgetQ - floors.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => (b.fraction - a.fraction) || ids[a.index].localeCompare(ids[b.index]));
  for (let index = 0; index < leftoverQ; index += 1) {
    grants[order[index].index] = floors[order[index].index] + 1;
  }
  for (let index = 0; index < count; index += 1) {
    if (grants[index] === 0 && leftoverQ === 0) grants[index] = floors[index];
    else if (grants[index] === 0) grants[index] = floors[index];
  }
  return grants;
}

function buildReasons(entry, targetW, budgetConstrained) {
  const reasons = [];
  switch (entry.status) {
    case 'queued': reasons.push('TASK_QUEUED_NO_ALLOCATION'); break;
    case 'completed': reasons.push('TASK_COMPLETED_NO_ALLOCATION'); break;
    case 'failed': reasons.push('TASK_FAILED_SAFE_OFF'); break;
    case 'cancelled': reasons.push('TASK_CANCELLED_NO_ALLOCATION'); break;
    case 'paused': reasons.push('TASK_PAUSED_STANDBY'); break;
    default: break;
  }
  if (entry.cooling.coolingLimitW != null && entry.rawDemandW > entry.cooling.coolingLimitW + 1e-9) {
    reasons.push('COOLING_LIMIT_CAPPED');
  }
  if (entry.ratedPowerW != null && entry.rawDemandW > entry.ratedPowerW + 1e-9) {
    reasons.push('RATED_POWER_CAPPED');
  }
  if (budgetConstrained) {
    reasons.push(entry.groupConstrained ? 'PRIORITY_GROUP_PROPORTIONAL_SHARE' : 'BUDGET_PRIORITY_WATERFALL');
  } else if (entry.eligible) {
    reasons.push('DEMAND_FULLY_MET');
  }
  reasons.push('BUDGET_ORDER_SAFETY_MARGIN_FIRST');
  return reasons;
}

/** Verify the hard invariants of a round report. */
export function checkRoundInvariants(round) {
  const violations = [];
  const budget = round.budget ?? {};
  const allocations = Array.isArray(round.allocations) ? round.allocations : [];
  const effectiveW = (allocation) => allocation.allocatedW ?? allocation.targetW ?? 0;
  const totalAllocatedW = allocations.reduce((sum, allocation) => sum + effectiveW(allocation), 0);
  const hardPoolW = budget.effectivePoolW ?? budget.allocatableBudgetW ?? 0;
  if (totalAllocatedW > hardPoolW + 1e-6) {
    violations.push({
      code: 'BUDGET_EXCEEDED',
      totalAllocatedW,
      allocatableBudgetW: budget.allocatableBudgetW ?? null,
      effectivePoolW: budget.effectivePoolW ?? null,
    });
  }
  if (budget.coolingCapacityW != null
    && totalAllocatedW > budget.coolingCapacityW + 1e-6) {
    violations.push({
      code: 'COOLING_BUDGET_EXCEEDED',
      totalAllocatedW,
      coolingCapacityW: budget.coolingCapacityW,
    });
  }
  if (totalAllocatedW + (budget.safetyMarginW ?? 0) > (budget.totalBudgetW ?? 0) + 1e-6) {
    violations.push({
      code: 'TOTAL_BUDGET_WITH_MARGIN_EXCEEDED',
      totalAllocatedW,
      safetyMarginW: budget.safetyMarginW,
      totalBudgetW: budget.totalBudgetW,
    });
  }
  for (const allocation of allocations) {
    const watts = effectiveW(allocation);
    if (watts < 0) {
      violations.push({ code: 'NEGATIVE_ALLOCATION', nodeId: allocation.nodeId });
    }
    if (allocation.coolingLimitW != null
      && watts > allocation.coolingLimitW + 1e-6) {
      violations.push({
        code: 'COOLING_LIMIT_EXCEEDED',
        nodeId: allocation.nodeId,
        allocatedW: watts,
        coolingLimitW: allocation.coolingLimitW,
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

function normalizeSmoothing(input) {
  const smoothing = { ...DEFAULT_SMOOTHING, ...(input ?? {}) };
  const ratios = ['ewmaAlpha', 'deadbandRatio', 'burstJumpRatio', 'maxRampUpRatio', 'maxRampDownRatio'];
  for (const key of ratios) {
    if (typeof smoothing[key] !== 'number' || !Number.isFinite(smoothing[key])
      || smoothing[key] < 0 || smoothing[key] > 1) {
      throw new Error(`[power-cap] smoothing.${key} 必须是 [0,1] 内的数`);
    }
  }
  if (smoothing.ewmaAlpha === 0) {
    throw new Error('[power-cap] smoothing.ewmaAlpha 必须大于 0');
  }
  if (!Number.isInteger(smoothing.confirmRounds) || smoothing.confirmRounds < 1) {
    throw new Error('[power-cap] smoothing.confirmRounds 必须是 >=1 的整数');
  }
  if (typeof smoothing.burstMinDeltaW !== 'number' || smoothing.burstMinDeltaW < 0) {
    throw new Error('[power-cap] smoothing.burstMinDeltaW 必须是非负数');
  }
  if (typeof smoothing.deadbandW !== 'number' || smoothing.deadbandW < 0) {
    throw new Error('[power-cap] smoothing.deadbandW 必须是非负数');
  }
  return smoothing;
}

function normalizeNodeConfig(raw, index) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`[power-cap] 第 ${index + 1} 个节点配置必须是对象`);
  }
  const id = raw.id ?? raw.nodeId;
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error(`[power-cap] 节点缺少有效 id: ${JSON.stringify(raw.id ?? raw.nodeId)}`);
  }
  const coolingLimitW = assertNonNegativeNumber(
    firstNumber(raw.coolingLimitW, raw.coolingCapW), `节点 ${id} coolingLimitW`,
  );
  const ratedPowerW = assertNonNegativeNumber(
    firstNumber(raw.ratedPowerW, raw.maxPowerW, raw.nameplatePowerW), `节点 ${id} ratedPowerW`,
  );
  const standbyW = assertNonNegativeNumber(raw.standbyW ?? raw.standbyPowerW ?? 0, `节点 ${id} standbyW`) ?? 0;
  const initialCapW = assertNonNegativeNumber(raw.initialCapW, `节点 ${id} initialCapW`);
  return {
    id: id.trim(),
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id.trim(),
    kind: raw.kind ?? raw.nodeKind ?? 'node',
    priority: priorityScore(raw),
    critical: isCriticalNode(raw),
    coolingZone: raw.coolingZone ?? raw.zone ?? null,
    coolingLimitW: coolingLimitW ?? null,
    ratedPowerW: ratedPowerW ?? null,
    standbyW,
    initialCapW: initialCapW ?? null,
    taskStatus: normalizeTaskStatus(raw.taskStatus ?? 'running'),
    defaultDemandW: firstNumber(raw.demandW, raw.defaultDemandW) ?? 0,
  };
}

/**
 * Stateful round-by-round controller.
 *
 * ```js
 * const controller = new PowerCapController({ totalBudgetW: 10000, nodes: [...] });
 * const round = controller.allocate({ nodes: [{ id, measuredPowerW, taskStatus }], cooling });
 * ```
 */
export class PowerCapController {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') {
      throw new Error('[power-cap] 控制器配置必须是对象');
    }
    this.totalBudgetW = assertPositiveNumber(
      firstNumber(options.totalBudgetW, options.budgetW), 'totalBudgetW',
    );
    this.safetyMarginW = options.safetyMarginW != null
      ? assertNonNegativeNumber(options.safetyMarginW, 'safetyMarginW')
      : undefined;
    this.safetyMarginRatio = options.safetyMarginRatio ?? 0.05;
    if (typeof this.safetyMarginRatio !== 'number' || !Number.isFinite(this.safetyMarginRatio)
      || this.safetyMarginRatio < 0 || this.safetyMarginRatio >= 1) {
      throw new Error('[power-cap] safetyMarginRatio 必须在 [0, 1) 区间');
    }
    this.roundingW = options.roundingW ?? 1;
    if (typeof this.roundingW !== 'number' || !Number.isFinite(this.roundingW) || this.roundingW <= 0) {
      throw new Error('[power-cap] roundingW 必须是正数');
    }
    this.smoothing = normalizeSmoothing(options.smoothing);
    this.coolingBaseline = options.cooling ?? { zones: {}, nodes: {} };
    const configuredCoolingCapacityW = firstNumber(
      options.coolingCapacityW,
      options.coolingBudgetW,
      options.rackCoolingCapacityW,
    );
    this.coolingCapacityW = configuredCoolingCapacityW == null
      ? null
      : assertNonNegativeNumber(configuredCoolingCapacityW, 'coolingCapacityW');
    this.coolingSafetyMarginRatio = options.coolingSafetyMarginRatio ?? 0;
    if (typeof this.coolingSafetyMarginRatio !== 'number'
      || !Number.isFinite(this.coolingSafetyMarginRatio)
      || this.coolingSafetyMarginRatio < 0 || this.coolingSafetyMarginRatio >= 1) {
      throw new Error('[power-cap] coolingSafetyMarginRatio 必须在 [0,1) 区间');
    }
    this.criticalGuaranteeRatio = options.criticalGuaranteeRatio ?? DEFAULT_CRITICAL_GUARANTEE_RATIO;
    if (typeof this.criticalGuaranteeRatio !== 'number'
      || !Number.isFinite(this.criticalGuaranteeRatio)
      || this.criticalGuaranteeRatio < 0 || this.criticalGuaranteeRatio > 1) {
      throw new Error('[power-cap] criticalGuaranteeRatio 必须在 [0,1] 区间');
    }

    this.nodes = new Map();
    const configuredNodes = Array.isArray(options.nodes) ? options.nodes : [];
    if (configuredNodes.length === 0) {
      throw new Error('[power-cap] 至少需要配置一个节点');
    }
    configuredNodes.forEach((raw, index) => {
      const config = normalizeNodeConfig(raw, index);
      if (this.nodes.has(config.id)) {
        throw new Error(`[power-cap] 节点 id 重复: ${config.id}`);
      }
      this.nodes.set(config.id, config);
    });

    this.trackers = new Map();
    this.lastCooling = new Map();
    this.lastObservations = new Map();
    this.lastRackCoolingCapacityW = this.coolingCapacityW;
    this.reports = [];
    this.roundNumber = 0;
  }

  /** Reset all per-node history while keeping configuration. */
  reset() {
    this.trackers.clear();
    this.lastCooling.clear();
    this.lastObservations.clear();
    this.lastRackCoolingCapacityW = this.coolingCapacityW;
    this.reports = [];
    this.roundNumber = 0;
  }

  getHistory() {
    return this.reports;
  }

  allocate(input = {}) {
    if (!input || typeof input !== 'object') {
      throw new Error('[power-cap] allocate 输入必须是对象');
    }
    this.roundNumber += 1;
    const round = Number.isInteger(input.round) && input.round > 0 ? input.round : this.roundNumber;

    const budgetTotalW = assertPositiveNumber(
      firstNumber(input.totalBudgetW, input.budgetW, this.totalBudgetW), 'round budgetW',
    );
    const safetyMarginW = this.safetyMarginW != null
      ? this.safetyMarginW
      : budgetTotalW * this.safetyMarginRatio;
    if (safetyMarginW > budgetTotalW + 1e-9) {
      throw new Error('[power-cap] 安全余量不能超过本轮总预算');
    }
    const quantum = this.roundingW;
    const allocatableBudgetW = Math.floor((budgetTotalW - safetyMarginW) / quantum) * quantum;

    const observationsById = new Map();
    for (const observation of Array.isArray(input.nodes) ? input.nodes : []) {
      const id = observation?.id ?? observation?.nodeId;
      if (!this.nodes.has(id)) {
        throw new Error(`[power-cap] 本轮观测包含未在配置中声明的节点: ${String(id)}`);
      }
      observationsById.set(id, observation);
    }
    const coolingState = input.cooling ?? this.coolingBaseline;
    const rackCoolingCapacityW = resolveRackCoolingCapacity(input, this, coolingState);
    const events = [];
    const plannerNodes = [];
    const resolved = new Map();

    if (rackCoolingCapacityW != null
      && this.lastRackCoolingCapacityW != null
      && rackCoolingCapacityW !== this.lastRackCoolingCapacityW) {
      const derated = rackCoolingCapacityW < this.lastRackCoolingCapacityW;
      events.push({
        round,
        type: derated ? 'cooling_capacity_derate' : 'cooling_capacity_recover',
        severity: derated ? 'critical' : 'info',
        scope: 'rack',
        nodeIds: [...this.nodes.keys()],
        fromCapacityW: this.lastRackCoolingCapacityW,
        toCapacityW: rackCoolingCapacityW,
        message: derated
          ? `机柜冷却预算下降：${this.lastRackCoolingCapacityW} W → ${rackCoolingCapacityW} W，本轮按冷却硬池重新分配`
          : `机柜冷却预算恢复：${this.lastRackCoolingCapacityW} W → ${rackCoolingCapacityW} W，分配按爬坡恢复`,
      });
    }
    this.lastRackCoolingCapacityW = rackCoolingCapacityW ?? this.lastRackCoolingCapacityW;

    for (const config of this.nodes.values()) {
      const observation = observationsById.get(config.id)
        ?? this.lastObservations.get(config.id)
        ?? {};
      this.lastObservations.set(config.id, observation);

      const status = normalizeTaskStatus(observation.taskStatus ?? config.taskStatus);
      const measuredPowerW = firstNumber(observation.measuredPowerW, observation.powerW) ?? null;
      const rawDemandW = firstNumber(
        observation.demandW,
        observation.requestedPowerW,
        observation.requestedDemandW,
        observation.measuredPowerW,
        observation.powerW,
      ) ?? config.defaultDemandW;

      const tracker = this.trackers.get(config.id) ?? {
        capW: config.initialCapW,
        confirmedDemandW: null,
        smoothedDemandW: null,
        pendingDirection: null,
        pendingRounds: 0,
        pendingSumW: 0,
        burstCount: 0,
      };
      this.trackers.set(config.id, tracker);

      const smoothing = this.smoothing;
      tracker.smoothedDemandW = tracker.smoothedDemandW == null
        ? rawDemandW
        : smoothing.ewmaAlpha * rawDemandW
          + (1 - smoothing.ewmaAlpha) * tracker.smoothedDemandW;
      if (tracker.confirmedDemandW == null) {
        tracker.confirmedDemandW = rawDemandW;
      }

      const confirmedDemandW = tracker.confirmedDemandW;
      const deadbandW = Math.max(
        smoothing.deadbandW,
        smoothing.deadbandRatio * confirmedDemandW,
      );
      let direction = 0;
      if (rawDemandW > confirmedDemandW + deadbandW) direction = 1;
      else if (rawDemandW < confirmedDemandW - deadbandW) direction = -1;

      if (direction === 0) {
        tracker.pendingDirection = null;
        tracker.pendingRounds = 0;
        tracker.pendingSumW = 0;
      } else if (tracker.pendingDirection === direction) {
        tracker.pendingRounds += 1;
        tracker.pendingSumW += rawDemandW;
      } else {
        tracker.pendingDirection = direction;
        tracker.pendingRounds = 1;
        tracker.pendingSumW = rawDemandW;
      }

      const burstThresholdW = Math.max(
        smoothing.burstMinDeltaW,
        confirmedDemandW * smoothing.burstJumpRatio,
      );
      if (rawDemandW > confirmedDemandW + burstThresholdW
        && tracker.pendingRounds < smoothing.confirmRounds) {
        tracker.burstCount += 1;
        events.push({
          round,
          type: 'burst_debounced',
          severity: 'info',
          nodeId: config.id,
          message: `单次功率突增 ${Math.round(rawDemandW)} W（确认基线 ${Math.round(confirmedDemandW)} W），经防抖本轮不调整分配`,
          rawDemandW: Math.round(rawDemandW),
          confirmedDemandW: Math.round(confirmedDemandW),
          burstCount: tracker.burstCount,
        });
      }

      if (tracker.pendingRounds >= smoothing.confirmRounds) {
        const promotedDemandW = tracker.pendingSumW / tracker.pendingRounds;
        const previousConfirmedW = Math.round(tracker.confirmedDemandW);
        tracker.confirmedDemandW = roundWatts(promotedDemandW, quantum);
        tracker.pendingDirection = null;
        tracker.pendingRounds = 0;
        tracker.pendingSumW = 0;
        if (tracker.confirmedDemandW !== previousConfirmedW) {
          events.push({
            round,
            type: 'demand_settled',
            severity: 'info',
            nodeId: config.id,
            message: `需求连续 ${smoothing.confirmRounds} 轮确认，基线更新为 ${tracker.confirmedDemandW} W`,
            fromDemandW: previousConfirmedW,
            toDemandW: tracker.confirmedDemandW,
          });
        }
      }

      const cooling = resolveCoolingLimit(config, observation, coolingState);
      const previousCooling = this.lastCooling.get(config.id);
      if (previousCooling
        && (previousCooling.coolingLimitW !== cooling.coolingLimitW
          || previousCooling.coolingStatus !== cooling.coolingStatus)) {
        const isFault = cooling.coolingStatus === 'failed' || cooling.coolingStatus === 'degraded';
        events.push({
          round,
          type: isFault ? 'cooling_fault' : 'cooling_recovered',
          severity: isFault ? 'warning' : 'info',
          nodeId: config.id,
          coolingZone: config.coolingZone,
          coolingStatus: cooling.coolingStatus,
          derateRatio: cooling.derateRatio,
          fromCoolingLimitW: previousCooling.coolingLimitW,
          toCoolingLimitW: cooling.coolingLimitW,
          message: isFault
            ? `冷却${cooling.coolingStatus === 'failed' ? '故障' : '降级'}：${config.label} 冷却上限 ${previousCooling.coolingLimitW ?? '∞'} W → ${cooling.coolingLimitW ?? '∞'} W，立即硬钳位`
            : `冷却恢复：${config.label} 冷却上限恢复为 ${cooling.coolingLimitW ?? '∞'} W，分配按爬坡速率回升`,
        });
      }
      this.lastCooling.set(config.id, cooling);

      if (measuredPowerW != null && cooling.coolingLimitW != null
        && measuredPowerW > cooling.coolingLimitW + 1e-9) {
        events.push({
          round,
          type: 'cooling_breach',
          severity: 'critical',
          nodeId: config.id,
          message: `实测 ${Math.round(measuredPowerW)} W 超过冷却上限 ${cooling.coolingLimitW} W，已下发硬上限并要求节流`,
          measuredPowerW: Math.round(measuredPowerW),
          coolingLimitW: cooling.coolingLimitW,
          excessW: roundWatts(measuredPowerW - cooling.coolingLimitW),
        });
      }

      const demandForPlanner = status === 'running'
        ? tracker.confirmedDemandW
        : status === 'paused'
          ? config.standbyW
          : 0;

      resolved.set(config.id, {
        config, observation, status, measuredPowerW, rawDemandW, cooling, demandForPlanner,
      });
      plannerNodes.push({
        id: config.id,
        label: config.label,
        kind: config.kind,
        priority: config.priority,
        critical: config.critical,
        taskStatus: status,
        demandW: demandForPlanner,
        measuredPowerW: measuredPowerW ?? undefined,
        coolingLimitW: cooling.coolingLimitW ?? undefined,
        ratedPowerW: config.ratedPowerW ?? undefined,
        standbyW: config.standbyW,
      });
    }

    const plan = planAllocation({
      totalBudgetW: budgetTotalW,
      safetyMarginW: this.safetyMarginW,
      safetyMarginRatio: this.safetyMarginRatio,
      roundingW: quantum,
      coolingCapacityW: rackCoolingCapacityW ?? undefined,
      coolingSafetyMarginRatio: this.coolingSafetyMarginRatio,
      criticalGuaranteeRatio: this.criticalGuaranteeRatio,
      nodes: plannerNodes,
    });
    const plannedById = new Map(plan.allocations.map((allocation) => [allocation.nodeId, allocation]));

    const commands = new Map();
    for (const [id, context] of resolved) {
      const targetW = plannedById.get(id).targetW;
      const tracker = this.trackers.get(id);
      const previousCapW = tracker.capW;
      const smoothingConfig = this.smoothing;

      let commandedW;
      let rampLimited = false;
      if (context.status !== 'running') {
        // Task lifecycle transitions (queued/completed/failed/cancelled/paused)
        // are authoritative status gates: move directly to the status-defined
        // target instead of smoothing a workload that no longer runs.
        commandedW = targetW;
      } else if (previousCapW == null) {
        commandedW = targetW;
      } else if (targetW > previousCapW) {
        const stepW = Math.max(
          quantum,
          Math.ceil((Math.max(previousCapW, targetW) * smoothingConfig.maxRampUpRatio) / quantum) * quantum,
        );
        commandedW = Math.min(targetW, previousCapW + stepW);
        rampLimited = commandedW < targetW - 1e-9;
      } else if (targetW < previousCapW) {
        const stepW = Math.max(
          quantum,
          Math.ceil((previousCapW * smoothingConfig.maxRampDownRatio) / quantum) * quantum,
        );
        commandedW = Math.max(targetW, previousCapW - stepW);
        rampLimited = commandedW > targetW + 1e-9;
      } else {
        commandedW = targetW;
      }
      commandedW = roundWatts(commandedW, quantum);

      const coolingLimitW = context.cooling.coolingLimitW;
      let clampedByCooling = false;
      if (coolingLimitW != null && commandedW > coolingLimitW) {
        commandedW = coolingLimitW;
        clampedByCooling = true;
      }
      if (context.config.ratedPowerW != null && commandedW > context.config.ratedPowerW) {
        commandedW = roundWatts(context.config.ratedPowerW, quantum);
      }

      commands.set(id, {
        commandedW,
        targetW,
        previousCapW,
        rampLimited,
        clampedByCooling,
        budgetRepairCut: false,
      });
    }

    // Hard pool safety repair: ramp lag can leave caps above the feasible
    // electrical/cooling pool. Trim lagging downward nodes (lowest priority
    // first) only down to their targets; never violate the hard pool.
    const hardPoolW = plan.budget.effectivePoolW ?? allocatableBudgetW;
    const coolingPoolConstrained = rackCoolingCapacityW != null
      && plan.budget.effectivePoolW < allocatableBudgetW - 1e-9;
    let excessW = roundWatts(
      [...commands.values()].reduce((sum, command) => sum + command.commandedW, 0) - hardPoolW,
      quantum,
    );
    if (excessW > 0) {
      const laggers = [...resolved.keys()]
        .map((id) => ({ id, command: commands.get(id) }))
        .filter((entry) => entry.command.commandedW > entry.command.targetW)
        .sort((a, b) => this.nodes.get(a.id).priority - this.nodes.get(b.id).priority
          || a.id.localeCompare(b.id));
      for (const entry of laggers) {
        if (excessW <= 0) break;
        const cutW = Math.min(excessW, entry.command.commandedW - entry.command.targetW);
        entry.command.commandedW = roundWatts(entry.command.commandedW - cutW, quantum);
        entry.command.budgetRepairCut = true;
        if (coolingPoolConstrained) entry.command.coolingBudgetRepairCut = true;
        excessW -= cutW;
      }
      if (excessW > 0) {
        const allNodes = [...resolved.keys()]
          .map((id) => ({ id, command: commands.get(id) }))
          .sort((a, b) => this.nodes.get(a.id).priority - this.nodes.get(b.id).priority
            || a.id.localeCompare(b.id));
        for (const entry of allNodes) {
          if (excessW <= 0) break;
          const cutW = Math.min(excessW, entry.command.commandedW);
          entry.command.commandedW = roundWatts(entry.command.commandedW - cutW, quantum);
          entry.command.budgetRepairCut = true;
          if (coolingPoolConstrained) entry.command.coolingBudgetRepairCut = true;
          excessW -= cutW;
        }
      }
    }

    const allocations = plan.allocations.map((planned) => {
      const context = resolved.get(planned.nodeId);
      const command = commands.get(planned.nodeId);
      const tracker = this.trackers.get(planned.nodeId);
      tracker.capW = command.commandedW;
      const deltaW = command.previousCapW == null
        ? command.commandedW
        : command.commandedW - command.previousCapW;

      let action;
      if (context.status === 'queued' || context.status === 'completed'
        || context.status === 'failed' || context.status === 'cancelled') {
        action = 'off';
      } else if (context.status === 'paused') {
        action = command.commandedW > 0 ? 'standby' : 'off';
      } else if (command.clampedByCooling) {
        action = 'cooling_throttle';
      } else if (command.previousCapW == null) {
        action = 'allocate';
      } else if (deltaW > 0) {
        action = 'increase';
      } else if (deltaW < 0) {
        action = 'decrease';
      } else {
        action = 'hold';
      }

      const reasons = [...planned.reasons];
      if (command.rampLimited) reasons.push('RAMP_RATE_LIMITED');
      if (command.clampedByCooling) reasons.push('COOLING_HARD_CLAMP');
      if (command.budgetRepairCut) reasons.push('BUDGET_SAFETY_REPAIR');
      if (command.coolingBudgetRepairCut) reasons.push('COOLING_BUDGET_HARD_LIMIT');
      if (events.some((event) => event.type === 'burst_debounced' && event.nodeId === planned.nodeId)) {
        reasons.push('BURST_DEBOUNCED');
      }

      return {
        nodeId: planned.nodeId,
        label: planned.label,
        kind: planned.kind,
        nodeClass: planned.nodeClass,
        taskStatus: context.status,
        priority: planned.priority,
        critical: planned.critical,
        requestedDemandW: roundWatts(context.rawDemandW, quantum),
        deadlineDemandW: roundWatts(firstNumber(
          context.observation.deadlineDemandW,
          context.observation.deadlinePowerW,
          context.config.deadlineDemandW,
          context.config.deadlinePowerW,
        ) ?? context.rawDemandW, quantum),
        measuredPowerW: context.measuredPowerW,
        confirmedDemandW: roundWatts(tracker.confirmedDemandW, quantum),
        smoothedDemandW: Math.round(tracker.smoothedDemandW),
        coolingLimitW: context.cooling.coolingLimitW,
        coolingStatus: context.cooling.coolingStatus,
        derateRatio: context.cooling.derateRatio,
        ratedPowerW: context.config.ratedPowerW,
        ceilingW: planned.ceilingW,
        targetW: planned.targetW,
        guaranteedW: planned.guaranteedW ?? 0,
        previousAllocatedW: command.previousCapW == null
          ? null : roundWatts(command.previousCapW, quantum),
        allocatedW: command.commandedW,
        deltaW: roundWatts(deltaW, quantum),
        rampLimited: command.rampLimited,
        clampedByCooling: command.clampedByCooling,
        coolingBudgetClamped: Boolean(command.coolingBudgetRepairCut),
        budgetConstrained: planned.budgetConstrained,
        demandMet: planned.demandMet,
        action,
        reasons: [...new Set(reasons)],
      };
    });

    const totalAllocatedW = roundWatts(
      allocations.reduce((sum, allocation) => sum + allocation.allocatedW, 0),
      quantum,
    );
    const coolingSummary = summarizeCooling(resolved);
    const warnings = collectWarnings(allocations);

    const roundReport = {
      schema: SCHEMA_ROUND,
      round,
      unit: POWER_UNIT,
      budget: {
        totalBudgetW: budgetTotalW,
        safetyMarginW: roundWatts(safetyMarginW, quantum),
        safetyMarginRatio: this.safetyMarginRatio,
        allocatableBudgetW,
      coolingCapacityW: plan.budget.coolingCapacityW ?? null,
      coolingSafetyMarginW: plan.budget.coolingSafetyMarginW ?? 0,
      effectivePoolW: plan.budget.effectivePoolW ?? allocatableBudgetW,
        totalTargetW: plan.budget.totalTargetW,
        totalAllocatedW,
      unusedBudgetW: roundWatts((plan.budget.effectivePoolW ?? allocatableBudgetW) - totalAllocatedW, quantum),
      unusedElectricalBudgetW: roundWatts(allocatableBudgetW - totalAllocatedW, quantum),
        headroomW: roundWatts(budgetTotalW - totalAllocatedW, quantum),
        allocatedRatio: budgetTotalW > 0 ? Number((totalAllocatedW / budgetTotalW).toFixed(4)) : 0,
      },
      cooling: coolingSummary,
      allocations,
      events,
      warnings,
    };
    roundReport.invariants = checkRoundInvariants(roundReport);
    this.reports.push(roundReport);
    return roundReport;
  }
}

function summarizeCooling(resolved) {
  const statuses = [...resolved.values()].map((context) => context.cooling.coolingStatus);
  const status = statuses.reduce((worst, current) => (
    COOLING_STATUS_RANK[current] > COOLING_STATUS_RANK[worst] ? current : worst
  ), 'ok');
  const faults = [];
  for (const context of resolved.values()) {
    if (context.cooling.coolingStatus === 'failed' || context.cooling.coolingStatus === 'degraded') {
      faults.push({
        nodeId: context.config.id,
        label: context.config.label,
        coolingZone: context.config.coolingZone,
        status: context.cooling.coolingStatus,
        coolingLimitW: context.cooling.coolingLimitW,
        derateRatio: context.cooling.derateRatio,
      });
    }
  }
  return { status, faults };
}

function collectWarnings(allocations) {
  const warnings = [];
  for (const allocation of allocations) {
    if (allocation.measuredPowerW != null
      && allocation.measuredPowerW > allocation.allocatedW + 1e-6) {
      warnings.push({
        code: 'MEASURED_ABOVE_CAP',
        nodeId: allocation.nodeId,
        measuredPowerW: allocation.measuredPowerW,
        allocatedW: allocation.allocatedW,
        message: `节点 ${allocation.nodeId} 实测功耗 ${allocation.measuredPowerW} W 高于本轮上限 ${allocation.allocatedW} W，等待节点节流生效`,
      });
    }
  }
  return warnings;
}
