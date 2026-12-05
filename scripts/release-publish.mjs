#!/usr/bin/env node
/**
 * 唯一允许推 tag 的入口：
 *   1) 校验三阶段验收凭证（verify / dev / local）
 *   2) 校验本地发版配置、远端连通性与三平台 CI 全绿
 *   3) 创建附注 tag 并以单次 `git push --atomic`（带瞬态网络重试）同步推送 main 与 tag
 *   4) 推后回查远端 SHA 对齐及云端 Release workflow 启动状态
 *
 * 用法：
 *   npm run release:push
 *   node scripts/release-publish.mjs --skip-remote-ci   # 仅紧急豁免远端 CI 校验时使用
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  buildAtomicReleasePushArgs,
  runWithTransientRetry,
  verifyRemoteRefsAligned,
} from './lib/release-push-guard.mjs';

const root = process.cwd();
const skipRemoteCi = process.argv.includes('--skip-remote-ci');

function run(cmd, args, { allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch (error) {
    if (allowFail) return null;
    const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim();
    const err = new Error(detail || error.message);
    err.stdout = error.stdout;
    err.stderr = error.stderr;
    throw err;
  }
}

function runOrExit(cmd, args) {
  try {
    return run(cmd, args);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

function runNetworkWithRetry(label, cmd, args) {
  try {
    return runWithTransientRetry(() => run(cmd, args), {
      maxAttempts: 3,
      delaysMs: [3000, 6000],
      onRetry: ({ attempt, maxAttempts, waitMs, detail }) => {
        const firstLine = detail.split(/\r?\n/).find((l) => l.trim()) || '网络超时';
        console.warn(
          `   ⚠ ${label} 第 ${attempt}/${maxAttempts} 次遇瞬态网络波动（${firstLine}），${waitMs / 1000}s 后重试…`
        );
      },
    });
  } catch (error) {
    console.error(`❌ ${label} 失败：\n${error.message}`);
    process.exit(1);
  }
}

console.log('① 校验三阶段验收凭证');
runOrExit(process.execPath, ['scripts/release-flow.mjs', 'require']);

console.log('\n② 校验本地发版配置与工作区');
runOrExit(process.execPath, ['scripts/check-release-gate.mjs']);

const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const tag = `v${version}`;
const head = runOrExit('git', ['rev-parse', 'HEAD']);

console.log('\n③ 探测远端连通性与三平台 CI 状态');
runNetworkWithRetry('远端连通性预检', 'git', ['ls-remote', '--heads', 'origin', 'main']);
if (!skipRemoteCi) {
  const ciJson = runNetworkWithRetry('查询三平台 CI 状态', 'gh', [
    'api',
    `repos/:owner/:repo/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=5`,
  ]);
  const runs = JSON.parse(ciJson || '{}').workflow_runs || [];
  const latest = runs[0];
  if (!latest) {
    console.error(`❌ 远端未找到 HEAD ${head.slice(0, 8)} 的三平台 CI 记录。`);
    console.error('   请先执行 git push origin main 等三平台 CI 全绿，或紧急时显式传 --skip-remote-ci。');
    process.exit(1);
  }
  if (latest.status !== 'completed' || latest.conclusion !== 'success') {
    console.error(
      `❌ 远端三平台 CI 尚未全绿（run #${latest.id}: status=${latest.status}, conclusion=${latest.conclusion ?? 'pending'}）。`
    );
    console.error('   请待三平台 CI 全部通过后再推 tag，避免白跑 40 分钟云端打包。');
    process.exit(1);
  }
  console.log(`   三平台 CI 已通过（run #${latest.id}）`);
} else {
  console.log('   已按 --skip-remote-ci 跳过远端 CI 校验');
}

console.log(`\n④ 确认附注 tag ${tag}`);
const existing = run('git', ['rev-list', '-1', tag], { allowFail: true });
if (existing && existing !== head) {
  console.error(`❌ tag ${tag} 已存在但指向 ${existing.slice(0, 8)}，不是 HEAD ${head.slice(0, 8)}。`);
  console.error('   请 bump 版本号后重新走流程，不要复用旧 tag。');
  process.exit(1);
}
if (!existing) {
  runOrExit('git', ['tag', '-a', tag, '-m', `release: ${tag}`]);
  console.log(`   已创建附注 tag ${tag}`);
} else {
  console.log(`   tag ${tag} 已指向 HEAD，复用`);
}

console.log('\n⑤ 单次原子推送 main 与 tag（含瞬态网络重试）');
const pushArgs = buildAtomicReleasePushArgs({ remote: 'origin', branch: 'main', tag });
runNetworkWithRetry(`原子推送 main 与 ${tag}`, 'git', pushArgs);
console.log(`   main 与 ${tag} 已原子推送完成`);

console.log('\n⑥ 推后远端闭环验真');
const remoteLs = runNetworkWithRetry('核对远端分支与标签 SHA', 'git', [
  'ls-remote',
  'origin',
  'refs/heads/main',
  `refs/tags/${tag}`,
  `refs/tags/${tag}^{}`,
]);
const aligned = verifyRemoteRefsAligned({ headSha: head, remoteLsOutput: remoteLs, branch: 'main', tag });
if (!aligned.ok) {
  console.error(`❌ 推后远端校验未通过：${aligned.reason}`);
  process.exit(1);
}
console.log(`   远端 main 与 ${tag} 均已对齐 HEAD ${head.slice(0, 8)}`);

const relListRaw = run(
  'gh',
  ['run', 'list', '--workflow', 'release.yml', '--limit', '5', '--json', 'databaseId,headBranch,status,url'],
  { allowFail: true }
);
if (relListRaw) {
  try {
    const match = JSON.parse(relListRaw).find((r) => r.headBranch === tag);
    if (match) {
      console.log(`   云端 Release workflow 已触发：#${match.databaseId}（${match.status}） ${match.url}`);
    } else {
      console.log(`   提示：GitHub 正在排队触发 ${tag} 的 Release workflow，稍后可用 gh run list --workflow release.yml 查看。`);
    }
  } catch {
    // 忽略解析异常，远端 refs 已验真
  }
}

console.log('\n后续只允许「盯 CI」，任何 gh release create/upload 都是错的。');
