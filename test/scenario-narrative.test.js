import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScenario } from '../src/index.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const scenarioPath = path.join(testDir, '..', 'scenarios', 'rack-power-cap.json');

const capMap = (round) => Object.fromEntries(
  round.allocations.map((allocation) => [allocation.nodeId, allocation.allocatedW]),
);
const roundAt = (report, roundNumber) => report.rounds.find((round) => round.round === roundNumber);

describe('内置场景 rack-power-cap.json：双节点争抢 / 突发 / 冷却故障 / 恢复', () => {
  let report;
  before(async () => {
    const scenario = JSON.parse(await readFile(scenarioPath, 'utf8'));
    report = runScenario(scenario);
  });

  test('加载并回放场景：20 轮且全部满足不变量', () => {
    assert.equal(report.schema, 'power-cap-budget-controller/report@1');
    assert.equal(report.unit, 'W');
    assert.equal(report.simulated, true);
    assert.equal(report.summary.rounds, 20);
    assert.equal(report.summary.invariantOk, true, JSON.stringify(report.summary.violations));
    for (const round of report.rounds) {
      assert.ok(round.invariants.ok, `r${round.round} 不变量失败`);
    }
  });

  test('预算与安全余量：8000 W 总预算、5% 余量、7600 W 可分配池', () => {
    const first = roundAt(report, 1);
    assert.equal(first.budget.totalBudgetW, 8000);
    assert.equal(first.budget.safetyMarginW, 400);
    assert.equal(first.budget.allocatableBudgetW, 7600);
  });

  test('单次突发（r4）被防抖：所有节点分配与 r3 完全一致', () => {
    const before = capMap(roundAt(report, 3));
    const burstRound = roundAt(report, 4);
    assert.deepEqual(capMap(burstRound), before);
    assert.ok(burstRound.events.some((e) => e.type === 'burst_debounced' && e.nodeId === 'accel-gpu'));
    assert.equal(burstRound.budget.totalAllocatedW, 7000);
  });

  test('双/三节点争抢（r7-r9）：关键服务器全额、GPU 受限、边缘逐步归零', () => {
    const r7 = roundAt(report, 7);
    assert.deepEqual(capMap(r7), { 'server-core': 2600, 'accel-gpu': 4450, 'server-edge': 550 });
    const r8 = roundAt(report, 8);
    assert.deepEqual(capMap(r8), { 'server-core': 2600, 'accel-gpu': 5000, 'server-edge': 0 });
    const r9 = roundAt(report, 9);
    assert.deepEqual(capMap(r9), { 'server-core': 2600, 'accel-gpu': 5000, 'server-edge': 0 });
    const gpu = r9.allocations.find((a) => a.nodeId === 'accel-gpu');
    assert.equal(gpu.budgetConstrained, true);
    assert.equal(gpu.requestedDemandW, 5200);
    assert.equal(gpu.allocatedW, 5000);
  });

  test('冷却故障（r10-r14）：GPU 当轮硬钳位到 1500 W，关键服务器不被波及', () => {
    const fault = roundAt(report, 10);
    const gpu = fault.allocations.find((a) => a.nodeId === 'accel-gpu');
    assert.equal(gpu.coolingLimitW, 1500);
    assert.equal(gpu.allocatedW, 1500);
    assert.equal(gpu.clampedByCooling, true);
    assert.equal(gpu.action, 'cooling_throttle');
    assert.ok(fault.events.some((e) => e.type === 'cooling_fault'));
    assert.ok(fault.events.some((e) => e.type === 'cooling_breach' && e.excessW === 3200));
    assert.deepEqual(capMap(fault), { 'server-core': 2600, 'accel-gpu': 1500, 'server-edge': 300 });

    for (const roundNumber of [10, 11, 12, 13, 14]) {
      const round = roundAt(report, roundNumber);
      const gpuEntry = round.allocations.find((a) => a.nodeId === 'accel-gpu');
      assert.ok(gpuEntry.allocatedW <= gpuEntry.coolingLimitW);
      assert.equal(gpuEntry.allocatedW, 1500);
      const core = round.allocations.find((a) => a.nodeId === 'server-core');
      assert.equal(core.allocatedW, 2600, '关键节点预算在冷却故障期间保持');
    }

    // 释放的预算让边缘服务器按爬坡回升：300 -> 600 -> 900 -> 1200。
    assert.deepEqual(
      [10, 11, 12, 13].map((n) => capMap(roundAt(report, n))['server-edge']),
      [300, 600, 900, 1200],
    );
  });

  test('冷却恢复（r15-r20）：事件发出、上限恢复、分配单调爬坡回到基线', () => {
    const recovered = roundAt(report, 15);
    assert.ok(recovered.events.some((e) => e.type === 'cooling_recovered' && e.nodeId === 'accel-gpu'));
    const gpuAt15 = recovered.allocations.find((a) => a.nodeId === 'accel-gpu');
    assert.equal(gpuAt15.coolingLimitW, 6000);

    const gpuCaps = [14, 15, 16, 17, 18, 19, 20].map(
      (n) => capMap(roundAt(report, n))['accel-gpu'],
    );
    assert.deepEqual(gpuCaps, [1500, 2750, 3200, 3200, 3200, 3200, 3200]);
    for (let i = 1; i < gpuCaps.length; i += 1) {
      assert.ok(gpuCaps[i] >= gpuCaps[i - 1], '恢复期分配不得回落（无振荡）');
    }

    assert.deepEqual(capMap(roundAt(report, 17)), {
      'server-core': 2600,
      'accel-gpu': 3200,
      'server-edge': 1200,
    });
    assert.deepEqual(report.summary.finalAllocations, {
      'server-core': 2600,
      'accel-gpu': 3200,
      'server-edge': 1200,
    });
    assert.equal(report.summary.coolingFaultRounds, 1);
    assert.equal(report.summary.coolingRecoveryRounds, 1);
    assert.equal(report.summary.burstRounds, 2);
  });
});
