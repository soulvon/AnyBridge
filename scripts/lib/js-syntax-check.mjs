// scripts/lib/js-syntax-check.mjs
// 单进程高速 JS 语法校验（替代逐文件 spawnSync('node --check')，Windows 提速 100x+）
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let cachedAcorn = null;

export function loadAcorn(root = REPO_ROOT) {
  if (cachedAcorn) return cachedAcorn;
  const selfReq = createRequire(import.meta.url);
  try {
    cachedAcorn = selfReq('acorn');
    return cachedAcorn;
  } catch {}
  for (const base of [root, REPO_ROOT]) {
    const sidecarPkg = path.join(base, 'sidecar', 'package.json');
    if (fs.existsSync(sidecarPkg)) {
      try {
        cachedAcorn = createRequire(sidecarPkg)('acorn');
        return cachedAcorn;
      } catch {}
    }
    const direct = path.join(base, 'sidecar', 'node_modules', 'acorn', 'dist', 'acorn.js');
    if (fs.existsSync(direct)) {
      cachedAcorn = selfReq(direct);
      return cachedAcorn;
    }
  }
  throw new Error('缺少 acorn 解析器（请先执行 npm ci --prefix sidecar）');
}

export function checkJsSyntax(filePath, { sourceType = 'module', root = REPO_ROOT } = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  if (sourceType === 'script') {
    new vm.Script(code, { filename: filePath });
    return;
  }
  const acorn = loadAcorn(root);
  acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowHashBang: true,
  });
}
