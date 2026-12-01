import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { auditUiModuleScopes, formatUiScopeAuditFailure } from './lib/ui-module-scope-guard.mjs';

const REPO_ROOT = process.cwd();

function writeFixtureTree(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makeTempFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-ui-scope-guard-'));
  writeFixtureTree(dir, files);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * 模拟真实浏览器 `<script type="module">` 的模块作用域隔离：
 * 每个文件跑在独立 strict IIFE 闭包中，仅显式挂载到 globalThis 的符号才跨模块可见。
 * （区别于传统 vm 裸执行把顶层 function 泄露到全局上下文的假绿盲区）
 */
function runIsolatedEsModule(context, relPath) {
  const raw = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
  const stripped = raw
    .replace(/^\s*import\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/\bexport\s+(async\s+function|function|const|let|class)\b/g, '$1');
  const wrapped = `(function __esm_scope__() {\n"use strict";\n${stripped}\n})();`;
  vm.runInContext(wrapped, context, { filename: relPath });
}

test('ui-module-scope-guard: 合成夹具精确拦截漏挂 globalThis、漏 import、孤儿模块与无效事件处理器', () => {
  const fx = makeTempFixture({
    'ui/assets/scripts/main.js': `
      import './a.js';
      import './b.js';
    `,
    'ui/assets/scripts/a.js': `
      function privateHelper() { return 1; }
      function guardedHelper() { return 2; }
      export function exportedFn() { return 3; }
      (function mirrorFns(g) {
        g.publicFn = exportedFn;
      })(globalThis);
    `,
    'ui/assets/scripts/b.js': `
      import { missingNamed } from './a.js';
      function run() {
        const local = 42;
        if (typeof guardedHelper === 'function') guardedHelper();
        return privateHelper() + publicFn() + unknownGhost() + local + missingNamed;
      }
      globalThis.runB = run;
    `,
    'ui/assets/scripts/orphan.js': `
      export const unused = 1;
    `,
    'ui-src/page.html': `
      <button data-action="runB">OK</button>
      <button data-action-call="ghostCall('x')">BadCall</button>
      <button onclick="ghostInline()">BadInline</button>
    `,
  });

  try {
    const report = auditUiModuleScopes(fx.dir);
    assert.equal(report.ok, false, '有缺陷的合成夹具必须阻断');

    const scopeNames = new Set(report.unresolvedFreeRefs.map((r) => `${r.kind}:${r.name}`));
    assert.ok(scopeNames.has('missing-export:privateHelper'), '应拦截跨模块调用未导出函数 privateHelper');
    assert.ok(scopeNames.has('missing-export:guardedHelper'), '应拦截 typeof 保护但未导出的跨模块函数 guardedHelper');
    assert.ok(scopeNames.has('unknown-global:unknownGhost'), '应拦截全库不存在的全局符号 unknownGhost');
    assert.ok(!scopeNames.has('unknown-global:local'), '不应误报局部变量');
    assert.ok(!scopeNames.has('missing-export:publicFn'), '不应误报已 mirror 到 globalThis 的函数');

    assert.ok(report.esmImportIssues.some((e) => e.detail.includes('missingNamed')), '应拦截缺失的 ESM named import');
    assert.deepEqual(report.orphanModules, ['ui/assets/scripts/orphan.js'], '应拦截未被 main.js 导入的孤儿模块');

    const missingHandlers = new Set(report.missingEventHandlers.map((h) => h.name));
    assert.ok(missingHandlers.has('ghostCall'), '应拦截缺失的 data-action-call 处理器');
    assert.ok(missingHandlers.has('ghostInline'), '应拦截缺失的内联 onclick 处理器');
    assert.ok(!missingHandlers.has('runB'), '不应误报已注册的 data-action 处理器');
  } finally {
    fx.cleanup();
  }
});

test('ui-module-scope-guard: 合法的 ES 模块导出、mirrorFns、const g = globalThis 与局部作用域零误报', () => {
  const fx = makeTempFixture({
    'ui/assets/scripts/main.js': `
      import './lib.js';
      import './app.js';
    `,
    'ui/assets/scripts/lib.js': `
      export const OPTION_LIST = ['a', 'b'];
      function sharedFn(x) { return x; }
      const g = globalThis;
      g.sharedFn = sharedFn;
    `,
    'ui/assets/scripts/app.js': `
      import { OPTION_LIST } from './lib.js';
      async function onClickBtn({ label = 'ok', ...rest }) {
        const items = OPTION_LIST.map((v, idx) => ({ key: v, idx, label, ...rest }));
        if (typeof __OPTIONAL_HOST_FLAG__ !== 'undefined') return items;
        try {
          return sharedFn(items.length);
        } catch (err) {
          console.error(err);
          return 0;
        }
      }
      globalThis.onClickBtn = onClickBtn;
    `,
    'ui-src/page.html': `
      <button data-action="onClickBtn">Go</button>
    `,
  });

  try {
    const report = auditUiModuleScopes(fx.dir);
    assert.equal(report.ok, true, `合法夹具应零误报:\n${formatUiScopeAuditFailure(report)}`);
  } finally {
    fx.cleanup();
  }
});

test('ui-module-scope-guard: 全仓库 UI ES 模块跨模块引用与事件处理器零断裂', () => {
  const report = auditUiModuleScopes(REPO_ROOT);
  assert.equal(
    report.ok,
    true,
    `UI ES 模块存在跨模块引用或事件处理器断裂 (${report.stats.totalIssues} 处):\n${formatUiScopeAuditFailure(report)}`,
  );
});

test('proxy-routes 添加模型按钮点击链路：独立模块作用域下点击「+ 添加模型」正常打开编辑器并渲染供应商模型', async () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui/index.html'), 'utf8');
  const dom = new JSDOM(indexHtml, { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
  const win = dom.window;

  const consoleErrors = [];
  const alerts = [];
  const toasts = [];

  win.console = {
    ...console,
    error: (...args) => consoleErrors.push(args.map(String).join(' ')),
    warn: () => {},
    log: () => {},
  };
  win.addLog = () => {};
  win.showCustomAlert = (msg, title, kind) => alerts.push({ msg, title, kind });
  win.showBottomToast = (msg, kind) => toasts.push({ msg, kind });
  win.setText = (id, text) => {
    const el = win.document.getElementById(id);
    if (el) el.textContent = text;
  };
  win.providerStore = {
    providers: [
      { id: 'prov-demo', name: 'DemoProvider', enabled: true, models: ['gpt-4.1', 'claude-4'], capabilities: { tools: true, vision: true } },
    ],
  };
  win.modelMapStore = { proxyRouteRenameRule: { enabled: false, mode: 'simple', prefix: '', suffix: '', template: '' } };
  win.isLocalProxyProvider = (p) => p?.id === 'local-proxy';
  win.isLocalProxyProviderEntry = (p) => p?.providerId === 'local-proxy';
  win.invoke = async (cmd) => {
    if (cmd === 'load_proxy_routes') {
      return { version: 1, defaultModelId: '', routes: [] };
    }
    if (cmd === 'list_provider_models') {
      return [{
        providerId: 'prov-demo',
        providerName: 'DemoProvider',
        models: [
          { id: 'gpt-4.1', name: 'gpt-4.1', supportsToolCall: true, supportsImages: true, supportsReasoning: false },
          { id: 'claude-4', name: 'claude-4', supportsToolCall: true, supportsImages: true, supportsReasoning: true },
        ],
      }];
    }
    return null;
  };

  const context = dom.getInternalVMContext();
  // 按 main.js 顺序在独立严格模块作用域中加载事件总线与 proxy-routes 全部子模块
  runIsolatedEsModule(context, 'ui/assets/scripts/05-actions.js');
  runIsolatedEsModule(context, 'ui/assets/scripts/proxy-routes/store-and-lookup.js');
  runIsolatedEsModule(context, 'ui/assets/scripts/proxy-routes/list-and-bulk.js');
  runIsolatedEsModule(context, 'ui/assets/scripts/proxy-routes/editor.js');
  runIsolatedEsModule(context, 'ui/assets/scripts/proxy-routes/targets-and-save.js');
  runIsolatedEsModule(context, 'ui/assets/scripts/proxy-routes/rename-modal.js');

  const addBtn = win.document.querySelector('#page-proxy .proxy-route-add-btn');
  assert.ok(addBtn, '应存在网关路由页的「+ 添加模型」按钮');
  assert.equal(addBtn.getAttribute('data-action'), 'openProxyRouteEditor');

  // 真实触发按钮点击（经由 05-actions.js 事件委托）
  addBtn.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(consoleErrors, [], `点击「+ 添加模型」不应抛错: ${consoleErrors.join(' | ')}`);
  assert.deepEqual(alerts, [], `不应弹出错误告警: ${JSON.stringify(alerts)}`);

  const modal = win.document.getElementById('proxy-route-editor-modal');
  assert.ok(modal.classList.contains('active'), '点击「+ 添加模型」后 #proxy-route-editor-modal 必须激活');
  assert.ok(modal.classList.contains('is-adding'), '新建态应挂载 .is-adding');
  assert.ok(
    win.document.getElementById('proxyRouteProviderList').textContent.includes('DemoProvider'),
    '弹窗内应渲染供应商列表',
  );
  assert.ok(
    win.document.getElementById('proxyRouteModelList').textContent.includes('gpt-4.1'),
    '弹窗内应渲染该供应商模型列表',
  );
});

test('05-actions.js: async 处理器抛出未捕获异常时不得静默吞错，必须记 console.error 并给用户可见错误提示', async () => {
  const dom = new JSDOM('<!doctype html><body><button id="boomBtn" data-action="brokenAsyncAction">点我</button></body>', {
    url: 'http://127.0.0.1/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  const consoleErrors = [];
  const toasts = [];
  const logs = [];

  win.console = { ...console, error: (...args) => consoleErrors.push(args.map(String).join(' ')) };
  win.showBottomToast = (msg, kind) => toasts.push({ msg, kind });
  win.addLog = (level, msg) => logs.push({ level, msg });
  win.brokenAsyncAction = async function brokenAsyncAction() {
    throw new ReferenceError('simulatedMissingFn is not defined');
  };

  const context = dom.getInternalVMContext();
  runIsolatedEsModule(context, 'ui/assets/scripts/05-actions.js');

  win.document.getElementById('boomBtn').click();
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    consoleErrors.some((line) => line.includes('brokenAsyncAction') && line.includes('simulatedMissingFn')),
    `async 异常应打印 console.error，实际: ${JSON.stringify(consoleErrors)}`,
  );
  assert.ok(
    toasts.some((t) => t.kind === 'error' && t.msg.includes('simulatedMissingFn')),
    `async 异常必须触发可见错误 toast 反馈，实际: ${JSON.stringify(toasts)}`,
  );
  assert.ok(
    logs.some((l) => l.level === 'err' && l.msg.includes('brokenAsyncAction')),
    `async 异常应写入运行日志，实际: ${JSON.stringify(logs)}`,
  );
});
