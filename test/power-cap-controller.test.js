import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PowerCapController,
  planAllocation,
  checkRoundInvariants,
  resolveCoolingLimit,
  normalizeTaskStatus,
  kwToW,
} from '../src/index.js';

const capMap = (round) => Object.fromEntries(
  round.allocations.map((allocation) => [allocation.nodeId, allocation.allocatedW]),
);

const allocationOf = (round, nodeId) => round.allocations.find((item) => item.nodeId === nodeId);

function stableObservation(overrides = {}) {
  return {
    nodes: [
      { id: 'srv', taskStatus: 'running', requestedPowerW: 3000, measuredPowerW: 2980 },
      { id: 'acc', taskStatus: 'running', requestedPowerW: 4000, measuredPowerW: 3990 },
    ],
    ...overrides,
  };
}

function twoNodeController(options = {}) {
  return new PowerCapController({
    totalBudgetW: 12000,
    safetyMarginW: 0,
    ...options,
    nodes: options.nodes ?? [
      { id: 'srv', label: '服务器', kind: 'server', priority: 100, coolingLimitW: 4000, ratedPowerW: 4200 },
      { id: 'acc', label: '加速器', kind: 'accelerator', priority: 50, coolingLimitW: 6000, ratedPowerW: 6500 },
    ],
  });
}

describe('planAllocation：功率单位与预算顺序', () => {
  test('所有功率字段以 W 计，安全余量先预留且不参与分配', () => {
    const plan = planAllocation({
      totalBudgetW: 10000,
      safetyMarginRatio: 0.05,
      nodes: [
        { id: 's1', kind: 'server', priority: 100, demandW: 3000, coolingLimitW: 5000 },
        { id: 'g1', kind: 'accelerator', priority: 50, demandW: 4000, coolingLimitW: 6000 },
      ],
    });
    assert.equal(plan.unit, 'W');
    assert.equal(plan.budget.safetyMarginW, 500);
    assert.equal(plan.budget.allocatableBudgetW, 9500);
    assert.deepEqual(plan.allocations.map((a) => [a.nodeId, a.targetW]), [
      ['s1', 3000],
      ['g1', 4000],
    ]);
    assert.equal(plan.budget.totalTargetW, 7000);
    assert.equal(plan.budget.unusedBudgetW, 2500);
    assert.ok(checkRoundInvariants({ budget: plan.budget, allocations: plan.allocations }).ok);
  });

  test('kW 辅助换算与 W 规范一致', () => {
    assert.equal(kwToW(1.5), 1500);
    assert.equal(normalizeTaskStatus('运行中'), 'running');
    assert.equal(normalizeTaskStatus('QUEUED'), 'queued');
  });

  test('双节点争抢：高优先级节点先满足，低优先级获得剩余预算', () => {
    const plan = planAllocation({
      totalBudgetW: 6000,
      safetyMarginW: 0,
      nodes: [
        { id: 'server-a', kind: 'server', priority: 100, demandW: 4000, coolingLimitW: 5000 },
        { id: 'accel-b', kind: 'accelerator', priority: 50, demandW: 4000, coolingLimitW: 5000 },
      ],
    });
    assert.deepEqual(plan.allocations.map((a) => [a.nodeId, a.targetW]), [
      ['server-a', 4000],
      ['accel-b', 2000],
    ]);
    const low = allocationOf(plan, 'accel-b');
    assert.equal(low.budgetConstrained, true);
    assert.ok(low.reasons.includes('BUDGET_PRIORITY_WATERFALL'));
    assert.equal(plan.budget.totalTargetW, 6000);
    assert.ok(checkRoundInvariants(plan).ok);
  });

  test('同优先级节点按需求加权比例分配，余数按最大小数/ id 确定性分配', () => {
    const equal = planAllocation({
      totalBudgetW: 6000,
      safetyMarginW: 0,
      nodes: [
        { id: 'a', priority: 50, demandW: 4000, coolingLimitW: 9000 },
        { id: 'b', priority: 50, demandW: 4000, coolingLimitW: 9000 },
      ],
    });
    assert.deepEqual(equal.allocations.map((x) => x.targetW), [3000, 3000]);

    const weighted = planAllocation({
      totalBudgetW: 6000,
      safetyMarginW: 0,
      nodes: [
        { id: 'a', priority: 50, demandW: 3000, coolingLimitW: 9000 },
        { id: 'b', priority: 50, demandW: 6000, coolingLimitW: 9000 },
      ],
    });
    assert.deepEqual(weighted.allocations.map((x) => [x.nodeId, x.targetW]), [
      ['a', 2000],
      ['b', 4000],
    ]);

    const remainder = planAllocation({
      totalBudgetW: 2,
      safetyMarginW: 0,
      nodes: [
        { id: 'a', priority: 50, demandW: 1, coolingLimitW: 9 },
        { id: 'b', priority: 50, demandW: 1, coolingLimitW: 9 },
        { id: 'c', priority: 50, demandW: 1, coolingLimitW: 9 },
      ],
    });
    assert.deepEqual(remainder.allocations.map((x) => [x.nodeId, x.targetW]), [
      ['a', 1],
      ['b', 1],
      ['c', 0],
    ]);
  });

  test('冷却硬上限优先于优先级与需求：超限需求被钳到冷却限额并释放预算', () => {
    const plan = planAllocation({
      totalBudgetW: 10000,
      safetyMarginW: 0,
      nodes: [
        { id: 'high', priority: 100, demandW: 5000, coolingLimitW: 3000 },
        { id: 'low', priority: 10, demandW: 4000, coolingLimitW: 5000 },
      ],
    });
    assert.deepEqual(plan.allocations.map((a) => [a.nodeId, a.targetW]), [
      ['high', 3000],
      ['low', 4000],
    ]);
    assert.ok(allocationOf(plan, 'high').reasons.includes('COOLING_LIMIT_CAPPED'));
    assert.ok(checkRoundInvariants(plan).ok);
  });

  test('任务状态准入：运行满额、排队/完成/故障为 0、暂停仅保留待机功率', () => {
    const plan = planAllocation({
      totalBudgetW: 10000,
      safetyMarginW: 0,
      nodes: [
        { id: 'running', taskStatus: 'running', demandW: 1000, coolingLimitW: 9000 },
        { id: 'queued', taskStatus: 'queued', demandW: 1000, coolingLimitW: 9000 },
        { id: 'paused', taskStatus: 'paused', demandW: 1000, standbyW: 150, coolingLimitW: 9000 },
        { id: 'done', taskStatus: 'completed', demandW: 1000, coolingLimitW: 9000 },
        { id: 'failed', taskStatus: 'failed', demandW: 1000, coolingLimitW: 9000 },
      ],
    });
    assert.deepEqual(plan.allocations.map((a) => [a.nodeId, a.targetW]), [
      ['running', 1000],
      ['queued', 0],
      ['paused', 150],
      ['done', 0],
      ['failed', 0],
    ]);
    assert.ok(allocationOf(plan, 'failed').reasons.includes('TASK_FAILED_SAFE_OFF'));
  });

  test('冷却区域故障降额通过 cooling.zones 生效，取最紧约束', () => {
    const info = resolveCoolingLimit(
      { id: 'gpu', coolingZone: 'z1', coolingLimitW: 4000 },
      { id: 'gpu' },
      { zones: { z1: { status: 'failed', derateRatio: 0.25 } } },
    );
    assert.equal(info.coolingLimitW, 1000);
    assert.equal(info.coolingStatus, 'failed');

    const plan = planAllocation({
      totalBudgetW: 20000,
      safetyMarginW: 0,
      cooling: { zones: { z1: { status: 'failed', derateRatio: 0.25 } } },
      nodes: [{ id: 'gpu', priority: 90, demandW: 3500, coolingZone: 'z1', coolingLimitW: 4000 }],
    });
    assert.equal(allocationOf(plan, 'gpu').targetW, 1000);
    assert.ok(checkRoundInvariants(plan).ok);
  });

  test('非法输入抛出明确错误', () => {
    assert.throws(() => planAllocation({ totalBudgetW: 0, nodes: [] }), /totalBudgetW/);
    assert.throws(
      () => planAllocation({ totalBudgetW: 100, safetyMarginW: 120, nodes: [{ id: 'x' }] }),
      /安全余量不能超过总预算/,
    );
    assert.throws(
      () => planAllocation({ totalBudgetW: 100, nodes: [{ id: 'x', demandW: -1 }] }),
      /需求功率不能为负/,
    );
    assert.throws(
      () => new PowerCapController({ totalBudgetW: 100, nodes: [{ id: 'x' }, { id: 'x' }] }),
      /节点 id 重复/,
    );
    assert.throws(
      () => new PowerCapController({
        totalBudgetW: 100,
        nodes: [{ id: 'x' }],
        smoothing: { confirmRounds: 0 },
      }),
      /confirmRounds/,
    );
    const controller = new PowerCapController({ totalBudgetW: 100, nodes: [{ id: 'x' }] });
    assert.throws(
      () => controller.allocate({ nodes: [{ id: 'ghost', requestedPowerW: 1 }] }),
      /未在配置中声明/,
    );
  });
});

describe('PowerCapController：逐轮动态、突发防抖与防振荡', () => {
  test('首轮直接给出目标分配并返回完整轮次报告', () => {
    const controller = twoNodeController();
    const round = controller.allocate(stableObservation());
    assert.equal(round.schema, 'power-cap-budget-controller/round@1');
    assert.equal(round.round, 1);
    assert.equal(round.unit, 'W');
    assert.deepEqual(capMap(round), { srv: 3000, acc: 4000 });
    assert.equal(round.budget.safetyMarginW, 0);
    assert.equal(round.budget.totalAllocatedW, 7000);
    assert.ok(round.invariants.ok);
    assert.equal(controller.getHistory().length, 1);
  });

  test('单次突发不会削减任何节点，也不会引发连锁重分配', () => {
    const controller = twoNodeController({ totalBudgetW: 20000, safetyMarginRatio: 0.05 });
    const r1 = controller.allocate({
      nodes: [
        { id: 'srv', requestedPowerW: 2000, measuredPowerW: 2000 },
        { id: 'acc', requestedPowerW: 3000, measuredPowerW: 3000 },
      ],
    });
    const r2 = controller.allocate({
      nodes: [
        { id: 'srv', requestedPowerW: 2000, measuredPowerW: 2000 },
        { id: 'acc', requestedPowerW: 3000, measuredPowerW: 3000 },
      ],
    });
    const r3 = controller.allocate({
      nodes: [
        { id: 'srv', requestedPowerW: 2000, measuredPowerW: 2000 },
        { id: 'acc', requestedPowerW: 3000, measuredPowerW: 3000 },
      ],
    });
    const baselineCaps = capMap(r3);
    assert.deepEqual(baselineCaps, { srv: 2000, acc: 3000 });

    // 仅一轮的 GPU/加速器功率突增（+4000 W，远超 25% 突发阈值）。
    const burst = controller.allocate({
      nodes: [
        { id: 'srv', requestedPowerW: 2000, measuredPowerW: 2000 },
        { id: 'acc', requestedPowerW: 7000, measuredPowerW: 6800 },
      ],
    });

    assert.deepEqual(capMap(burst), baselineCaps);
    const burstEvent = burst.events.find((event) => event.type === 'burst_debounced' && event.nodeId === 'acc');
    assert.ok(burstEvent, '突发轮应记录 burst_debounced 事件');
    const decreases = burst.allocations.filter((a) => a.deltaW < 0);
    assert.equal(decreases.length, 0, '突发轮不得削减任何节点');
    assert.ok(burst.invariants.ok);

    // 突发结束回到基线，后续多轮保持稳定，无振荡。
    for (let i = 0; i < 5; i += 1) {
      const after = controller.allocate({
        nodes: [
          { id: 'srv', requestedPowerW: 2000, measuredPowerW: 2000 },
          { id: 'acc', requestedPowerW: 3000, measuredPowerW: 3000 },
        ],
      });
      assert.deepEqual(capMap(after), baselineCaps, `突发后第 ${i + 1} 轮应回到并保持基线`);
      assert.ok(after.invariants.ok);
    }
    assert.equal(r1.invariants.ok && r2.invariants.ok && r3.invariants.ok, true);
  });

  test('持续高需求经确认后平滑收敛到优先级争抢结果，过程中硬约束始终成立', () => {
    const controller = twoNodeController({ totalBudgetW: 6000, safetyMarginW: 0 });
    const feed = (srvDemand, accDemand, srvMeasured = srvDemand, accMeasured = accDemand) =>
      controller.allocate({
        nodes: [
          { id: 'srv', requestedPowerW: srvDemand, measuredPowerW: srvMeasured },
          { id: 'acc', requestedPowerW: accDemand, measuredPowerW: accMeasured },
        ],
      });

    const r1 = feed(2000, 3000);
    assert.deepEqual(capMap(r1), { srv: 2000, acc: 3000 });
    feed(2000, 3000);

    // 高优先级服务器需求抬升到 4000：第 1 轮仅挂起确认，分配不动。
    const firstMove = feed(4000, 3000);
    assert.deepEqual(capMap(firstMove), { srv: 2000, acc: 3000 });
    assert.ok(firstMove.events.some((e) => e.type === 'burst_debounced' && e.nodeId === 'srv'));

    // 第 2 轮确认后目标变为 srv=4000 / acc=2000，爬坡开始。
    const confirmed = feed(4000, 3000);
    assert.deepEqual(capMap(confirmed), { srv: 3000, acc: 2000 });
    assert.ok(confirmed.invariants.ok);

    let last = confirmed;
    for (let i = 0; i < 6; i += 1) {
      last = feed(4000, 3000);
      assert.ok(last.invariants.ok);
      assert.ok(checkRoundInvariants(last).ok);
      for (const allocation of last.allocations) {
        assert.ok(allocation.allocatedW <= allocation.coolingLimitW
          || allocation.coolingLimitW == null);
      }
    }
    assert.deepEqual(capMap(last), { srv: 4000, acc: 2000 });
    assert.equal(allocationOf(last, 'srv').targetW, 4000);
    assert.equal(allocationOf(last, 'acc').targetW, 2000);
  });

  test('混沌随机突发轨迹下 60 轮预算与冷却不变量始终成立', () => {
    const controller = new PowerCapController({
      totalBudgetW: 20000,
      safetyMarginW: 0,
      nodes: [
        { id: 'a', kind: 'server', priority: 100, coolingLimitW: 9000 },
        { id: 'b', kind: 'accelerator', priority: 60, coolingLimitW: 9000 },
        { id: 'c', kind: 'server', priority: 20, coolingLimitW: 9000 },
      ],
    });
    let seed = 20261207;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const base = { a: 2500, b: 2500, c: 2500 };
    const ids = ['a', 'b', 'c'];
    for (let round = 0; round < 60; round += 1) {
      const spikeNode = ids[Math.floor(random() * ids.length)];
      const nodes = ids.map((id) => {
        base[id] = Math.max(1200, Math.min(4800, base[id] + Math.round((random() - 0.5) * 600)));
        let demand = base[id];
        if (id === spikeNode && random() < 0.6) {
          demand = Math.min(8500, base[id] + 3000 + Math.round(random() * 1000));
        }
        return {
          id,
          taskStatus: 'running',
          requestedPowerW: demand,
          measuredPowerW: Math.min(demand, 8800),
        };
      });
      const report = controller.allocate({ nodes });
      const invariant = checkRoundInvariants(report);
      assert.ok(invariant.ok, `第 ${round + 1} 轮不变量违规: ${JSON.stringify(invariant.violations)}`);
      assert.ok(report.budget.totalAllocatedW <= report.budget.allocatableBudgetW);
    }
  });

  test('reset 清空历史与爬坡状态，新一轮按首轮初始化', () => {
    const controller = twoNodeController();
    controller.allocate(stableObservation());
    controller.allocate(stableObservation());
    assert.equal(controller.getHistory().length, 2);
    controller.reset();
    assert.equal(controller.getHistory().length, 0);
    const round = controller.allocate(stableObservation());
    assert.equal(round.round, 1);
    assert.equal(allocationOf(round, 'srv').previousAllocatedW, null);
    assert.deepEqual(capMap(round), { srv: 3000, acc: 4000 });
  });
});

describe('冷却故障与恢复', () => {
  test('冷却故障当轮立即硬钳位，恢复后按爬坡单调回到需求水平', () => {
    const controller = twoNodeController();
    const feed = (nodes, cooling) => controller.allocate({ nodes, cooling });
    const normalNodes = [
      { id: 'srv', requestedPowerW: 3000, measuredPowerW: 2990 },
      { id: 'acc', requestedPowerW: 4000, measuredPowerW: 3980 },
    ];

    const r1 = feed(normalNodes);
    const r2 = feed(normalNodes);
    const r3 = feed(normalNodes);
    assert.deepEqual(capMap(r3), { srv: 3000, acc: 4000 });
    assert.equal(r1.invariants.ok && r2.invariants.ok && r3.invariants.ok, true);

    // 冷却故障：加速器冷却上限从 6000 W 跌到 1200 W（节点级绝对限额）。
    const faultCooling = { nodes: { acc: { status: 'failed', limitW: 1200 } } };
    const faultNodes = [
      { id: 'srv', requestedPowerW: 3000, measuredPowerW: 3000 },
      { id: 'acc', requestedPowerW: 4000, measuredPowerW: 3900 },
    ];
    const fault1 = feed(faultNodes, faultCooling);
    const accFault1 = allocationOf(fault1, 'acc');
    assert.equal(accFault1.coolingLimitW, 1200);
    assert.equal(accFault1.allocatedW, 1200, '冷却硬钳位必须在故障当轮生效，不受爬坡速率限制');
    assert.equal(accFault1.clampedByCooling, true);
    assert.equal(accFault1.action, 'cooling_throttle');
    assert.ok(fault1.events.some((e) => e.type === 'cooling_fault' && e.nodeId === 'acc'));
    assert.ok(fault1.events.some((e) => e.type === 'cooling_breach' && e.nodeId === 'acc'));
    assert.ok(fault1.invariants.ok);
    assert.deepEqual(capMap(fault1), { srv: 3000, acc: 1200 });

    const fault2 = feed(faultNodes, faultCooling);
    assert.equal(allocationOf(fault2, 'acc').allocatedW, 1200);
    assert.ok(fault2.invariants.ok);

    // 冷却恢复：显式 ok，回落到配置基线 6000 W。
    const recoveredCooling = { nodes: { acc: { status: 'ok' } } };
    const recoveryCaps = [];
    let recovered = feed(normalNodes, recoveredCooling);
    assert.ok(recovered.events.some((e) => e.type === 'cooling_recovered' && e.nodeId === 'acc'));
    assert.equal(allocationOf(recovered, 'acc').coolingLimitW, 6000);
    recoveryCaps.push(allocationOf(recovered, 'acc').allocatedW);
    assert.equal(recoveryCaps[0], 2200, '恢复首轮按 25% 目标爬坡 1200 -> 2200');
    assert.ok(recovered.invariants.ok);

    for (let i = 0; i < 5; i += 1) {
      recovered = feed(normalNodes, recoveredCooling);
      recoveryCaps.push(allocationOf(recovered, 'acc').allocatedW);
      assert.ok(recovered.invariants.ok);
      assert.ok(
        allocationOf(recovered, 'acc').allocatedW <= allocationOf(recovered, 'acc').coolingLimitW,
      );
    }
    assert.deepEqual(recoveryCaps, [2200, 3200, 4000, 4000, 4000, 4000]);
    assert.equal(allocationOf(recovered, 'acc').allocatedW, 4000);
    // 关键服务器全程不受加速器冷却事件影响。
    for (const round of [fault1, fault2, recovered]) {
      assert.equal(allocationOf(round, 'srv').allocatedW, 3000);
    }
  });

  test('关键节点（critical）冷却故障时同样不得超过冷却限额', () => {
    const controller = new PowerCapController({
      totalBudgetW: 20000,
      safetyMarginW: 0,
      nodes: [
        {
          id: 'db-core',
          label: '关键数据库服务器',
          kind: 'server',
          priority: 100,
          critical: true,
          coolingZone: 'db-zone',
          coolingLimitW: 4000,
          ratedPowerW: 4200,
        },
      ],
    });
    const baseline = controller.allocate({
      nodes: [{ id: 'db-core', taskStatus: 'running', requestedPowerW: 3500, measuredPowerW: 3480 }],
    });
    assert.equal(allocationOf(baseline, 'db-core').allocatedW, 3500);
    assert.equal(allocationOf(baseline, 'db-core').critical, true);

    const fault = controller.allocate({
      cooling: { zones: { 'db-zone': { status: 'failed', derateRatio: 0.25 } } },
      nodes: [{ id: 'db-core', taskStatus: 'running', requestedPowerW: 3500, measuredPowerW: 3600 }],
    });
    const node = allocationOf(fault, 'db-core');
    assert.equal(node.coolingLimitW, 1000);
    assert.equal(node.allocatedW, 1000);
    assert.ok(node.allocatedW <= node.coolingLimitW);
    assert.equal(node.clampedByCooling, true);
    assert.ok(fault.events.some((e) => e.type === 'cooling_fault'));
    assert.ok(fault.events.some((e) => e.type === 'cooling_breach' && e.excessW === 2600));
    assert.ok(fault.invariants.ok);
  });

  test('冷却状态未知时按基线处理，不产生伪故障', () => {
    const info = resolveCoolingLimit(
      { id: 'n1', coolingLimitW: 3000 },
      { id: 'n1', cooling: { status: 'weird-state' } },
      {},
    );
    assert.equal(info.coolingStatus, 'unknown');
    assert.equal(info.coolingLimitW, 3000);
  });
});

describe('任务状态在轮次间切换', () => {
  test('运行 -> 完成 -> 排队 -> 暂停 的分配量正确切换', () => {
    const controller = new PowerCapController({
      totalBudgetW: 5000,
      safetyMarginW: 0,
      nodes: [{ id: 'job-node', kind: 'server', priority: 50, coolingLimitW: 4000, standbyW: 80 }],
    });
    const running = controller.allocate({
      nodes: [{ id: 'job-node', taskStatus: 'running', requestedPowerW: 1000, measuredPowerW: 990 }],
    });
    assert.equal(allocationOf(running, 'job-node').allocatedW, 1000);

    const completed = controller.allocate({
      nodes: [{ id: 'job-node', taskStatus: 'completed', requestedPowerW: 1000, measuredPowerW: 0 }],
    });
    assert.equal(allocationOf(completed, 'job-node').allocatedW, 0);
    assert.equal(allocationOf(completed, 'job-node').action, 'off');

    const queued = controller.allocate({
      nodes: [{ id: 'job-node', taskStatus: 'queued', requestedPowerW: 1000 }],
    });
    assert.equal(allocationOf(queued, 'job-node').allocatedW, 0);

    const paused = controller.allocate({
      nodes: [{ id: 'job-node', taskStatus: 'paused', requestedPowerW: 1000 }],
    });
    assert.equal(allocationOf(paused, 'job-node').allocatedW, 80);
    assert.equal(allocationOf(paused, 'job-node').action, 'standby');
    assert.ok(paused.invariants.ok);
  });
});
