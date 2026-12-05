// 版本号同步脚本（按 spec/32-打包指南 的文件清单）
// 用法: node scripts/bump-version.cjs 0.5.26 [--allow-unreleased]
// 仅做精确上下文替换，不重写文件结构；默认拦截上一版本尚未推远端 tag 发布的跳版行为。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const cliArgs = process.argv.slice(2);
const allowUnreleased = cliArgs.includes('--allow-unreleased');
const next = cliArgs.find((a) => !a.startsWith('--'));
if (!/^\d+\.\d+\.\d+$/.test(String(next || ''))) {
  console.error('用法: node scripts/bump-version.cjs <x.y.z> [--allow-unreleased]');
  process.exit(1);
}

const root = path.resolve(__dirname, '..');
const results = [];

function readRel(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf-8');
}

function writeRel(rel, text) {
  fs.writeFileSync(path.join(root, rel), text, 'utf-8');
}

// 精确替换：锚点 + from 版本；active 必须命中，否则报错
function replaceOnce(rel, from, to, anchor, expectCount = 1) {
  const content = readRel(rel);
  const re = new RegExp(anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + from, 'g');
  const hits = (content.match(re) || []).length;
  if (hits !== expectCount) {
    throw new Error(`${rel}: 期望 ${expectCount} 处 "${anchor}${from}"，实际 ${hits} 处`);
  }
  writeRel(rel, content.replace(re, anchor + to));
  results.push(`${rel} (${hits}处)`);
}

function detectVersion() {
  const pkg = JSON.parse(readRel('package.json'));
  return pkg.version;
}

function assertPreviousVersionReleased(from) {
  if (allowUnreleased) return;
  const tag = `v${from}`;
  let localTags = [];
  let remoteTagOutput = '';
  try {
    localTags = execFileSync('git', ['tag', '-l', tag], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    remoteTagOutput = execFileSync('git', ['ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  } catch (error) {
    console.error(`❌ 无法校验当前版本 ${tag} 是否已推到远端（${error.message}）。`);
    console.error('   若确需离线或作废旧版本号强行升级，请显式追加 --allow-unreleased。');
    process.exit(1);
  }
  const hasLocal = localTags.includes(tag);
  const hasRemote = remoteTagOutput.includes(`refs/tags/${tag}`);
  if (!hasLocal || !hasRemote) {
    const missing = [
      !hasLocal ? `本地未建 tag ${tag}` : '',
      !hasRemote ? `远端 origin 未发布 refs/tags/${tag}` : '',
    ].filter(Boolean);
    console.error(`❌ 禁止跳版升级：当前版本 ${tag} 尚未完成远端发布（${missing.join('，')}）。`);
    console.error(`   请先运行 npm run release:push 发布 ${tag}，或确认要合并作废旧版本号时追加 --allow-unreleased。`);
    process.exit(1);
  }
}

const from = detectVersion();
assertPreviousVersionReleased(from);
console.log(`版本升级: ${from} -> ${next}`);

replaceOnce('package.json', from, next, '"version": "');
replaceOnce('package-lock.json', from, next, '"name": "anybridge",\n  "version": "');
replaceOnce('package-lock.json', from, next, '"": {\n      "name": "anybridge",\n      "version": "');
replaceOnce('sidecar/package.json', from, next, '"version": "');
replaceOnce('sidecar/package-lock.json', from, next, '"name": "anybridge-sidecar",\n  "version": "');
replaceOnce('sidecar/package-lock.json', from, next, '"": {\n      "name": "anybridge-sidecar",\n      "version": "');
replaceOnce('src-tauri/Cargo.toml', from, next, '[package]\nname = "anybridge"\nversion = "');
replaceOnce('src-tauri/Cargo.lock', from, next, '[[package]]\nname = "anybridge"\nversion = "');
replaceOnce('src-tauri/tauri.conf.json', from, next, '"version": "');

console.log('已更新:');
for (const r of results) console.log('  -', r);
