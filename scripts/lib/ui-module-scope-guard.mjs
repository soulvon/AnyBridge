// scripts/lib/ui-module-scope-guard.mjs
// AST 级前端 ES 模块作用域与事件处理器完整性门控：
// 1. 跨模块自由标识符校验（拦截拆文件后漏挂 globalThis 或漏 import/export 的 ReferenceError）
// 2. UI ESM import/export 符号完整性校验
// 3. main.js 静态依赖图无孤儿模块校验
// 4. 全量 data-action / data-action-call / data-action-chain / data-actions / 内联事件处理器可达性校验
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const GUARD_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const BROWSER_AND_JS_GLOBALS = new Set([
  'globalThis', 'window', 'self', 'document', 'navigator', 'location', 'history', 'screen',
  'console', 'alert', 'confirm', 'prompt', 'performance', 'crypto', 'localStorage', 'sessionStorage',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'queueMicrotask', 'structuredClone', 'atob', 'btoa', 'fetch', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData',
  'TextEncoder', 'TextDecoder', 'ReadableStream', 'WritableStream', 'TransformStream', 'BroadcastChannel',
  'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'InputEvent', 'FocusEvent', 'PointerEvent', 'MessageEvent',
  'HTMLElement', 'SVGElement', 'Element', 'Node', 'NodeFilter', 'DocumentFragment', 'ShadowRoot',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'PerformanceObserver',
  'DOMParser', 'XMLSerializer', 'CSS', 'getComputedStyle', 'matchMedia', 'ClipboardItem', 'Image', 'Audio',
  'Object', 'Function', 'Boolean', 'Symbol', 'Error', 'EvalError', 'RangeError', 'ReferenceError',
  'SyntaxError', 'TypeError', 'URIError', 'AggregateError', 'DOMException',
  'Number', 'BigInt', 'Math', 'Date', 'String', 'RegExp', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'JSON', 'Promise', 'Proxy', 'Reflect', 'Intl', 'WebAssembly',
  'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
  'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent', 'escape', 'unescape', 'eval',
]);

const SKIP_INLINE_CALLS = new Set([
  'event', 'this', 'document', 'window', 'globalThis', 'console',
  'alert', 'confirm', 'prompt', 'Boolean', 'String', 'Number', 'if', 'return',
]);

function loadAcorn(root) {
  const selfReq = createRequire(import.meta.url);
  try {
    return selfReq('acorn');
  } catch {}
  for (const base of [root, GUARD_REPO_ROOT]) {
    const sidecarPkg = path.join(base, 'sidecar', 'package.json');
    if (fs.existsSync(sidecarPkg)) {
      try {
        return createRequire(sidecarPkg)('acorn');
      } catch {}
    }
    const direct = path.join(base, 'sidecar', 'node_modules', 'acorn', 'dist', 'acorn.js');
    if (fs.existsSync(direct)) {
      return selfReq(direct);
    }
  }
  throw new Error('ui-module-scope-guard 缺少 acorn 解析器（请先执行 npm ci --prefix sidecar）');
}

function walkFiles(dir, exts, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'target', '.git', 'tmp'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, exts, acc);
    else if (exts.some((ext) => e.name.endsWith(ext))) acc.push(p);
  }
  return acc;
}

function addMapSet(map, key, val) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(val);
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.add(pattern.name);
      break;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements) collectPatternNames(el, out);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      break;
  }
}

export function collectDynamicFactoryGlobals(combinedSrc) {
  const out = new Set();
  const cbPrefixes = [...combinedSrc.matchAll(/\bcreateCbIoHandlers\(\s*['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);
  const cbStart = combinedSrc.indexOf('function createCbIoHandlers(');
  if (cbStart >= 0 && cbPrefixes.length) {
    const cbEnd = combinedSrc.indexOf('\nfunction ', cbStart + 1);
    const body = combinedSrc.slice(cbStart, cbEnd > 0 ? cbEnd : combinedSrc.length);
    const re = /(?:bindGlobal|window\[|globalThis\[|g\[)\s*\(?\s*['"]([A-Za-z0-9_]+)['"]\s*\+\s*prefix\s*\+\s*['"]([A-Za-z0-9_]+)['"]/g;
    for (const m of body.matchAll(re)) {
      for (const p of cbPrefixes) out.add(`${m[1]}${p}${m[2]}`);
    }
  }

  const managedPairs = [];
  for (const m of combinedSrc.matchAll(/\bcreateManagedModelsPlatform\(\s*\{([^}]+)\}\s*\)/g)) {
    const p = /\bprefix:\s*['"]([A-Za-z0-9_]+)['"]/.exec(m[1]);
    const dp = /\bdomPrefix:\s*['"]([A-Za-z0-9_]+)['"]/.exec(m[1]);
    if (p) managedPairs.push({ prefix: p[1], domPrefix: dp ? dp[1] : p[1].toLowerCase() });
  }
  const mStart = combinedSrc.indexOf('function createManagedModelsPlatform(');
  if (mStart >= 0 && managedPairs.length) {
    const mEnd = combinedSrc.indexOf('\n// ═══════', mStart + 1);
    const body = combinedSrc.slice(mStart, mEnd > 0 ? mEnd : combinedSrc.length);
    for (const m of body.matchAll(/\bdefine\(\s*`([^`]+)`/g)) {
      if (!m[1].includes('${')) continue;
      for (const pair of managedPairs) {
        const name = m[1].replace(/\$\{prefix\}/g, pair.prefix).replace(/\$\{domPrefix\}/g, pair.domPrefix);
        if (/^[A-Za-z0-9_]+$/.test(name)) out.add(name);
      }
    }
    if (/createCbIoHandlers\(\s*prefix\b/.test(body)) {
      for (const pair of managedPairs) {
        for (const tmpl of ['export{p}Models', 'import{p}Models', 'toggle{p}JsonEditor', 'format{p}Json', 'apply{p}Json']) {
          out.add(tmpl.replace('{p}', pair.prefix));
        }
      }
    }
  }
  return out;
}

function analyzeModuleAst(ast) {
  const topDecls = new Set();
  const esmExports = new Set();
  const esmReexportAll = [];
  const esmImports = [];
  const globalWrites = new Set();
  const freeRefs = [];

  for (const stmt of ast.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) topDecls.add(stmt.id.name);
    else if (stmt.type === 'ClassDeclaration' && stmt.id) topDecls.add(stmt.id.name);
    else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) collectPatternNames(d.id, topDecls);
    } else if (stmt.type === 'ImportDeclaration') {
      for (const s of stmt.specifiers) topDecls.add(s.local.name);
      esmImports.push({
        source: stmt.source.value,
        line: stmt.loc.start.line,
        specifiers: stmt.specifiers.map((sp) => ({
          type: sp.type,
          imported: sp.type === 'ImportSpecifier' ? sp.imported.name : sp.type === 'ImportDefaultSpecifier' ? 'default' : '*',
        })),
      });
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        const d = stmt.declaration;
        if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
          topDecls.add(d.id.name);
          esmExports.add(d.id.name);
        } else if (d.type === 'VariableDeclaration') {
          const names = new Set();
          for (const decl of d.declarations) collectPatternNames(decl.id, names);
          for (const n of names) { topDecls.add(n); esmExports.add(n); }
        }
      }
      for (const sp of stmt.specifiers || []) esmExports.add(sp.exported.name);
      if (stmt.source) {
        esmImports.push({
          source: stmt.source.value,
          line: stmt.loc.start.line,
          specifiers: (stmt.specifiers || []).map((sp) => ({ type: 'ImportSpecifier', imported: sp.local.name })),
        });
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      esmExports.add('default');
      if (stmt.declaration?.id) topDecls.add(stmt.declaration.id.name);
    } else if (stmt.type === 'ExportAllDeclaration') {
      esmReexportAll.push(stmt.source.value);
      esmImports.push({ source: stmt.source.value, line: stmt.loc.start.line, specifiers: [] });
    }
  }

  function visitGlobals(node, aliases = new Set(['globalThis', 'window', 'self'])) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) visitGlobals(n, aliases);
      return;
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'Identifier' &&
      node.init?.type === 'Identifier' &&
      aliases.has(node.init.name)
    ) {
      aliases.add(node.id.name);
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if ((callee.type === 'FunctionExpression' || callee.type === 'ArrowFunctionExpression') && node.arguments.length >= 1) {
        const nextAliases = new Set(aliases);
        node.arguments.forEach((arg, idx) => {
          const param = callee.params[idx];
          if (arg.type === 'Identifier' && aliases.has(arg.name) && param?.type === 'Identifier') {
            nextAliases.add(param.name);
          }
        });
        visitGlobals(callee.body, nextAliases);
        for (const a of node.arguments) visitGlobals(a, aliases);
        return;
      }
      if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' && callee.object.name === 'Object' &&
        callee.property.type === 'Identifier' &&
        node.arguments.length >= 2 &&
        node.arguments[0].type === 'Identifier' && aliases.has(node.arguments[0].name)
      ) {
        if (callee.property.name === 'assign') {
          for (let i = 1; i < node.arguments.length; i++) {
            const arg = node.arguments[i];
            if (arg.type === 'ObjectExpression') {
              for (const prop of arg.properties) {
                if (prop.type === 'Property' && !prop.computed) {
                  if (prop.key.type === 'Identifier') globalWrites.add(prop.key.name);
                  else if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') globalWrites.add(prop.key.value);
                }
              }
            }
          }
        } else if (callee.property.name === 'defineProperty' && node.arguments[1].type === 'Literal' && typeof node.arguments[1].value === 'string') {
          globalWrites.add(node.arguments[1].value);
        }
      }
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
      const left = node.left;
      if (left.object.type === 'Identifier' && aliases.has(left.object.name)) {
        if (!left.computed && left.property.type === 'Identifier') globalWrites.add(left.property.name);
        else if (left.computed && left.property.type === 'Literal' && typeof left.property.value === 'string') globalWrites.add(left.property.value);
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      visitGlobals(node[k], aliases);
    }
  }
  visitGlobals(ast);

  function collectVarHoisted(node, targetSet) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) collectVarHoisted(n, targetSet); return; }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      if (node.type === 'FunctionDeclaration' && node.id) targetSet.add(node.id.name);
      return;
    }
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const d of node.declarations) collectPatternNames(d.id, targetSet);
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      collectVarHoisted(node[k], targetSet);
    }
  }

  function collectBlockLexical(stmts, targetSet) {
    if (!Array.isArray(stmts)) return;
    for (const s of stmts) {
      if (!s) continue;
      if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id) targetSet.add(s.id.name);
      else if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations) collectPatternNames(d.id, targetSet);
      } else if (s.type === 'ImportDeclaration') {
        for (const sp of s.specifiers) targetSet.add(sp.local.name);
      } else if (s.type === 'ExportNamedDeclaration' && s.declaration) {
        const d = s.declaration;
        if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) targetSet.add(d.id.name);
        else if (d.type === 'VariableDeclaration') {
          for (const decl of d.declarations) collectPatternNames(decl.id, targetSet);
        }
      }
    }
  }

  const isBound = (name, scopes) => {
    for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(name)) return true;
    return false;
  };

  function walkPatternDefaults(pat, scopes) {
    if (!pat) return;
    if (pat.type === 'AssignmentPattern') { walkPatternDefaults(pat.left, scopes); walkNode(pat.right, scopes); }
    else if (pat.type === 'RestElement') walkPatternDefaults(pat.argument, scopes);
    else if (pat.type === 'ArrayPattern') { for (const el of pat.elements) walkPatternDefaults(el, scopes); }
    else if (pat.type === 'ObjectPattern') {
      for (const prop of pat.properties) {
        if (prop.type === 'RestElement') walkPatternDefaults(prop.argument, scopes);
        else { if (prop.computed) walkNode(prop.key, scopes); walkPatternDefaults(prop.value, scopes); }
      }
    }
  }

  function walkAssignTarget(pat, scopes) {
    if (!pat) return;
    if (pat.type === 'Identifier') {
      if (!isBound(pat.name, scopes)) freeRefs.push({ name: pat.name, line: pat.loc.start.line, isTypeof: false });
    } else if (pat.type === 'MemberExpression') walkNode(pat, scopes);
    else if (pat.type === 'AssignmentPattern') { walkAssignTarget(pat.left, scopes); walkNode(pat.right, scopes); }
    else if (pat.type === 'RestElement') walkAssignTarget(pat.argument, scopes);
    else if (pat.type === 'ArrayPattern') { for (const el of pat.elements) walkAssignTarget(el, scopes); }
    else if (pat.type === 'ObjectPattern') {
      for (const prop of pat.properties) {
        if (prop.type === 'RestElement') walkAssignTarget(prop.argument, scopes);
        else { if (prop.computed) walkNode(prop.key, scopes); walkAssignTarget(prop.value, scopes); }
      }
    }
  }

  function walkNode(node, scopes) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const n of node) walkNode(n, scopes); return; }
    switch (node.type) {
      case 'Program': {
        const s = new Set();
        collectBlockLexical(node.body, s);
        collectVarHoisted(node.body, s);
        scopes.push(s);
        for (const stmt of node.body) walkNode(stmt, scopes);
        scopes.pop();
        return;
      }
      case 'BlockStatement': {
        const s = new Set();
        collectBlockLexical(node.body, s);
        scopes.push(s);
        for (const stmt of node.body) walkNode(stmt, scopes);
        scopes.pop();
        return;
      }
      case 'SwitchStatement': {
        walkNode(node.discriminant, scopes);
        const s = new Set();
        for (const c of node.cases) collectBlockLexical(c.consequent, s);
        scopes.push(s);
        for (const c of node.cases) {
          walkNode(c.test, scopes);
          for (const st of c.consequent) walkNode(st, scopes);
        }
        scopes.pop();
        return;
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const s = new Set();
        const init = node.init || node.left;
        if (init?.type === 'VariableDeclaration') {
          for (const d of init.declarations) collectPatternNames(d.id, s);
        }
        scopes.push(s);
        walkNode(node.init, scopes);
        walkNode(node.left, scopes);
        walkNode(node.right, scopes);
        walkNode(node.test, scopes);
        walkNode(node.update, scopes);
        walkNode(node.body, scopes);
        scopes.pop();
        return;
      }
      case 'CatchClause': {
        const s = new Set();
        if (node.param) collectPatternNames(node.param, s);
        scopes.push(s);
        if (node.param) walkPatternDefaults(node.param, scopes);
        walkNode(node.body, scopes);
        scopes.pop();
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const s = new Set();
        if (node.type !== 'ArrowFunctionExpression') s.add('arguments');
        if (node.id) s.add(node.id.name);
        for (const p of node.params) collectPatternNames(p, s);
        if (node.body.type === 'BlockStatement') {
          collectBlockLexical(node.body.body, s);
          collectVarHoisted(node.body.body, s);
        }
        scopes.push(s);
        for (const p of node.params) walkPatternDefaults(p, scopes);
        if (node.body.type === 'BlockStatement') {
          for (const stmt of node.body.body) walkNode(stmt, scopes);
        } else {
          walkNode(node.body, scopes);
        }
        scopes.pop();
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        walkNode(node.superClass, scopes);
        const s = new Set();
        if (node.id) s.add(node.id.name);
        scopes.push(s);
        walkNode(node.body, scopes);
        scopes.pop();
        return;
      }
      case 'MethodDefinition':
      case 'PropertyDefinition':
      case 'Property': {
        if (node.computed) walkNode(node.key, scopes);
        walkNode(node.value, scopes);
        return;
      }
      case 'VariableDeclarator': {
        walkPatternDefaults(node.id, scopes);
        walkNode(node.init, scopes);
        return;
      }
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
        return;
      case 'ExportNamedDeclaration': {
        if (node.declaration) walkNode(node.declaration, scopes);
        else if (!node.source) { for (const sp of node.specifiers) walkNode(sp.local, scopes); }
        return;
      }
      case 'MemberExpression': {
        walkNode(node.object, scopes);
        if (node.computed) walkNode(node.property, scopes);
        return;
      }
      case 'UnaryExpression': {
        if (node.operator === 'typeof' && node.argument.type === 'Identifier') {
          if (!isBound(node.argument.name, scopes)) {
            freeRefs.push({ name: node.argument.name, line: node.argument.loc.start.line, isTypeof: true });
          }
          return;
        }
        walkNode(node.argument, scopes);
        return;
      }
      case 'AssignmentExpression': {
        walkAssignTarget(node.left, scopes);
        walkNode(node.right, scopes);
        return;
      }
      case 'UpdateExpression': {
        walkAssignTarget(node.argument, scopes);
        return;
      }
      case 'LabeledStatement': {
        walkNode(node.body, scopes);
        return;
      }
      case 'Identifier': {
        if (!isBound(node.name, scopes)) {
          freeRefs.push({ name: node.name, line: node.loc.start.line, isTypeof: false });
        }
        return;
      }
      default: {
        for (const k of Object.keys(node)) {
          if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
          walkNode(node[k], scopes);
        }
      }
    }
  }
  walkNode(ast, []);

  return { topDecls, esmExports, esmReexportAll, esmImports, globalWrites, freeRefs };
}

function decodeHtmlAttr(s) {
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function extractActionHandlerRefs(source, { isJs = false } = {}) {
  const src = isJs
    ? source.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    : source;
  const refs = [];
  for (const m of src.matchAll(/data-action="([A-Za-z0-9_]+)"/g)) {
    refs.push({ kind: 'data-action', name: m[1] });
  }
  for (const m of src.matchAll(/data-action-call="([^"]+)"/g)) {
    const raw = decodeHtmlAttr(m[1]).trim();
    const fn = raw.match(/^([A-Za-z_$][\w$]*)\s*\(/);
    if (fn) refs.push({ kind: 'data-action-call', name: fn[1] });
  }
  for (const m of src.matchAll(/data-action-chain="([^"]+)"/g)) {
    const raw = decodeHtmlAttr(m[1]).trim();
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const step of arr) {
          const fn = step?.fn || step?.action;
          if (fn) refs.push({ kind: 'data-action-chain', name: fn });
        }
      }
    } catch {
      for (const sm of raw.matchAll(/"(?:fn|action)"\s*:\s*"([A-Za-z0-9_]+)"/g)) {
        refs.push({ kind: 'data-action-chain', name: sm[1] });
      }
    }
  }
  for (const m of src.matchAll(/data-actions='([^']+)'|data-actions="([^"]+)"/g)) {
    const raw = decodeHtmlAttr(m[1] || m[2] || '').trim();
    try {
      const map = JSON.parse(raw);
      for (const step of Object.values(map || {})) {
        const fn = step?.fn || step?.action;
        if (fn) refs.push({ kind: 'data-actions', name: fn });
      }
    } catch {
      for (const sm of raw.matchAll(/"(?:fn|action)"\s*:\s*"([A-Za-z0-9_]+)"/g)) {
        refs.push({ kind: 'data-actions', name: sm[1] });
      }
    }
  }
  for (const m of src.matchAll(/\bon(?:click|change|input|keydown|submit|focus|blur)="([^"]+)"/g)) {
    const expr = decodeHtmlAttr(m[1]);
    const lead = expr.match(/^\s*(?:event\.stopPropagation\(\);?\s*)?([A-Za-z_$][\w$]*)\s*\(/);
    if (lead && !SKIP_INLINE_CALLS.has(lead[1])) {
      refs.push({ kind: 'inline-event', name: lead[1] });
    }
  }
  return refs;
}

export function auditUiModuleScopes(root, options = {}) {
  const acorn = loadAcorn(root);
  const scriptsDir = path.join(root, options.scriptsRelDir || 'ui/assets/scripts');
  const i18nDir = path.join(root, options.i18nRelDir || 'ui/assets/i18n');
  const entryFile = path.resolve(scriptsDir, options.entryFile || 'main.js');
  const checkHtml = options.checkHtml !== false;

  const scriptFiles = walkFiles(scriptsDir, ['.js']).map((f) => path.resolve(f)).sort();
  const i18nFiles = walkFiles(i18nDir, ['.js']).map((f) => path.resolve(f)).sort();

  const exportedGlobals = new Map();
  const moduleLocalDecls = new Map();
  const parseErrors = [];
  const analyses = new Map();
  const rawSources = new Map();

  for (const f of i18nFiles) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)\s*=/g)) {
      addMapSet(exportedGlobals, m[1], rel);
    }
  }

  for (const f of scriptFiles) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const src = fs.readFileSync(f, 'utf8');
    rawSources.set(f, src);
    try {
      const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
      const info = analyzeModuleAst(ast);
      analyses.set(f, { rel, ...info });
      for (const gName of info.globalWrites) addMapSet(exportedGlobals, gName, rel);
      for (const lName of info.topDecls) addMapSet(moduleLocalDecls, lName, rel);
    } catch (err) {
      parseErrors.push({ file: rel, message: err?.message || String(err) });
    }
  }

  const combinedSrc = [...rawSources.values()].join('\n');
  for (const dynName of collectDynamicFactoryGlobals(combinedSrc)) {
    addMapSet(exportedGlobals, dynName, '<dynamic-factory>');
  }

  // 1. ESM import/export 完整性
  const exportCache = new Map();
  const resolveAllExports = (abs, seen = new Set()) => {
    if (seen.has(abs)) return new Set();
    seen.add(abs);
    if (exportCache.has(abs)) return exportCache.get(abs);
    const info = analyses.get(abs);
    if (!info) return new Set();
    const all = new Set(info.esmExports);
    for (const spec of info.esmReexportAll) {
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(abs), spec);
      for (const n of resolveAllExports(target, new Set(seen))) all.add(n);
    }
    exportCache.set(abs, all);
    return all;
  };

  const esmImportIssues = [];
  for (const [abs, info] of analyses) {
    for (const imp of info.esmImports) {
      if (!imp.source.startsWith('.')) continue;
      const target = path.resolve(path.dirname(abs), imp.source);
      if (!fs.existsSync(target)) {
        esmImportIssues.push({ file: info.rel, line: imp.line, detail: `导入目标不存在: ${imp.source}` });
        continue;
      }
      const targetExports = resolveAllExports(target);
      for (const sp of imp.specifiers) {
        if (sp.imported === '*') continue;
        if (!targetExports.has(sp.imported)) {
          esmImportIssues.push({
            file: info.rel,
            line: imp.line,
            detail: `从 ${imp.source} 导入了未导出符号 '${sp.imported}'`,
          });
        }
      }
    }
  }

  // 2. 孤儿模块检查（从 main.js 静态可达）
  const orphanModules = [];
  if (fs.existsSync(entryFile)) {
    const reachableFiles = new Set();
    const walkGraph = (abs) => {
      if (reachableFiles.has(abs) || !analyses.has(abs)) return;
      reachableFiles.add(abs);
      for (const imp of analyses.get(abs).esmImports) {
        if (imp.source.startsWith('.')) walkGraph(path.resolve(path.dirname(abs), imp.source));
      }
    };
    walkGraph(entryFile);
    for (const abs of scriptFiles) {
      if (!reachableFiles.has(abs)) {
        orphanModules.push(path.relative(root, abs).replace(/\\/g, '/'));
      }
    }
  }

  // 3. 跨模块未解析自由标识符检查
  const unresolvedFreeRefs = [];
  for (const [, info] of analyses) {
    const byName = new Map();
    for (const ref of info.freeRefs) {
      if (BROWSER_AND_JS_GLOBALS.has(ref.name) || exportedGlobals.has(ref.name)) continue;
      if (!byName.has(ref.name)) byName.set(ref.name, { lines: [], anyNonTypeof: false });
      const entry = byName.get(ref.name);
      if (entry.lines.length < 5 && !entry.lines.includes(ref.line)) entry.lines.push(ref.line);
      if (!ref.isTypeof) entry.anyNonTypeof = true;
    }
    for (const [name, meta] of byName) {
      const definedIn = moduleLocalDecls.has(name) ? [...moduleLocalDecls.get(name)] : [];
      if (!meta.anyNonTypeof && definedIn.length === 0) continue; // 纯 typeof 检测可选宿主全局允许
      unresolvedFreeRefs.push({
        file: info.rel,
        name,
        lines: meta.lines,
        kind: definedIn.length > 0 ? 'missing-export' : 'unknown-global',
        definedIn,
      });
    }
  }

  // 4. HTML + JS 全部事件处理器可达性
  const missingEventHandlers = [];
  if (checkHtml) {
    const seenMissing = new Map();
    const htmlFiles = [
      ...walkFiles(path.join(root, 'ui-src'), ['.html']),
      path.join(root, 'ui', 'index.html'),
    ].filter((f) => fs.existsSync(f));
    const checkTargets = [
      ...htmlFiles.map((f) => ({ f, isJs: false })),
      ...scriptFiles.map((f) => ({ f, isJs: true })),
    ];
    for (const { f, isJs } of checkTargets) {
      const rel = path.relative(root, f).replace(/\\/g, '/');
      const src = rawSources.get(f) ?? fs.readFileSync(f, 'utf8');
      for (const ref of extractActionHandlerRefs(src, { isJs })) {
        if (exportedGlobals.has(ref.name)) continue;
        if (!seenMissing.has(ref.name)) seenMissing.set(ref.name, new Set());
        seenMissing.get(ref.name).add(`${ref.kind}@${rel}`);
      }
    }
    for (const [name, locs] of seenMissing) {
      missingEventHandlers.push({ name, locations: [...locs].sort() });
    }
  }

  const totalIssues =
    parseErrors.length +
    esmImportIssues.length +
    orphanModules.length +
    unresolvedFreeRefs.length +
    missingEventHandlers.length;

  return {
    ok: totalIssues === 0,
    stats: {
      scriptCount: scriptFiles.length,
      exportedGlobalCount: exportedGlobals.size,
      totalIssues,
    },
    parseErrors,
    esmImportIssues,
    orphanModules,
    unresolvedFreeRefs,
    missingEventHandlers,
  };
}

export function formatUiScopeAuditFailure(report) {
  const lines = [];
  for (const e of report.parseErrors) {
    lines.push(`[PARSE] ${e.file}: ${e.message}`);
  }
  for (const e of report.esmImportIssues) {
    lines.push(`[ESM] ${e.file}:${e.line} ${e.detail}`);
  }
  for (const f of report.orphanModules) {
    lines.push(`[ORPHAN] ${f} 未被 main.js 静态导入`);
  }
  for (const r of report.unresolvedFreeRefs) {
    const hint = r.definedIn.length
      ? `（在 ${r.definedIn.join(', ')} 中声明但未 export 或未挂到 globalThis）`
      : '（全库未定义该全局符号）';
    lines.push(`[SCOPE/${r.kind}] ${r.file}:${r.lines.join(',')} -> ${r.name} ${hint}`);
  }
  for (const h of report.missingEventHandlers) {
    lines.push(`[HANDLER] ${h.name} 未挂到 globalThis <- ${h.locations.slice(0, 4).join(', ')}`);
  }
  return lines.join('\n');
}
