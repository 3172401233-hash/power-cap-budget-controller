#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runScenario } from './scenario-runner.js';
import { renderScenarioText } from './report-text.js';
import { runStressAcceptance, renderAcceptanceText } from './acceptance.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundledScenarioPath = path.join(repoRoot, 'scenarios', 'rack-power-cap.json');

function parseArgs(argv) {
  const args = {
    command: null,
    format: 'text',
    out: null,
    allRounds: false,
    scenarioPath: null,
    chaosSeedCount: 4,
    includeChaos: true,
    chaosRounds: 48,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--format' || token === '-f') {
      args.format = argv[index + 1];
      index += 1;
    } else if (token.startsWith('--format=')) {
      args.format = token.slice('--format='.length);
    } else if (token === '--json') {
      args.format = 'json';
    } else if (token === '--text') {
      args.format = 'text';
    } else if (token === '--out' || token === '-o') {
      args.out = argv[index + 1];
      index += 1;
    } else if (token === '--all-rounds') {
      args.allRounds = true;
    } else if (token === '--chaos-seeds') {
      args.chaosSeedCount = Number(argv[index + 1]);
      index += 1;
    } else if (token.startsWith('--chaos-seeds=')) {
      args.chaosSeedCount = Number(token.slice('--chaos-seeds='.length));
    } else if (token === '--chaos-rounds') {
      args.chaosRounds = Number(argv[index + 1]);
      index += 1;
    } else if (token === '--no-chaos') {
      args.includeChaos = false;
    } else if (token === '--help' || token === '-h') {
      args.command = 'help';
    } else if (token.startsWith('-')) {
      throw new Error(`未知参数: ${token}`);
    } else {
      positional.push(token);
    }
  }
  args.command = args.command ?? positional.shift() ?? 'help';
  args.scenarioPath = positional[0] ?? null;
  if (!Number.isInteger(args.chaosSeedCount) || args.chaosSeedCount < 0 || args.chaosSeedCount > 20) {
    throw new Error('--chaos-seeds 必须是 0..20 的整数');
  }
  if (!Number.isInteger(args.chaosRounds) || args.chaosRounds < 10 || args.chaosRounds > 500) {
    throw new Error('--chaos-rounds 必须是 10..500 的整数');
  }
  if (!['json', 'text'].includes(args.format)) {
    throw new Error(`--format 只支持 json 或 text，收到: ${args.format}`);
  }
  return args;
}

function printHelp() {
  process.stdout.write(`power-cap-budget-controller — 机柜功率封顶动态分配（Node.js ${process.version}，零依赖）

用法:
  node src/cli.js demo [--format json|text] [--out <file>] [--all-rounds]
  node src/cli.js run <scenario.json> [--format json|text] [--out <file>] [--all-rounds]
  node src/cli.js acceptance [stress-scenario.json] [--format json|text] [--out <file>]
                          [--chaos-seeds <n>] [--chaos-rounds <n>] [--no-chaos]
  node src/cli.js --help

命令:
  demo              运行内置 scenarios/rack-power-cap.json（双节点争抢 + 单次突发 + 冷却故障 + 恢复）
  run <file>        运行自定义场景 JSON（所有功率字段单位为 W）
  acceptance [file] 运行突发负载 + 冷却能力下降压力验收，并附加确定性混沌压测

选项:
  --format, -f      输出格式: text（默认，中文轮次表）或 json（完整机器可读报告）
  --json            等价于 --format json
  --text            等价于 --format text
  --out, -o <path>  将报告写入文件（JSON 或文本），同时在 stdout 打印摘要
  --all-rounds      文本输出包含全部轮次（默认即输出全部轮次，保留该开关兼容）
  --chaos-seeds <n> acceptance 附加混沌种子数（默认 4，0 关闭）
  --chaos-rounds <n> 每个混沌轨迹轮数（默认 48）
  --no-chaos        只运行指定压力场景
  --help, -h        显示本帮助

测试:
  node --test
`);
}

async function loadScenario(args) {
  if (args.command === 'demo') {
    const raw = await readFile(bundledScenarioPath, 'utf8');
    return { scenario: JSON.parse(raw), source: bundledScenarioPath };
  }
  if (args.command === 'run') {
    if (!args.scenarioPath) {
      throw new Error('run 需要提供场景文件路径，例如: node src/cli.js run scenarios/rack-power-cap.json');
    }
    const resolved = path.resolve(process.cwd(), args.scenarioPath);
    const raw = await readFile(resolved, 'utf8');
    return { scenario: JSON.parse(raw), source: resolved };
  }
  throw new Error(`未知命令: ${args.command}（支持 demo / run）`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') {
    printHelp();
    return 0;
  }

  if (args.command === 'acceptance') {
    const stressPath = args.scenarioPath
      ? path.resolve(process.cwd(), args.scenarioPath)
      : undefined;
    const chaosSeeds = args.includeChaos && args.chaosSeedCount > 0
      ? Array.from({ length: args.chaosSeedCount }, (_, index) => 7177601 + index)
      : [];
    const result = await runStressAcceptance({
      stressPath,
      chaosSeeds,
      chaosRounds: args.chaosRounds,
    });
    const output = args.format === 'json'
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${renderAcceptanceText(result)}\n`;
    if (args.out) {
      await writeFile(path.resolve(process.cwd(), args.out), output, 'utf8');
      process.stdout.write(`验收报告已写入 ${args.out}（结论 ${result.allOk ? 'PASS' : 'FAIL'}）\n`);
    } else {
      process.stdout.write(output);
    }
    return result.allOk ? 0 : 3;
  }

  const { scenario, source } = await loadScenario(args);
  const report = runScenario(scenario);

  let output;
  if (args.format === 'json') {
    output = `${JSON.stringify(report, null, 2)}\n`;
  } else {
    output = `${renderScenarioText(report, { allRounds: args.allRounds })}\n`;
  }

  if (args.out) {
    await writeFile(path.resolve(process.cwd(), args.out), output, 'utf8');
    process.stdout.write(`报告已写入 ${args.out}（来源场景: ${source}，${report.summary.rounds} 轮，不变量 ${report.summary.invariantOk ? '全部满足' : '存在违规'}）\n`);
    return report.summary.invariantOk ? 0 : 3;
  }
  process.stdout.write(output);
  return report.summary.invariantOk ? 0 : 3;
}

main().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error) => {
  process.stderr.write(`[power-cap] 错误: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
