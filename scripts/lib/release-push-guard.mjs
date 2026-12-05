#!/usr/bin/env node
/**
 * 发版推送防断流与防跳版核心门控库。
 *
 * 解决三类高频导致「GitHub 提交/发版老是半路失败或漏发」的真实根因：
 * 1. `git push` 分两次推送 main 与 tag 且零重试 → 代理/网络瞬时抖动（如 Fake-IP 198.18.* 超时）
 *    或第二遍 pre-push 偶发失败时造成「main 上去但 tag 没上去」的半拉子提交；
 * 2. `pre-push` 钩子不复用同 HEAD 已通过的 verify 凭证 → 每次推 main/tag 重复重跑 3 分钟全量单测；
 * 3. `bump-version.cjs` 跳过上一未发版版本号 → 连续多版只留本地 commit、GitHub Releases 停在旧版。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const NON_TRANSIENT_PATTERNS = [
  /non-fast-forward/i,
  /\[rejected\]/i,
  /\[remote rejected\]/i,
  /authentication failed/i,
  /permission denied/i,
  /invalid username or password/i,
  /could not read username/i,
  /repository not found/i,
  /requested url returned error:\s*(?:401|403|404|422)/i,
  /pre-push hook/i,
  /完整验证未通过/,
  /推送已阻止/,
];

const TRANSIENT_NETWORK_PATTERNS = [
  /connectex:/i,
  /timed?\s*out/i,
  /could not resolve host/i,
  /failed to connect/i,
  /connection (?:was )?reset/i,
  /connection refused/i,
  /connection aborted/i,
  /openssl ssl_connect/i,
  /ssl_read/i,
  /gnutls/i,
  /rpc failed/i,
  /early eof/i,
  /empty reply from server/i,
  /unexpected disconnect/i,
  /recv failure/i,
  /http\s*(?:502|503|504)/i,
  /returned error:\s*(?:502|503|504)/i,
  /dial tcp\s+198\.18\./i,
];

export function isTransientGitNetworkError(message) {
  const text = String(message || '');
  if (!text.trim()) return false;
  if (NON_TRANSIENT_PATTERNS.some((re) => re.test(text))) return false;
  return TRANSIENT_NETWORK_PATTERNS.some((re) => re.test(text));
}

function defaultSleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

export function runWithTransientRetry(
  fn,
  { maxAttempts = 3, delaysMs = [3000, 6000], sleepFn = defaultSleepSync, onRetry } = {}
) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn(attempt);
    } catch (error) {
      lastError = error;
      const detail = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n');
      if (attempt >= maxAttempts || !isTransientGitNetworkError(detail)) {
        throw error;
      }
      const waitMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 3000;
      if (typeof onRetry === 'function') {
        onRetry({ attempt, maxAttempts, waitMs, detail });
      }
      sleepFn(waitMs);
    }
  }
  throw lastError;
}

export function buildAtomicReleasePushArgs({ remote = 'origin', branch = 'main', tag }) {
  const cleanTag = String(tag || '').trim();
  if (!cleanTag) throw new Error('原子推送缺少 tag 参数');
  return ['push', '--atomic', remote, branch, cleanTag];
}

export function canReusePrePushVerifyReceipt({ root, headSha, statusPorcelain }) {
  const sha = String(headSha || '').trim();
  if (!sha) return false;
  if (String(statusPorcelain || '').trim() !== '') return false;
  const receiptPath = path.join(root, '.release-flow', `${sha}.json`);
  try {
    const flow = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    return flow?.sha === sha && Boolean(flow?.stages?.verify?.at);
  } catch {
    return false;
  }
}

export function parseRemoteLsRefs(remoteLsOutput) {
  const refs = new Map();
  for (const rawLine of String(remoteLsOutput || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    refs.set(parts[1], parts[0]);
  }
  return refs;
}

export function checkPreviousVersionReleased({
  currentVersion,
  localTags = [],
  remoteTagOutput = '',
  allowUnreleased = false,
}) {
  const ver = String(currentVersion || '').trim().replace(/^v/, '');
  if (!ver) return { ok: true };
  if (allowUnreleased) return { ok: true, bypassed: true };
  const tag = `v${ver}`;
  const hasLocal = Array.isArray(localTags) && localTags.includes(tag);
  const remoteRefs = parseRemoteLsRefs(remoteTagOutput);
  const hasRemote = remoteRefs.has(`refs/tags/${tag}`) || remoteRefs.has(`refs/tags/${tag}^{}`);
  if (hasLocal && hasRemote) {
    return { ok: true };
  }
  const missing = [];
  if (!hasLocal) missing.push(`本地未建 tag ${tag}`);
  if (!hasRemote) missing.push(`远端 origin 未发布 refs/tags/${tag}`);
  return {
    ok: false,
    reason:
      `当前版本 ${tag} 尚未完成远端发布（${missing.join('，')}）。` +
      `直接跳版本号会留下未发版的僵尸版本；请先运行 npm run release:push 发布 ${tag}，` +
      `或确认要作废旧版本号时追加 --allow-unreleased 参数。`,
  };
}

export function verifyRemoteRefsAligned({ headSha, remoteLsOutput, branch = 'main', tag }) {
  const expected = String(headSha || '').trim();
  const refs = parseRemoteLsRefs(remoteLsOutput);
  const remoteBranchSha = refs.get(`refs/heads/${branch}`) || '';
  // annotated tag 在 ls-remote 中同时返回 tag 对象与 ^{} 解引用 commit，优先比对 ^{}
  const remoteTagSha = refs.get(`refs/tags/${tag}^{}`) || refs.get(`refs/tags/${tag}`) || '';
  if (!remoteBranchSha) {
    return { ok: false, reason: `远端缺少 refs/heads/${branch}` };
  }
  if (remoteBranchSha !== expected) {
    return {
      ok: false,
      reason: `远端 refs/heads/${branch}=${remoteBranchSha.slice(0, 8)} 与本地 HEAD=${expected.slice(0, 8)} 不一致`,
    };
  }
  if (!remoteTagSha) {
    return { ok: false, reason: `远端缺少 refs/tags/${tag}` };
  }
  if (remoteTagSha !== expected) {
    return {
      ok: false,
      reason: `远端 refs/tags/${tag}=${remoteTagSha.slice(0, 8)} 与本地 HEAD=${expected.slice(0, 8)} 不一致`,
    };
  }
  return { ok: true, remoteBranchSha, remoteTagSha };
}

function runCli() {
  const args = process.argv.slice(2);
  if (args.includes('--check-pre-push-receipt')) {
    const root = process.cwd();
    try {
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      const statusPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
      if (canReusePrePushVerifyReceipt({ root, headSha, statusPorcelain })) {
        console.log(`✅ 复用 HEAD ${headSha.slice(0, 8)} 已通过的 verify 凭证（工作区干净），跳过重复全测`);
        process.exit(0);
      }
    } catch {
      // 无法读取时保守回退到执行完整 verify
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
