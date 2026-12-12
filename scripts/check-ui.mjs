import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { checkUiBuildUpToDate } from './build-ui.mjs';
import { checkJsSyntax } from './lib/js-syntax-check.mjs';
import { auditUiModuleScopes, formatUiScopeAuditFailure } from './lib/ui-module-scope-guard.mjs';

const i18nFiles = [
  'ui/assets/i18n/zh-CN.js',
  'ui/assets/i18n/en-US.js',
  'ui/assets/i18n/i18n.js',
];

// P4 shared layers + feature modules (main.js import order)
const moduleImportOrder = [
  'api/bridge.js',
  'ui/dom.js',
  'ui/feedback.js',
  'state/logs.js',
  'state/provider-store.js',
  '05-actions.js',
  '10-shell.js',
  '20-runtime.js',
  '30-providers-eval.js',
  '33-provider-icons.js',
  '35-provider-presets.js',
  '36-provider-keys.js',
  '37-provider-balance.js',
  '40-model-picker.js',
  '50-model-map.js',
  '52-proxy-routes.js',
  'model-context-presets.js',
  '55-platforms.js',
  '56-claude-desktop.js',
  '65-extensions.js',
  '66-plugins.js',
  '67-stats.js',
  '60-updater.js',
  '70-healthcheck.js',
  '90-init.js',
];

const platformModuleImportOrder = [
  'platforms/core_helpers.js',
  'platforms/core.js',
  'platforms/shared_config_editor.js',
  'platforms/real_config.js',
  'platforms/codex_helpers.js',
  'platforms/local_proxy_cards.js',
  'platforms/codex_models.js',
  'platforms/codex_editor.js',
  'platforms/antigravity_console.js',
  'platforms/antigravity_localization.js',
  'platforms/antigravity_enhance_catalog.js',
  'platforms/antigravity_enhance_render.js',
  'platforms/antigravity_enhance_detail.js',
  'platforms/antigravity_enhance.js',
  'platforms/antigravity_enhance_ops.js',
  'platforms/antigravity_models.js',
  'platforms/antigravity_modals.js',
  'platforms/antigravity_add.js',
  'platforms/claude_code_settings.js',
  'platforms/claude_code_roles.js',
  'platforms/claude_code_editor.js',
  'platforms/opencode_config.js',
  'platforms/opencode_editor.js',
  'platforms/grok_helpers.js',
  'platforms/grok_models.js',
  'platforms/grok_editor.js',
  'platforms/cursor_console.js',
  'platforms/cursor_modals.js',
  'platforms/cursor_actions.js',
  'platforms/cursor_add.js',
  'platforms/switch_flow.js',
  'platforms/models_table_factory.js',
  'platforms/model_edit_modal.js',
  'platforms/model_list_rows.js',
  'platforms/platform_add_sort.js',
  'platforms/buddy_model_helpers.js',
  'platforms/shared_buddy_add.js',
  'platforms/codebuddy.js',
  'platforms/workbuddy.js',
  'platforms/zcode.js',
  'platforms/managed_models.js',
  'platforms/hero_and_agents.js',
];

const moduleFiles = [
  'ui/assets/scripts/main.js',
  ...moduleImportOrder.map((f) => `ui/assets/scripts/${f}`),
  ...platformModuleImportOrder.map((f) => `ui/assets/scripts/${f}`),
];

const styleFiles = [
  'ui/assets/styles/00-foundation.css',
  'ui/assets/styles/10-shell.css',
  'ui/assets/styles/20-providers-models.css',
  'ui/assets/styles/30-pages.css',
  'ui/assets/styles/40-modals.css',
  'ui/assets/styles/50-platforms.css',
  'ui/assets/styles/60-plugins.css',
];

const requiredStyleSubmodules = [
  'ui/assets/styles/foundation/tokens.css',
  'ui/assets/styles/foundation/skeleton.css',
];

const requiredHtmlComponents = [
  'partials/components/cursor-tag-style-modal.html',
  'partials/components/cursor-edit-model-modal.html',
  'partials/components/cursor-settings-modal.html',
  'partials/components/cursor-lang-modal.html',
  'partials/components/model-slots-failover-modal.html',
  'partials/components/model-slots-label-settings-modal.html',
  'partials/components/model-slots-route-rename-modal.html',
  'partials/components/model-slots-enhancement-modal.html',
];

const requiredPageIds = [
  'page-platform-proxy',
  'page-providers',
  'page-provider-editor',
  'page-slot-editor',
  'page-model-slots',
  'page-models',
  'page-eval',
  'page-eval-history',
  'page-extensions',
  'page-proxy',
  'page-more-platforms',
  'page-platform-cursor',
  'page-platform-cursor-add',
  'page-platform-claude-code',
  'page-platform-claude-add',
  'page-platform-claude-desktop',
  'page-platform-claude-desktop-add',
  'page-platform-codex',
  'page-platform-codex-add',
  'page-platform-antigravity',
  'page-platform-antigravity-add',
  'page-platform-codebuddy',
  'page-platform-codebuddy-add',
  'page-platform-opencode',
  'page-platform-opencode-add',
  'page-platform-zcode',
  'page-platform-zcode-add',
  'page-platform-workbuddy',
  'page-platform-workbuddy-add',
  'page-platform-grok',
  'page-platform-grok-add',
  'page-platform-pi',
  'page-platform-pi-add',
  'page-platform-hermes',
  'page-platform-hermes-add',
  'page-platform-deepseek-harness',
  'page-platform-deepseek-harness-add',
  'page-settings',
];

function fail(message) {
  console.error(`UI check failed: ${message}`);
  process.exit(1);
}

function assertContainsInOrder(source, needles, label) {
  let cursor = -1;
  for (const needle of needles) {
    const next = source.indexOf(needle, cursor + 1);
    if (next < 0) fail(`${label} is missing ${needle}`);
    if (next < cursor) fail(`${label} has ${needle} out of order`);
    cursor = next;
  }
}

if (!existsSync('ui-src/index.html')) {
  fail('ui-src/index.html missing — HTML source of truth is ui-src/');
}

const buildCheck = checkUiBuildUpToDate();
if (!buildCheck.ok) {
  fail(buildCheck.message || 'ui build is stale (run npm run build:ui)');
}

const indexHtml = readFileSync('ui/index.html', 'utf8');

const i18nTags = i18nFiles.map((file) => `<script src="./${file.replace('ui/', '')}"></script>`);
assertContainsInOrder(indexHtml, i18nTags, 'index.html i18n script list');

if (!indexHtml.includes('<script type="module" src="./assets/scripts/main.js"></script>')) {
  fail('index.html missing ES module entry <script type="module" src="./assets/scripts/main.js">');
}
if (indexHtml.includes('<script src="./assets/scripts/00-bridge.js"></script>')) {
  fail('index.html still loads classic 00-bridge.js; use main.js module entry only');
}
if (existsSync('ui/assets/scripts/00-bridge.js')) {
  fail('00-bridge.js must remain removed; use api/bridge.js only');
}

const mainJs = readFileSync('ui/assets/scripts/main.js', 'utf8');
if (mainJs.includes('00-bridge')) {
  fail('main.js must not reference removed 00-bridge.js');
}
if (existsSync('ui/assets/scripts/57-pb-models.js') || mainJs.includes('57-pb-models')) {
  fail('57-pb-models.js must remain removed and never imported in main.js');
}
assertContainsInOrder(
  mainJs,
  moduleImportOrder.map((f) => `import './${f}';`),
  'main.js import order',
);

const platformsJs = readFileSync('ui/assets/scripts/55-platforms.js', 'utf8');
assertContainsInOrder(
  platformsJs,
  platformModuleImportOrder.map((f) => `import './${f}';`),
  '55-platforms.js import order',
);

for (const id of requiredPageIds) {
  if (!indexHtml.includes(`id="${id}"`)) fail(`index.html missing #${id}`);
}

const appCss = readFileSync('ui/assets/app.css', 'utf8');
const cssImports = styleFiles.map((file) => `@import url('./styles/${file.split('/').pop()}');`);
assertContainsInOrder(appCss, cssImports, 'app.css import list');
for (const file of requiredStyleSubmodules) {
  if (!existsSync(file)) fail(`missing style submodule ${file}`);
}
const foundationCss = readFileSync('ui/assets/styles/00-foundation.css', 'utf8');
if (!foundationCss.includes("./foundation/tokens.css")) {
  fail('00-foundation.css missing @import ./foundation/tokens.css');
}
if (!foundationCss.includes("./foundation/skeleton.css")) {
  fail('00-foundation.css missing @import ./foundation/skeleton.css');
}

const allScriptFiles = new Set(moduleFiles);
function walkScripts(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name).replace(/\\/g, '/');
    if (ent.isDirectory()) walkScripts(p);
    else if (ent.name.endsWith('.js')) allScriptFiles.add(p);
  }
}
walkScripts('ui/assets/scripts');

const i18nSet = new Set(i18nFiles);
for (const file of [...i18nFiles, ...allScriptFiles]) {
  if (!existsSync(file)) fail(`missing script file ${file}`);
  try {
    checkJsSyntax(file, { sourceType: i18nSet.has(file) ? 'script' : 'module' });
  } catch (err) {
    fail(`syntax error in ${file}: ${err.message || err}`);
  }
}

// 静态检查各模块 mirrorFns 镜像挂载的函数或变量是否在当前模块中真实声明，杜绝 ReferenceError 导致整个应用运行时崩溃
for (const file of allScriptFiles) {
  const content = readFileSync(file, 'utf8');
  const mirrorBlock = content.match(/function mirrorFns\(g\) \{([\s\S]*?)\}\)\(globalThis\);/);
  if (!mirrorBlock) continue;
  const lines = mirrorBlock[1].split('\n');
  const assignments = [];
  for (const line of lines) {
    const m = line.match(/^\s*g\.(\w+)\s*=\s*(\w+);/);
    if (m) assignments.push({ prop: m[1], val: m[2] });
  }
  const declared = new Set();
  for (const m of content.matchAll(/(?:async\s+)?function\s+(\w+)/g)) declared.add(m[1]);
  for (const m of content.matchAll(/(?:const|let|var)\s+(\w+)/g)) declared.add(m[1]);
  for (const m of content.matchAll(/globalThis\.(\w+)/g)) declared.add(m[1]);

  for (const { prop, val } of assignments) {
    if (!declared.has(val) && !(val in globalThis)) {
      fail(`${file} mirrorFns references undeclared symbol '${val}' (g.${prop})`);
    }
  }
}

function walkHtmlFiles(dir, acc = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkHtmlFiles(p, acc);
    else if (ent.name.endsWith('.html')) acc.push(p);
  }
  return acc;
}

const includeRe = /<!--\s*@include\s+([^\s>]+)(?:\s+[^>]*)?\s*-->/g;
const includedTargets = new Set();
for (const htmlFile of walkHtmlFiles('ui-src')) {
  const content = readFileSync(htmlFile, 'utf8');
  includeRe.lastIndex = 0;
  let m;
  while ((m = includeRe.exec(content)) !== null) {
    const rel = m[1].replace(/\\/g, '/');
    const full = path.join('ui-src', rel);
    if (!existsSync(full)) fail(`@include missing file: ${full} (from ${htmlFile})`);
    includedTargets.add(rel);
  }
}
for (const comp of requiredHtmlComponents) {
  const full = path.join('ui-src', comp);
  if (!existsSync(full)) fail(`missing HTML component: ${full}`);
  if (!includedTargets.has(comp)) fail(`orphan HTML component not @included anywhere: ${full}`);
}

// AST 级跨模块作用域、ESM 导入导出、孤儿模块与全量事件处理器完整性硬门控
const scopeAudit = auditUiModuleScopes(process.cwd());
if (!scopeAudit.ok) {
  fail(
    `UI ES module scope/handler audit failed (${scopeAudit.stats.totalIssues} issues):\n` +
      formatUiScopeAuditFailure(scopeAudit),
  );
}

console.log(
  `UI check passed (${allScriptFiles.size} scripts + ${i18nFiles.length} i18n, ${styleFiles.length} styles, ${requiredPageIds.length} pages, ${scopeAudit.stats.exportedGlobalCount} globals verified).`,
);
