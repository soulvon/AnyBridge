import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('release-publish.mjs 必须走单次 --atomic 推送、瞬态网络重试与远端闭环验真', () => {
  const src = fs.readFileSync(path.join(root, 'scripts/release-publish.mjs'), 'utf8');
  assert.ok(src.includes('buildAtomicReleasePushArgs'), '必须构造 --atomic 原子推送参数，防止 main 上去但 tag 没上去');
  assert.ok(src.includes('runWithTransientRetry'), '推送与远端探测必须具备瞬态网络重试');
  assert.ok(src.includes('verifyRemoteRefsAligned'), '推完必须回查远端 main 与 tag 指向同一 HEAD');
  assert.ok(src.includes('--skip-remote-ci'), '默认必须校验远端三平台 CI 已通过（仅允许显式 --skip-remote-ci 跳过）');
});

test('bump-version.cjs 必须拦截上一版本未推远端 tag 的跳版升级', () => {
  const src = fs.readFileSync(path.join(root, 'scripts/bump-version.cjs'), 'utf8');
  assert.ok(src.includes('--allow-unreleased'), 'bump-version 必须默认拦截未发布版本跳版，仅允许显式 --allow-unreleased');
  assert.ok(src.includes('refs/tags/'), 'bump-version 必须检查远端 tag 是否已发布');
});

test('scripts/hooks/pre-push 必须在同 HEAD 干净工作区复用 verify 凭证，避免推 tag 重复跑两遍全测', () => {
  const hook = fs.readFileSync(path.join(root, 'scripts/hooks/pre-push'), 'utf8');
  assert.ok(
    hook.includes('--check-pre-push-receipt'),
    'pre-push 钩子必须复用当前 HEAD 干净工作区的 verify 凭证，防止重复跑全测引发超时/瞬态锁失败'
  );
});

test('release-push-guard 核心纯函数覆盖瞬态错误分类、重试、防跳版、凭证复用与远端 SHA 对齐', async () => {
  const mod = await import('./lib/release-push-guard.mjs');

  // 1. 瞬态网络错误识别：超时/代理抖动应重试，业务拒绝/鉴权失败绝不瞎重试
  assert.equal(
    mod.isTransientGitNetworkError('dial tcp 198.18.0.128:443: connectex: A connection attempt failed'),
    true
  );
  assert.equal(
    mod.isTransientGitNetworkError('fatal: unable to access https://github.com/...: OpenSSL SSL_connect: Connection was reset'),
    true
  );
  assert.equal(
    mod.isTransientGitNetworkError('! [rejected] main -> main (non-fast-forward)'),
    false
  );
  assert.equal(
    mod.isTransientGitNetworkError('fatal: Authentication failed for https://github.com/'),
    false
  );
  assert.equal(
    mod.isTransientGitNetworkError('完整验证未通过，推送已阻止'),
    false
  );

  // 2. 重试器：瞬态错误重试后成功；非瞬态错误第 1 次即中止
  let calls = 0;
  const delays = [];
  const res = mod.runWithTransientRetry(
    () => {
      calls++;
      if (calls < 3) throw new Error('fatal: Failed to connect to github.com port 443: Timed out');
      return 'pushed-ok';
    },
    { maxAttempts: 3, delaysMs: [10, 20], sleepFn: (ms) => delays.push(ms) }
  );
  assert.equal(res, 'pushed-ok');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);

  let nonRetryCalls = 0;
  assert.throws(
    () =>
      mod.runWithTransientRetry(
        () => {
          nonRetryCalls++;
          throw new Error('! [rejected] main -> main (non-fast-forward)');
        },
        { maxAttempts: 3, delaysMs: [10, 20], sleepFn: () => {} }
      ),
    /non-fast-forward/
  );
  assert.equal(nonRetryCalls, 1);

  // 3. 原子推送参数
  assert.deepEqual(
    mod.buildAtomicReleasePushArgs({ remote: 'origin', branch: 'main', tag: 'v1.1.23' }),
    ['push', '--atomic', 'origin', 'main', 'v1.1.23']
  );

  // 4. 防跳版校验
  const blocked = mod.checkPreviousVersionReleased({
    currentVersion: '1.1.22',
    localTags: ['v1.1.20'],
    remoteTagOutput: '',
    allowUnreleased: false,
  });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reason.includes('v1.1.22'));

  const allowedExplicit = mod.checkPreviousVersionReleased({
    currentVersion: '1.1.22',
    localTags: ['v1.1.20'],
    remoteTagOutput: '',
    allowUnreleased: true,
  });
  assert.equal(allowedExplicit.ok, true);

  const released = mod.checkPreviousVersionReleased({
    currentVersion: '1.1.23',
    localTags: ['v1.1.20', 'v1.1.23'],
    remoteTagOutput: '4b8781851d5bb473499ecc9e6ff22a176df7a66e\trefs/tags/v1.1.23^{}',
    allowUnreleased: false,
  });
  assert.equal(released.ok, true);

  // 5. pre-push 凭证复用：同 HEAD + 干净工作区允许复用；脏工作区或新 HEAD 必须拒绝
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-prepush-guard-'));
  try {
    const sha = '4b8781851d5bb473499ecc9e6ff22a176df7a66e';
    const flowDir = path.join(tmpRoot, '.release-flow');
    fs.mkdirSync(flowDir, { recursive: true });
    fs.writeFileSync(
      path.join(flowDir, `${sha}.json`),
      JSON.stringify({ sha, version: '1.1.23', stages: { verify: { at: '2026-12-05T05:23:16.190Z' } } })
    );

    assert.equal(
      mod.canReusePrePushVerifyReceipt({ root: tmpRoot, headSha: sha, statusPorcelain: '' }),
      true
    );
    assert.equal(
      mod.canReusePrePushVerifyReceipt({ root: tmpRoot, headSha: sha, statusPorcelain: ' M package.json\n' }),
      false
    );
    assert.equal(
      mod.canReusePrePushVerifyReceipt({ root: tmpRoot, headSha: 'deadbeef', statusPorcelain: '' }),
      false
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 6. 远端 refs 对齐（正确处理 annotated tag 的 ^{} 解引用 commit SHA）
  const head = '4b8781851d5bb473499ecc9e6ff22a176df7a66e';
  const lsOut = [
    `${head}\trefs/heads/main`,
    `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.1.23`,
    `${head}\trefs/tags/v1.1.23^{}`,
  ].join('\n');
  assert.deepEqual(
    mod.verifyRemoteRefsAligned({ headSha: head, remoteLsOutput: lsOut, branch: 'main', tag: 'v1.1.23' }),
    { ok: true, remoteBranchSha: head, remoteTagSha: head }
  );

  const mismatch = mod.verifyRemoteRefsAligned({
    headSha: head,
    remoteLsOutput: `${head}\trefs/heads/main\n`,
    branch: 'main',
    tag: 'v1.1.23',
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.reason.includes('v1.1.23'));
});
