import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PowerCapController,
  planAllocation,
  runScenario,
  checkRoundInvariants,
  evaluateReport,
  createDeterministicChaosScenario,
  runAcceptance,
  runStressAcceptance,
} from '../src/index.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const stressPath = path.join(repoRoot, 'scenarios', 'rack-power-cap-stress.json');
const stressScenario = JSON.parse(await readFile(stressPath, 'utf8'));
const stressReport = runScenario(stressScenario);
const stressSla = stressReport.sla;

const capMap = (round) => Object.fromEntries(
  round.allocations.map((allocation) => [allocation.nodeId, allocation.allocatedW]),
);
const roundByNumber = (number) => stressReport.rounds.find((round) => round.round === number);

describe('压力场景：突发负载 + 冷却能力下降', () => {
  test('42 轮回放始终满足预算、机柜冷却预算和节点冷却硬约束', () => {
    assert.equal(stressReport.summary.rounds, 42);
    assert.equal(stressReport.summary.invariantOk, true);
    assert.deepEqual(stressReport.summary.violations, []);

    for (const round of stressReport.rounds) {
      const invariant = checkRoundInvariants(round);
      assert.ok(invariant.ok, `r${round.round} 不变量违规: ${JSON.stringify(invariant.violations)}`);
      const total = round.allocations.reduce((sum, allocation) => sum + allocation.allocatedW, 0);
      assert.ok(total <= round.budget.effectivePoolW + 1e-6);
      assert.ok(total <= round.budget.coolingCapacityW + 1e-6);
      for (const allocation of round.allocations) {
        assert.ok(allocation.allocatedW >= 0);
        if (allocation.coolingLimitW != null) {
          assert.ok(allocation.allocatedW <= allocation.coolingLimitW);
        }
      }
    }
  });

  test('SLA 验收：关键吞吐不降超过 20%、关键 deadline 零缺失且无持续振荡', () => {
    assert.equal(stressSla.acceptance.allOk, true);
    assert.equal(stressSla.acceptance.hardConstraintOk, true);
    assert.equal(stressSla.acceptance.criticalThroughputOk, true);
    assert.equal(stressSla.acceptance.criticalDeadlineOk, true);
    assert.equal(stressSla.acceptance.stabilityOk, true);
    assert.ok(stressSla.critical.throughputRatio >= 0.8);
    assert.ok(stressSla.critical.minimumNodeThroughputRatio >= 0.8);
    assert.equal(stressSla.critical.deadlineMissRounds, 0);
    assert.equal(stressSla.critical.controllerInducedReversals, 0);
    assert.equal(stressSla.critical.controllerOscillation, false);
    assert.equal(stressSla.global.controllerOscillation, false);
  });

  test('单轮突发轮的所有节点输出与上一轮完全一致', () => {
    for (const [burstRound, previousRound] of [[5, 4], [7, 6], [14, 13]]) {
      assert.deepEqual(capMap(roundByNumber(burstRound)), capMap(roundByNumber(previousRound)));
      const round = roundByNumber(burstRound);
      assert.ok(round.events.some((event) => event.type === 'burst_debounced'));
      assert.equal(round.allocations.every((allocation) => allocation.deltaW >= 0 || burstRound === 14), true);
    }

    assert.deepEqual(capMap(roundByNumber(9)), capMap(roundByNumber(8)));
    assert.ok(roundByNumber(9).events.filter((event) => event.type === 'burst_debounced').length >= 2);
  });

  test('机柜冷却预算下降当轮即时收紧硬池，关键节点保持全额且贴近冷却上限', () => {
    const firstDerate = roundByNumber(13);
    assert.equal(firstDerate.budget.coolingCapacityW, 3600);
    assert.equal(firstDerate.budget.effectivePoolW, 3600);
    assert.equal(firstDerate.budget.totalAllocatedW, 3600);
    assert.ok(firstDerate.events.some((event) => event.type === 'cooling_capacity_derate'));

    const core = firstDerate.allocations.find((allocation) => allocation.nodeId === 'core-db');
    assert.equal(core.allocatedW, 2800);
    assert.equal(core.coolingLimitW, 3200);
    assert.ok(core.allocatedW <= core.coolingLimitW);
    assert.equal(core.deltaW, 0);

    const secondDerate = roundByNumber(18);
    assert.equal(secondDerate.budget.coolingCapacityW, 3200);
    assert.equal(secondDerate.budget.totalAllocatedW, 3200);
    assert.ok(secondDerate.events.some((event) => event.type === 'cooling_capacity_derate'));
    assert.equal(
      secondDerate.allocations.find((allocation) => allocation.nodeId === 'core-db').allocatedW,
      2800,
    );
  });

  test('冷却预算恢复后各节点按爬坡单调回升并回到基线', () => {
    const recovery = roundByNumber(23);
    assert.ok(recovery.events.some((event) => event.type === 'cooling_capacity_recover'));
    for (let roundNumber = 23; roundNumber <= 26; roundNumber += 1) {
      const current = capMap(roundByNumber(roundNumber));
      const previous = capMap(roundByNumber(roundNumber - 1));
      for (const nodeId of ['core-db', 'gpu-train', 'edge-batch']) {
        assert.ok(current[nodeId] >= previous[nodeId], `r${roundNumber} ${nodeId} 恢复序列不得下降`);
      }
    }
    assert.deepEqual(capMap(roundByNumber(42)), {
      'core-db': 2800,
      'gpu-train': 3500,
      'edge-batch': 1200,
    });
  });
});

describe('机柜级冷却容量控制器', () => {
  test('冷却容量是独立硬池，下降当轮修复总分配且关键节点优先', () => {
    const controller = new PowerCapController({
      totalBudgetW: 10000,
      safetyMarginW: 0,
      coolingCapacityW: 10000,
      nodes: [
        { id: 'core', kind: 'server', priority: 1000, critical: true, coolingLimitW: 4000 },
        { id: 'gpu', kind: 'accelerator', priority: 10, coolingLimitW: 6000 },
      ],
    });
    const feed = (coolingCapacityW) => controller.allocate({
      coolingCapacityW,
      nodes: [
        { id: 'core', requestedPowerW: 3000, measuredPowerW: 2990 },
        { id: 'gpu', requestedPowerW: 5000, measuredPowerW: 4980 },
      ],
    });

    feed();
    feed();
    const constrained = feed(5000);
    assert.ok(constrained.events.some((event) => event.type === 'cooling_capacity_derate'));
    assert.equal(constrained.budget.coolingCapacityW, 5000);
    assert.equal(constrained.budget.effectivePoolW, 5000);
    assert.equal(constrained.budget.totalAllocatedW, 5000);
    assert.equal(capMap(constrained).core, 3000);
    assert.equal(capMap(constrained).gpu, 2000);
    assert.ok(constrained.invariants.ok);

    const zeroCooling = feed(0);
    assert.equal(zeroCooling.budget.totalAllocatedW, 0);
    assert.deepEqual(capMap(zeroCooling), { core: 0, gpu: 0 });
    assert.ok(zeroCooling.invariants.ok);
  });

  test('关键节点保底不改变不同 critical 优先级之间的瀑布顺序', () => {
    const plan = planAllocation({
      totalBudgetW: 1000,
      safetyMarginW: 0,
      criticalGuaranteeRatio: 0.8,
      nodes: [
        { id: 'crit-high', critical: true, priority: 1000, demandW: 1000, coolingLimitW: 5000 },
        { id: 'crit-low', critical: true, priority: 100, demandW: 1000, coolingLimitW: 5000 },
      ],
    });
    const targets = Object.fromEntries(plan.allocations.map((allocation) => [
      allocation.nodeId,
      allocation.targetW,
    ]));
    assert.deepEqual(targets, { 'crit-high': 1000, 'crit-low': 0 });
    assert.ok(plan.allocations.find((allocation) => allocation.nodeId === 'crit-high').reasons
      .includes('CRITICAL_SLA_GUARANTEE'));
    assert.ok(checkRoundInvariants(plan).ok);
  });
});

describe('SLA 稳定性判定', () => {
  test('合成的恒定目标上下交替输出会被判为持续振荡', () => {
    const caps = [1000, 900, 1000, 900, 1000];
    const report = {
      rounds: caps.map((cap, index) => ({
        round: index + 1,
        budget: {
          totalBudgetW: 10000,
          safetyMarginW: 0,
          allocatableBudgetW: 10000,
          effectivePoolW: 10000,
        },
        cooling: { status: 'ok', faults: [] },
        events: [],
        warnings: [],
        allocations: [{
          nodeId: 'oscillator',
          critical: false,
          taskStatus: 'running',
          requestedDemandW: 1000,
          confirmedDemandW: 1000,
          coolingLimitW: 5000,
          targetW: 1000,
          previousAllocatedW: index === 0 ? null : caps[index - 1],
          allocatedW: cap,
          deltaW: index === 0 ? cap : cap - caps[index - 1],
        }],
      })),
    };
    const sla = evaluateReport(report, {
      reversalMinDeltaW: 10,
      reversalDeadbandRatio: 0.01,
      oscillationWindowRounds: 5,
      maxReversalsInWindow: 2,
    });
    assert.equal(sla.nodes[0].controllerOscillation, true);
    assert.equal(sla.acceptance.stabilityOk, false);
  });

  test('确定性混沌场景在多种子下保持硬约束、关键吞吐和稳定性', () => {
    for (const seed of [7177601, 7177602, 7177603]) {
      const scenario = createDeterministicChaosScenario(seed, 36);
      const result = runAcceptance(scenario);
      assert.equal(result.sla.acceptance.allOk, true, `seed ${seed}: ${JSON.stringify(result.sla.acceptance)}`);
      assert.equal(result.sla.critical.throughputRatio, 1);
      assert.equal(result.sla.critical.deadlineMissRounds, 0);
      assert.equal(result.sla.global.controllerOscillation, false);
      assert.deepEqual(result.sla.hardConstraints.violations, []);
    }
  });

  test('runStressAcceptance 汇总内置压力场景与混沌种子', async () => {
    const result = await runStressAcceptance({ chaosSeeds: [7177601], chaosRounds: 36 });
    assert.equal(result.allOk, true);
    assert.equal(result.stress.sla.acceptance.allOk, true);
    assert.equal(result.chaos.length, 1);
    assert.equal(result.chaos[0].allOk, true);
  });
});
