import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const cliPath = path.join(repoRoot, 'src', 'cli.js');
const scenarioPath = path.join(repoRoot, 'scenarios', 'rack-power-cap.json');
const nodeBin = process.execPath;

function runCli(args) {
  return spawnSync(nodeBin, [cliPath, ...args], { encoding: 'utf8', cwd: repoRoot });
}

describe('CLI', () => {
  test('demo --format json 输出可解析的完整报告且退出码 0', () => {
    const result = runCli(['demo', '--format', 'json']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.schema, 'power-cap-budget-controller/report@1');
    assert.equal(report.unit, 'W');
    assert.equal(report.summary.rounds, 20);
    assert.equal(report.summary.invariantOk, true);
    assert.equal(report.summary.finalAllocations['accel-gpu'], 3200);
    const faultRound = report.rounds.find((round) => round.round === 10);
    assert.equal(faultRound.allocations.find((a) => a.nodeId === 'accel-gpu').allocatedW, 1500);
  });

  test('demo 文本报告包含功率单位、预算顺序与三个关键剧情', () => {
    const result = runCli(['demo', '--format', 'text']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    for (const section of [
      '功率单位：W',
      '预算顺序：',
      '安全余量',
      '突发防抖（不调整）',
      '冷却故障',
      '冷却恢复',
      '不变量: 预算与冷却硬约束全部满足',
      'server-core',
      'accel-gpu',
    ]) {
      assert.ok(result.stdout.includes(section), `文本报告缺少片段: ${section}`);
    }
  });

  test('run <scenario.json> --json 回放指定场景', () => {
    const result = runCli(['run', scenarioPath, '--json']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.scenarioId, 'rack-power-cap-narrative-2026-12-07');
    assert.equal(report.events.length > 0, true);
  });

  test('--out 将报告写入文件', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'power-cap-cli-'));
    const outPath = path.join(tmpDir, 'report.json');
    const result = runCli(['demo', '--json', '--out', outPath]);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const report = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(report.summary.rounds, 20);
    assert.ok(result.stdout.includes('报告已写入'));
  });

  test('自定义场景文件可被 run 执行', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'power-cap-scenario-'));
    const customPath = path.join(tmpDir, 'custom.json');
    writeFileSync(customPath, JSON.stringify({
      title: 'custom-two-node',
      controller: { totalBudgetW: 5000, safetyMarginW: 0 },
      nodes: [
        { id: 'a', kind: 'server', priority: 100, coolingLimitW: 4000 },
        { id: 'b', kind: 'accelerator', priority: 10, coolingLimitW: 4000 },
      ],
      rounds: [{
        at: 1,
        nodes: [
          { id: 'a', requestedPowerW: 3000 },
          { id: 'b', requestedPowerW: 3000 },
        ],
      }],
    }));
    const result = runCli(['run', customPath, '--json']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.summary.finalAllocations, { a: 3000, b: 2000 });
  });

  test('--help 打印用法；缺少场景路径时退出码非 0', () => {
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('node --test'));

    const missing = runCli(['run']);
    assert.notEqual(missing.status, 0);
    assert.ok(missing.stderr.includes('run 需要提供场景文件路径'));
  });
});
