# power-cap-budget-controller

机柜 power cap（功率封顶）动态分配器：在**服务器**与**加速器**之间，按每轮的**总电气预算、机柜冷却预算、节点功耗/需求、优先级、冷却上限、任务状态和 SLA 保底**计算每个节点的本轮功率上限，并预留**安全余量**。内置需求确认、突发防抖、爬坡限速和硬池安全修复，避免 power cap 后大幅反复调整；机柜冷却预算与节点冷却限额都是不可突破的硬约束，关键任务默认保留至少 80% 需求保底。

- 运行时：Node.js **24.16.0**（`package.json` 声明 `engines.node >= 24.16.0`），纯 ESM、**零第三方依赖**。
- 测试：使用内置 `node:test` + `node:assert/strict`，题目要求的 `node --test` 一键执行，当前 **39/39 通过**。
- 压力验收：`npm run acceptance` 回放 42 轮“突发负载 + 冷却能力下降”场景，并附加 4 组确定性混沌轨迹；自动判定硬约束、关键吞吐 ≥80%、关键 deadline 零缺失和无持续自激振荡。
- 性质：纯本地、离线、确定性推演；不连接 BMC/PDU/散热控制器，不操作真实硬件。场景 JSON 与 CLI 输出均为模拟数据。

## 快速开始

```bash
node --test                 # 题目要求：运行全部 node:test 测试（退出码 0）
npm test                    # 等价于 node --test

node src/cli.js demo                       # 中文文本轮次表：内置完整剧情（20 轮）
node src/cli.js demo --format json         # 完整机器可读报告
node src/cli.js run scenarios/rack-power-cap.json --json
npm run acceptance                         # 42 轮压力场景 + 4 组混沌压测，PASS 退出码 0
node src/cli.js acceptance --format json  # 机器可读验收结果（含 SLA 指标）
node src/cli.js acceptance --no-chaos     # 只运行内置 42 轮压力场景
node src/cli.js demo --out /tmp/report.json
node src/cli.js --help
```

压力场景 `scenarios/rack-power-cap-stress.json` 的验收结果为 `allOk: true`：关键节点 `core-db` 42 轮吞吐 100%、deadline 缺失 0；r5/r7/r14 突发轮输出与上一轮一致；r13/r18 机柜冷却预算分别降至 3600 W/3200 W 时当轮总分配严格等于硬池，关键节点保持 2800 W（其节点冷却限为 3200 W）；r23 恢复后输出单调爬坡回到 `2800/3500/1200 W`。

内置场景 `scenarios/rack-power-cap.json` 复现全部关键剧情：基线分配 → GPU 单次突发被防抖忽略（r4）→ 持续高需求引发双/三节点争抢并逐步再分配（r6–r9）→ GPU 冷却 zone 故障降额 25%、当轮硬钳位 6000 W→1500 W 并触发超限告警（r10–r14）→ 冷却恢复、分配按爬坡单调回到基线（r15–r20）。

## 功率单位约定（重要）

- 内部与所有输入/输出字段的标准单位都是**瓦特（W，瓦）**，即“每轮允许/消耗的瞬时功率”。
- 换算关系：**1 kW = 1000 W**。代码导出 `kwToW(kw)` / `wToKw(w)` 辅助函数；CLI 文本对 ≥10000 W 的数值额外括号显示 kW。
- 字段名一律以 `W` 结尾表示瓦（如 `totalBudgetW`、`coolingLimitW`、`requestedPowerW`、`allocatedW`、`safetyMarginW`）。场景中不要混用 kW；若手头数据是 kW，请先乘 1000。
- 分配结果默认按整数瓦（`roundingW: 1`）输出；同优先级比例分配使用“最大余数法”保证各节点分配之和严格等于可分配池（按 `roundingW` 量子对齐）。
- 一个 `allocate()` 调用对应一个控制轮（round）；轮次是离散时间片，算法不依赖墙上时钟，因此测试完全可重复。

## 预算顺序（分配瀑布）

每轮按以下固定顺序确定分配，顺序本身就是 `README` 约定的“预算顺序”，报告 `allocations[].reasons` 会标注命中的步骤：

1. **安全余量优先预留**：`safetyMarginW`（绝对量，优先）或 `safetyMarginRatio`（默认 `0.05`，即总预算的 5%）先从 `totalBudgetW` 中切出，**永不分配**。可分配池 `allocatableBudgetW = floor((totalBudgetW - safetyMarginW) / roundingW) * roundingW`。
2. **机柜冷却预算与节点冷却/铭牌硬上限**：机柜级 `coolingCapacityW`（或 `cooling.capacityW/rackCapacityW`、冷却 zone `capacityW` 之和）先形成冷却硬池；有效分配池 `effectivePoolW = min(电气可分配池, coolingCapacityW - coolingSafetyMarginW)`。每个节点的有效冷却上限取 `node.coolingLimitW`、观测/节点级 `cooling.limitW|derateRatio`、冷却 zone 覆盖中的**最紧约束**；再与 `ratedPowerW/maxPowerW` 取 min 得到 `ceilingW`。任何分配同时满足 `Σ allocatedW ≤ effectivePoolW/coolingCapacityW` 与 `allocatedW ≤ coolingLimitW`，优先级再高也不能突破。
3. **任务状态准入**：`running` 节点按确认需求参与分配；`paused` 只保留 `standbyW`（默认 0）；`queued / completed / failed / cancelled` 分配 0（失败节点安全断电，`action: "off"`）。状态支持英文枚举与中文别名（如 `运行中/排队中/已暂停/已完成/故障`）。
4. **关键节点与优先级排序**：`critical: true`（或 `priorityTier: "critical"`，映射 1000）构成最高类；其余按数值 `priority` 降序（内置层级 `critical=1000 / high=100 / normal=50 / low=10`，显式 `priority` 数字优先）；`id` 仅作确定性平局。
5. **同优先级类内需求加权比例分配**：同一优先级类的节点共享当前剩余池，按各自 `wantW = min(确认需求, 冷却/铭牌上限)` 比例分配；预算不足以满足总需求时按比例切分并用最大余数法取整（低优先级类在高优先级类满足后才看到剩余预算）。单节点类等价于严格优先级瀑布（高优先级先拿满需求，低优先级拿剩余）。
6. **剩余留作机柜余量**：所有节点需求都满足后，未使用预算计入 `budget.unusedBudgetW`，不强制花完。

每轮报告同时给出 `budget.safetyMarginW`（电气安全余量）、`budget.allocatableBudgetW`（电气可分配池）、`budget.coolingCapacityW`（机柜冷却预算）、`budget.effectivePoolW`（电气/冷却最紧硬池）、`budget.totalAllocatedW`（本轮分配量合计）、`budget.unusedBudgetW`（有效硬池未用）以及每个节点的 `targetW`（瀑布目标）、`guaranteedW`（关键 SLA 保底）与 `allocatedW`（经平滑/硬约束后的实际下发上限）。

## 防振荡与突发处理

真实机柜里单个负载脉冲很常见，朴素控制器会因一轮尖峰重算并把所有节点反复削减/恢复。本实现的动态层（`src/power-cap-controller.js` 的 `PowerCapController`）：

- **需求滤波与确认**：原始需求（`demandW ?? requestedPowerW ?? requestedDemandW ?? measuredPowerW`）做 EWMA（`ewmaAlpha` 默认 0.5，仅用于遥测平滑展示）；需求相对已确认基线的变化需超过死区（`deadbandRatio` 默认 2%，另可设 `deadbandW`）并**连续 `confirmRounds`（默认 2）轮同向**才提升为 `confirmedDemandW` 并驱动目标。单轮突发在确认前被丢弃，轮次报告记录 `burst_debounced` 事件。
- **突发识别**：单轮需求超过 `confirmed + max(burstMinDeltaW=50W, confirmed * burstJumpRatio=25%)` 且尚未确认时，标记为突发并保持上一轮分配。测试直接断言突发轮所有节点 `deltaW >= 0` 且分配与上一轮深相等。
- **爬坡限速**：目标变化后，下发上限每轮按比例逼近目标——上调步长 ≤ `maxRampUpRatio`（默认 25%）× `max(上轮上限, 目标)`，下调步长 ≤ `maxRampDownRatio`（默认 50%）× 上轮上限；从 0 恢复时按目标的 25% 起步，避免零值爬行。
- **关键 SLA 保底**：`criticalGuaranteeRatio` 默认 `0.8`，规划器先为 `critical: true` 节点预留至少 80% 的 `wantW`；剩余预算仍按关键类优先和优先级瀑布分配。验收场景中关键节点因此在冷却预算下降时仍拿到全额确认需求。
- **硬约束即时生效**：节点冷却上限下降（冷却故障）不受爬坡限制，当轮直接钳到新冷却限（`clampedByCooling`、`action: "cooling_throttle"`）；机柜冷却预算下降时产生 `cooling_capacity_derate` 事件并把有效硬池收紧，爬坡滞后造成的超支由安全修复按优先级从低到高修到目标，确保 `Σ allocatedW ≤ effectivePoolW` 且 `≤ coolingCapacityW`。
- **任务状态切换是离散权威动作**：节点变为 `completed/failed/queued/paused` 时直接落到状态对应的目标（0 或 `standbyW`），不做爬坡。
- **每轮不变量校验**：`checkRoundInvariants(round)` 检查有效池/冷却预算合计、含电气余量总预算、非负与每节点冷却限；场景汇总要求 `summary.invariantOk === true`。

## 冷却故障与恢复语义

- 冷却来源：节点配置 `coolingLimitW`（基线）；轮次输入 `cooling.zones[zoneId]`（节点用 `coolingZone` 关联）或 `cooling.nodes[nodeId]`；观测内也可带 `cooling: { status, limitW, derateRatio }`。
- 状态：`ok / degraded / failed`（兼容 `normal/healthy/recovered/降级/故障/恢复` 等别名）。未显式给系数时，`degraded` 按基线 **0.6**、`failed` 按 **0.2** 降额；也可用 `derateRatio`（0–1）或绝对 `limitW` 指定。多个来源取**最紧候选**。
- 故障轮：冷却上限骤降 → 当轮硬钳位；若 `measuredPowerW` 仍高于新冷却限（硬件节流滞后），产生 `cooling_breach`（severity `critical`）事件与 `excessW`，提示必须立即节流。
- 恢复轮：冷却状态回到 `ok` 后上限恢复基线，分配受爬坡速率约束单调回升（测试断言恢复期 caps 非递减并最终回到需求/基线）；状态跳变产生 `cooling_fault` / `cooling_recovered` 事件。

## SLA、Deadline 与振荡验收

`src/sla-evaluator.js` 的 `evaluateReport(report, options)` 把题面三条验收标准落成确定性指标；`runScenario(scenario)` 会自动把结果挂到 `report.sla`，CLI JSON 也会输出该字段。

- **硬冷却预算**：逐轮调用 `checkRoundInvariants`，并额外校验 `Σ allocatedW ≤ budget.coolingCapacityW/effectivePoolW` 与每个节点 `allocatedW ≤ coolingLimitW`。
- **关键吞吐**：每轮服务瓦数按 `min(allocatedW, requestedDemandW)` 计，避免把高于当前需求的陈旧 cap 重复计入；`critical.throughputRatio = Σ critical servedW / Σ critical requestedW`，同时检查每个关键节点的最低比率。默认门槛 `minCriticalThroughputRatio: 0.8`，即下降不超过 20%。
- **Deadline**：默认把一轮的 `deadlineDemandW`（缺省等于 `requestedDemandW`）作为该控制片必须服务的功率；`deadlineMissRounds` 记录 `allocatedW < deadlineDemandW - deadlineToleranceW` 的轮次。验收场景对关键节点设置 `maxCriticalDeadlineMissRatio: 0`。
- **稳定/防振荡**：先按 `max(reversalMinDeltaW=25W, reversalDeadbandRatio=2% × cap)` 忽略死区内微小移动，再统计有意义的方向反转。冷却/预算硬事件轮次标记为 `forcedReversals`，由 `targetW/confirmedDemandW` 方向变化解释的反转标记为 `targetDrivenReversals`；只有“目标和硬约束未解释、且 5 轮窗口内出现超过 2 次控制器自激反转”才判定 `controllerOscillation/sustainedOscillation`。合成的 `1000→900→1000→900→1000` 报告有专门测试证明检测器不会永远返回 false。
- **端到端命令**：`npm run acceptance` 运行 `scenarios/rack-power-cap-stress.json` 并追加确定性混沌轨迹；文本输出逐节点指标，JSON 输出完整 `sla` 与混沌摘要。退出码在 `allOk` 时为 0，否则为 3。

```js
import { runScenario, evaluateReport } from './src/index.js';
import { readFile } from 'node:fs/promises';

const scenario = JSON.parse(await readFile('./scenarios/rack-power-cap-stress.json', 'utf8'));
const report = runScenario(scenario);
console.log(report.sla.acceptance); // { hardConstraintOk, criticalThroughputOk, criticalDeadlineOk, stabilityOk, allOk }
```

## 代码使用

```js
import { PowerCapController, planAllocation, runScenario } from './src/index.js';

// 1) 无状态单轮规划（适合嵌入已有调度器）
const plan = planAllocation({
  totalBudgetW: 8000,
  safetyMarginRatio: 0.05,
  nodes: [
    { id: 'server-core', kind: 'server', priority: 100, critical: true, coolingLimitW: 4000, demandW: 2600 },
    { id: 'accel-gpu', kind: 'accelerator', priority: 70, coolingLimitW: 6000, demandW: 5200 },
  ],
});
console.log(plan.allocations); // 每节点 targetW / reasons / budgetConstrained

// 2) 有状态逐轮控制器（防抖 + 爬坡 + 硬约束）
const controller = new PowerCapController({
  totalBudgetW: 8000,
  safetyMarginRatio: 0.05,
  smoothing: { confirmRounds: 2, maxRampUpRatio: 0.25, maxRampDownRatio: 0.5 },
  nodes: [ /* id/kind/priority/critical/coolingZone/coolingLimitW/ratedPowerW/standbyW */ ],
});
const round = controller.allocate({
  nodes: [
    { id: 'accel-gpu', taskStatus: 'running', requestedPowerW: 5200, measuredPowerW: 5180 },
  ],
  cooling: { zones: { 'zone-b': { status: 'failed', derateRatio: 0.25 } } }, // 可选
});
console.log(round.budget.safetyMarginW, round.allocations.map(a => [a.nodeId, a.allocatedW]));

// 3) 回放完整 JSON 场景并得到汇总报告
import { readFile } from 'node:fs/promises';
const scenario = JSON.parse(await readFile('./scenarios/rack-power-cap.json', 'utf8'));
const report = runScenario(scenario);
```

CLI 退出码：报告不变量全部满足为 `0`；存在不变量违规为 `3`；用法/IO 错误为 `1`。

## 输入 Schema（摘要）

`PowerCapController(options)` / 场景 `controller` 字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `totalBudgetW` | 必填 | 机柜每轮总预算（W，正数） |
| `safetyMarginW` | 无 | 绝对安全余量（W），优先于比例 |
| `safetyMarginRatio` | `0.05` | 安全余量占总预算比例，`[0,1)` |
| `roundingW` | `1` | 分配量化步长（W） |
| `coolingCapacityW` | 无 | 机柜级总冷却预算（W）；也可按轮在 `allocate({coolingCapacityW})` 或 `cooling.capacityW` 中给出 |
| `coolingSafetyMarginRatio` | `0` | 机柜冷却预算预留比例，`[0,1)`；有效冷却池为 `coolingCapacityW × (1 - ratio)` |
| `criticalGuaranteeRatio` | `0.8` | 关键节点需求的最低预留比例，`[0,1]`；设为 `0` 可回到纯优先级瀑布 |
| `smoothing.*` | 见 `DEFAULT_SMOOTHING` | `ewmaAlpha/confirmRounds/deadbandRatio/deadbandW/burstJumpRatio/burstMinDeltaW/maxRampUpRatio/maxRampDownRatio` |
| `nodes[]` | 必填 | `id`（唯一）、`label`、`kind`（`server`/`accelerator` 等，用于分类）、`priority` 数字或 `priorityTier`、`critical`、`coolingZone`、`coolingLimitW`、`ratedPowerW/maxPowerW`、`standbyW`、`taskStatus`、`initialCapW` |
| `cooling` | `{zones:{},nodes:{}}` | 基线冷却状态；支持 `status/derateRatio/limitW`、zone/node 覆盖，以及 `capacityW/rackCapacityW/totalCapacityW` 机柜冷却容量 |

每轮 `allocate(input)`：`input.budgetW`（可选本轮总预算覆盖）、`input.coolingCapacityW`（可选本轮机柜冷却预算覆盖）、`input.nodes[]`（观测：`id`、`taskStatus`、`demandW/requestedPowerW/requestedDemandW/measuredPowerW`、`deadlineDemandW/deadlinePowerW`、`cooling:{status,limitW,derateRatio}`）、`input.cooling`（`{capacityW, zones:{id:{status,derateRatio,limitW,capacityW}}, nodes:{id:...}}`）。未提供观测的节点沿用上一轮观测。

轮次输出关键字段：`round`、`budget{totalBudgetW,safetyMarginW,allocatableBudgetW,coolingCapacityW,coolingSafetyMarginW,effectivePoolW,totalTargetW,totalAllocatedW,unusedBudgetW,unusedElectricalBudgetW,headroomW,allocatedRatio}`、`cooling{status,faults[]}`、`allocations[]{nodeId,nodeClass,taskStatus,priority,critical,requestedDemandW,deadlineDemandW,measuredPowerW,confirmedDemandW,smoothedDemandW,coolingLimitW,coolingStatus,targetW,guaranteedW,previousAllocatedW,allocatedW,deltaW,rampLimited,clampedByCooling,coolingBudgetClamped,budgetConstrained,action,reasons}`、`events[]`（`burst_debounced/demand_settled/cooling_fault/cooling_recovered/cooling_breach/cooling_capacity_derate/cooling_capacity_recover`）、`warnings[]`、`invariants{ok,violations[]}`。完整场景报告额外包含 `sla`。

## 测试覆盖（`node --test`）

| 要求场景 | 测试位置 | 关键断言 |
| --- | --- | --- |
| 双节点争抢 | `test/power-cap-controller.test.js`（“双节点争抢…”“同优先级…”）、`test/scenario-narrative.test.js`（r7–r9）、`test/cli.test.js`（自定义场景） | 预算 6000 W 时高优先级服务器得 4000 W、加速器得剩余 2000 W；同优先级按需求比例/最大余数；场景 r9 收敛到 `2600/5000/0` |
| 冷却故障 | `test/power-cap-controller.test.js`（“冷却故障当轮立即硬钳位…”“关键节点…”）、`test/scenario-narrative.test.js`（r10–r14） | 冷却 6000→1200 W 当轮 `allocatedW===1200`、`clampedByCooling`、`cooling_fault/breach` 事件；`critical` 节点 4000→1000 W 同样不超限 |
| 冷却恢复 | 同上恢复用例与场景 r15–r20 | `cooling_recovered` 事件；恢复序列 `1200→2200→3200→4000`（场景 `1500→2750→3200`）单调回升并回到基线 `2600/3200/1200` |
| 突发防抖/防振荡 | “单次突发不会削减任何节点…”“混沌随机突发轨迹 60 轮…” | 单轮 +4000 W 突发轮分配与上轮深相等、零节点下调；60 轮混沌轨迹每轮不变量成立 |
| 任务状态/校验/CLI | 状态切换用例、非法输入用例、`test/cli.test.js` | 完成→0、暂停→待机 80 W；重复 id/未知节点/非法参数抛错；CLI JSON/文本/`--out`/退出码 |
| 压力 + SLA | `test/stress-acceptance.test.js` | 42 轮压力场景硬冷却池零违规；关键吞吐 100%、deadline 0；r5/r7/r14 突发输出不变；r13/r18 冷却容量下降即时守池；恢复单调；合成振荡样本可被检出；3 组混沌与 `runStressAcceptance` 通过 |

测试文件：`test/power-cap-controller.test.js`（17 个）、`test/scenario-narrative.test.js`（6 个）、`test/cli.test.js`（6 个）、`test/stress-acceptance.test.js`（10 个），合计 **39 个用例**。

## 项目结构

```
package.json                 # ESM、npm scripts（test: node --test）、bin
index.js                     # 根入口，re-export src/index.js
src/power-cap-controller.js  # 单位/归一化、planAllocation 瀑布、PowerCapController 状态机、不变量校验
src/sla-evaluator.js        # 吞吐/deadline/硬冷却/振荡指标与 acceptance 判定
src/acceptance.js            # 内置压力场景运行器、确定性混沌场景生成器、文本验收报告
src/scenario-runner.js       # runScenario：按 rounds 回放并汇总
src/report-text.js           # 中文文本轮次表/场景报告
src/cli.js                   # demo / run / acceptance / --format / --out
scenarios/rack-power-cap.json# 20 轮基础剧情场景（W）
scenarios/rack-power-cap-stress.json # 42 轮突发 + 冷却能力下降压力场景（W）
test/*.test.js               # node:test 套件
```

## 调参建议

- 想要更激进的响应：把 `confirmRounds` 调到 `1`、`maxRampUpRatio/maxRampDownRatio` 调到 `1`（等价于每轮直接跟踪目标，仍保留冷却/预算硬约束）。
- 想要更强的抗抖动：增大 `confirmRounds`（3）、减小爬坡比例（0.1–0.2）、加大 `deadbandRatio`。
- 安全余量建议覆盖“计量误差 + 一轮爬坡超调 + 冷却降额前的滞后”；电气余量永不参与分配，机柜冷却预算可另设 `coolingSafetyMarginRatio`，最终硬约束以 `effectivePoolW` 为准。
- 若验收器使用自定义 deadline/吞吐口径，可直接调用 `evaluateReport(report, { minCriticalThroughputRatio, maxCriticalDeadlineMissRatio, oscillationWindowRounds, maxReversalsInWindow })` 调整阈值；控制器本身仍保证所有下发 cap 满足硬功率/冷却约束。
