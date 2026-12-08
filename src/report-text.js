/**
 * Human-readable Chinese text rendering for round reports and scenario runs.
 * All power figures are watts (W); kW is shown in parentheses for large values.
 */

function formatW(value) {
  if (value == null) return '—';
  const watts = Math.round(value);
  if (Math.abs(watts) >= 10000) return `${watts} W (${(watts / 1000).toFixed(2)} kW)`;
  return `${watts} W`;
}

function pad(value, width) {
  const text = String(value ?? '');
  return text.length >= width ? text.slice(0, width) : `${text}${' '.repeat(width - text.length)}`;
}

function formatPercent(ratio) {
  return `${(Number(ratio ?? 0) * 100).toFixed(2)}%`;
}

const ACTION_LABELS = Object.freeze({
  allocate: '首轮分配',
  increase: '上调',
  decrease: '下调',
  hold: '保持',
  cooling_throttle: '冷却硬钳位',
  standby: '待机保持',
  off: '断电/零分配',
});

const STATUS_LABELS = Object.freeze({
  running: '运行中',
  queued: '排队',
  paused: '暂停',
  completed: '已完成',
  failed: '故障',
  cancelled: '已取消',
  unknown: '未知',
});

const EVENT_LABELS = Object.freeze({
  burst_debounced: '突发防抖（不调整）',
  demand_settled: '需求确认更新',
  cooling_fault: '冷却故障',
  cooling_recovered: '冷却恢复',
  cooling_breach: '冷却超限告警',
  cooling_capacity_derate: '机柜冷却预算下降',
  cooling_capacity_recover: '机柜冷却预算恢复',
});

export function renderRoundText(round) {
  const lines = [];
  const budget = round.budget;
  lines.push(`── 第 ${round.round} 轮 · 功率单位 W ─────────────────────────────`);
  lines.push(
    `总预算 ${formatW(budget.totalBudgetW)}｜安全余量 ${formatW(budget.safetyMarginW)}（${(budget.safetyMarginRatio * 100).toFixed(0)}%）`
    + `｜电气可分配池 ${formatW(budget.allocatableBudgetW)}`
    + (budget.coolingCapacityW != null
      ? `｜冷却预算 ${formatW(budget.coolingCapacityW)}｜有效硬池 ${formatW(budget.effectivePoolW)}`
      : '')
    + `｜已分配 ${formatW(budget.totalAllocatedW)}`
    + `｜未使用 ${formatW(budget.unusedBudgetW)}`,
  );
  if (round.cooling.faults.length > 0) {
    const faultText = round.cooling.faults
      .map((fault) => `${fault.nodeId}=${fault.status === 'failed' ? '故障' : '降级'}上限 ${formatW(fault.coolingLimitW)}`)
      .join('；');
    lines.push(`冷却状态：${faultText}`);
  } else {
    lines.push('冷却状态：全部正常');
  }

  lines.push(
    `${pad('节点', 16)}${pad('类别', 12)}${pad('任务', 8)}${pad('优先级', 6)}`
    + `${pad('需求', 9)}${pad('实测', 9)}${pad('冷却上限', 10)}${pad('目标', 9)}${pad('上轮', 9)}${pad('本轮分配', 10)}动作`,
  );
  for (const allocation of round.allocations) {
    const classLabel = allocation.nodeClass === 'accelerator' ? '加速器'
      : allocation.nodeClass === 'server' ? '服务器' : allocation.nodeClass;
    lines.push(
      `${pad(allocation.nodeId, 16)}`
      + `${pad(classLabel, 12)}`
      + `${pad(STATUS_LABELS[allocation.taskStatus] ?? allocation.taskStatus, 8)}`
      + `${pad(allocation.critical ? `${allocation.priority}★` : allocation.priority, 6)}`
      + `${pad(allocation.requestedDemandW ?? '—', 9)}`
      + `${pad(allocation.measuredPowerW ?? '—', 9)}`
      + `${pad(allocation.coolingLimitW ?? '∞', 10)}`
      + `${pad(allocation.targetW, 9)}`
      + `${pad(allocation.previousAllocatedW ?? '—', 9)}`
      + `${pad(allocation.allocatedW, 10)}`
      + `${ACTION_LABELS[allocation.action] ?? allocation.action}`,
    );
    if (allocation.reasons.length > 0 && allocation.action !== 'hold') {
      lines.push(`    ↳ ${allocation.nodeId} 依据: ${allocation.reasons.join(', ')}`);
    }
  }

  if (round.events.length > 0) {
    lines.push('事件:');
    for (const event of round.events) {
      lines.push(`  [r${event.round}] ${EVENT_LABELS[event.type] ?? event.type} ${event.nodeId ? `${event.nodeId} ` : ''}${event.message ?? ''}`);
    }
  }
  if (round.warnings.length > 0) {
    for (const warning of round.warnings) {
      lines.push(`  ⚠ ${warning.message}`);
    }
  }
  if (!round.invariants.ok) {
    lines.push(`  ✗ 不变量校验失败: ${JSON.stringify(round.invariants.violations)}`);
  } else {
    lines.push('不变量: 预算与冷却硬约束全部满足 ✓');
  }
  return lines.join('\n');
}

export function renderScenarioText(report, options = {}) {
  const allRounds = options.allRounds === true;
  const lines = [];
  lines.push(`# ${report.title}`);
  lines.push('机柜 power cap 动态分配推演（纯离线确定性模拟，不控制真实硬件；功率单位：W，1 kW = 1000 W）');
  lines.push('预算顺序：① 安全余量预留 → ② 冷却/铭牌硬上限 → ③ 任务状态准入 → ④ 关键节点与优先级降序 → ⑤ 同优先级按确认需求比例分配 → ⑥ 剩余留作机柜余量');
  lines.push('防抖策略：需求需连续 2 轮确认才更新基线，单轮突发不改变分配；分配量按爬坡速率渐变，冷却/预算硬约束即时钳位。');
  lines.push('');

  for (const round of report.rounds) {
    lines.push(renderRoundText(round));
    lines.push('');
  }

  const summary = report.summary;
  lines.push('── 推演汇总 ─────────────────────────────');
  lines.push(`总轮数: ${summary.rounds}｜不变量全部满足: ${summary.invariantOk ? '是 ✓' : '否 ✗'}`);
  lines.push(`突发防抖轮次: ${summary.burstRounds}｜冷却故障事件: ${summary.coolingFaultRounds}｜冷却恢复事件: ${summary.coolingRecoveryRounds}｜冷却超限实测: ${summary.coolingBreachEvents}`);
  lines.push(`最终分配(W): ${Object.entries(summary.finalAllocations).map(([id, watts]) => `${id}=${watts}`).join('，')}`);
  lines.push(`最终冷却状态: ${summary.finalCoolingStatus}`);
  if (!summary.invariantOk) {
    lines.push(`违规: ${JSON.stringify(summary.violations)}`);
  }
  if (report.sla) {
    const sla = report.sla;
    const acceptance = sla.acceptance;
    lines.push('── 量化 SLA 验收 ─────────────────────────────');
    lines.push(`验收结论: ${acceptance.allOk ? 'PASS ✓' : 'FAIL ✗'}（关键吞吐门槛 ${formatPercent(acceptance.minCriticalThroughputRatio)}）`);
    lines.push(
      `关键吞吐: ${formatPercent(sla.critical.throughputRatio)}（单节点最低 ${formatPercent(sla.critical.minimumNodeThroughputRatio)}）`
      + `｜关键 deadline 缺失: ${sla.critical.deadlineMissRounds}/${sla.critical.activeRounds}`
      + `｜持续振荡: ${acceptance.stabilityOk ? '无' : '有'}`,
    );
    for (const node of sla.nodes) {
      lines.push(
        `  - ${node.nodeId}${node.critical ? '（关键）' : ''}: 吞吐 ${formatPercent(node.throughputRatio)}`
        + `｜deadline 缺失 ${node.deadlineMissRounds}`
        + `｜换向 ${node.reversals}（强制 ${node.forcedReversals}）`
        + `｜控制器自激 ${node.controllerInducedReversals}`
        + `｜振荡 ${node.controllerOscillation ? '是' : '否'}`,
      );
    }
    if (!acceptance.allOk) {
      lines.push(`SLA 失败项: ${Object.entries(acceptance).filter(([, value]) => value === false).map(([key]) => key).join(', ')}`);
    }
  }
  return lines.join('\n');
}
