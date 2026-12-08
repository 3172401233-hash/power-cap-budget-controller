import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScenario } from './scenario-runner.js';
import { evaluateReport } from './sla-evaluator.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STRESS_SCENARIO_PATH = path.join(
  repoRoot,
  'scenarios',
  'rack-power-cap-stress.json',
);

function clampW(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, Math.round(value)));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function createDeterministicChaosScenario(seed = 71776, roundCount = 48) {
  const random = mulberry32(seed);
  const faultStart = 16 + Math.floor(random() * 8);
  const faultLength = 8 + Math.floor(random() * 8);
  const coolingFloorW = 6200 + Math.floor(random() * 5) * 250;
  const coreDemandW = 2800;
  let gpuDemandW = 3600;
  let edgeDemandW = 1200;
  const rounds = [];

  for (let index = 0; index < roundCount; index += 1) {
    const round = index + 1;
    gpuDemandW = clampW(gpuDemandW + (random() - 0.5) * 700, 2400, 5200);
    edgeDemandW = clampW(edgeDemandW + (random() - 0.5) * 260, 800, 2000);

    let gpuRequestedW = gpuDemandW;
    let edgeRequestedW = edgeDemandW;
    if (random() < 0.18) gpuRequestedW = clampW(gpuDemandW + 2600 + random() * 900, 2400, 7600);
    if (random() < 0.12) edgeRequestedW = clampW(edgeDemandW + 900, 800, 2600);

    const roundSpec = {
      at: round,
      nodes: [
        {
          id: 'critical-db',
          taskStatus: 'running',
          requestedPowerW: coreDemandW,
          measuredPowerW: 2780 + Math.floor(random() * 41),
        },
        {
          id: 'gpu-train',
          taskStatus: 'running',
          requestedPowerW: gpuRequestedW,
          measuredPowerW: Math.min(gpuRequestedW, 5900),
        },
        {
          id: 'edge-batch',
          taskStatus: 'running',
          requestedPowerW: edgeRequestedW,
          measuredPowerW: Math.min(edgeRequestedW, 2400),
        },
      ],
    };

    if (round >= faultStart && round < faultStart + faultLength) {
      roundSpec.coolingCapacityW = coolingFloorW;
    }
    rounds.push(roundSpec);
  }

  return {
    scenarioId: `deterministic-chaos-${seed}`,
    title: `确定性混沌压力 ${seed}：随机突发与冷却容量下降`,
    description: '关键数据库负载始终位于冷却/机柜硬池可满足区间；非关键节点吸收突发与冷却降额。',
    unit: 'W',
    controller: {
      totalBudgetW: 12000,
      safetyMarginRatio: 0.05,
      roundingW: 1,
      coolingCapacityW: 11000,
      criticalGuaranteeRatio: 0.8,
      smoothing: {
        ewmaAlpha: 0.5,
        confirmRounds: 2,
        deadbandRatio: 0.02,
        burstJumpRatio: 0.25,
        burstMinDeltaW: 50,
        maxRampUpRatio: 0.3,
        maxRampDownRatio: 0.35,
      },
    },
    nodes: [
      {
        id: 'critical-db',
        label: '关键数据库节点',
        kind: 'server',
        priority: 1000,
        critical: true,
        coolingZone: 'zone-core',
        coolingLimitW: 4500,
        ratedPowerW: 5000,
      },
      {
        id: 'gpu-train',
        label: 'GPU 训练池',
        kind: 'accelerator',
        priority: 80,
        coolingZone: 'zone-gpu',
        coolingLimitW: 6000,
        ratedPowerW: 6500,
      },
      {
        id: 'edge-batch',
        label: '边缘批处理节点',
        kind: 'server',
        priority: 30,
        coolingZone: 'zone-edge',
        coolingLimitW: 2500,
        ratedPowerW: 2800,
      },
    ],
    rounds,
    stressProfile: {
      seed,
      rounds: roundCount,
      faultStartRound: faultStart,
      faultLengthRounds: faultLength,
      coolingFloorW,
    },
  };
}

export function runAcceptance(scenario, slaOptions = {}) {
  const report = runScenario(scenario);
  const sla = report.sla ?? evaluateReport(report, slaOptions);
  return {
    scenarioId: scenario.scenarioId ?? null,
    title: scenario.title ?? 'acceptance-scenario',
    report,
    sla,
  };
}

export async function runStressAcceptance(options = {}) {
  const stressPath = options.stressPath ?? DEFAULT_STRESS_SCENARIO_PATH;
  const stressScenario = options.scenario
    ?? JSON.parse(await readFile(stressPath, 'utf8'));
  const primary = runAcceptance(stressScenario, options.sla ?? {});
  const chaosSeeds = options.chaosSeeds ?? [7177601, 7177602, 7177603, 7177604];
  const chaosRounds = options.chaosRounds ?? 48;
  const chaos = [];

  for (const seed of chaosSeeds) {
    const scenario = createDeterministicChaosScenario(seed, chaosRounds);
    const result = runAcceptance(scenario, options.sla ?? {});
    chaos.push({
      seed,
      scenarioId: result.scenarioId,
      rounds: result.sla.rounds,
      allOk: result.sla.acceptance.allOk,
      acceptance: result.sla.acceptance,
      critical: result.sla.critical,
      global: result.sla.global,
      hardViolations: result.sla.hardConstraints.violations,
    });
  }

  const allOk = primary.sla.acceptance.allOk
    && chaos.every((item) => item.allOk);

  return {
    schema: 'power-cap-budget-controller/acceptance@1',
    allOk,
    stress: {
      scenarioId: primary.scenarioId,
      title: primary.title,
      report: primary.report,
      sla: primary.sla,
    },
    chaos,
  };
}

export function renderAcceptanceText(result) {
  const sla = result.stress.sla;
  const acceptance = sla.acceptance;
  const percent = (ratio) => `${(Number(ratio ?? 0) * 100).toFixed(2)}%`;
  const lines = [
    `压力验收：${result.stress.title}`,
    `结论: ${result.allOk ? 'PASS' : 'FAIL'}`,
    `轮次: ${sla.rounds}｜硬约束: ${acceptance.hardConstraintOk ? '通过' : '违规'}`,
    `关键吞吐: ${percent(sla.critical.throughputRatio)}（门槛 ${percent(acceptance.minCriticalThroughputRatio)}，单节点最低 ${percent(sla.critical.minimumNodeThroughputRatio)}）`,
    `关键 deadline 缺失: ${sla.critical.deadlineMissRounds}/${sla.critical.activeRounds}`,
    `稳定性: ${acceptance.stabilityOk ? '无持续自激振荡' : '检测到持续振荡'}｜控制器自激换向 ${sla.critical.controllerInducedReversals}`,
    `内置压力场景验收: ${acceptance.allOk ? 'PASS' : 'FAIL'}`,
  ];

  for (const node of sla.nodes) {
    lines.push(
      `  - ${node.nodeId}${node.critical ? '（关键）' : ''}: 吞吐 ${percent(node.throughputRatio)}｜deadline 缺失 ${node.deadlineMissRounds}｜换向 ${node.reversals}（强制 ${node.forcedReversals}）｜自激 ${node.controllerInducedReversals}｜振荡 ${node.controllerOscillation ? '是' : '否'}`,
    );
  }

  if (result.chaos.length > 0) {
    lines.push(`确定性混沌压测: ${result.chaos.filter((item) => item.allOk).length}/${result.chaos.length} 通过`);
    for (const item of result.chaos) {
      lines.push(
        `  - seed=${item.seed}: ${item.allOk ? 'PASS' : 'FAIL'}｜关键吞吐 ${percent(item.critical.throughputRatio)}｜deadline ${item.critical.deadlineMissRounds}｜自激换向 ${item.critical.controllerInducedReversals}｜硬违规 ${item.hardViolations.length}`,
      );
    }
  }

  if (!result.allOk) {
    lines.push('失败项:');
    for (const [key, ok] of Object.entries(acceptance)) {
      if (typeof ok === 'boolean' && !ok) lines.push(`  - ${key}`);
    }
    for (const item of result.chaos.filter((item) => !item.allOk)) {
      lines.push(`  - chaos seed=${item.seed}: ${JSON.stringify(item.acceptance)}`);
      if (item.hardViolations.length > 0) lines.push(`    violations: ${JSON.stringify(item.hardViolations.slice(0, 5))}`);
    }
  }
  return lines.join('\n');
}
