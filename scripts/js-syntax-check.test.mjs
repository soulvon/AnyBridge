import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkJsSyntax } from './lib/js-syntax-check.mjs';

describe('js-syntax-check 单进程语法门禁', () => {
  it('正常 ESM 与 classic 脚本放行，非法语法必须显式抛错', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-syntax-check-'));
    try {
      const okEsm = path.join(dir, 'ok.mjs');
      fs.writeFileSync(okEsm, 'export const answer = 42;\nexport async function run() { return answer; }\n', 'utf8');
      assert.doesNotThrow(() => checkJsSyntax(okEsm, { sourceType: 'module' }));

      const badEsm = path.join(dir, 'bad.mjs');
      fs.writeFileSync(badEsm, 'export const broken = (\n', 'utf8');
      assert.throws(() => checkJsSyntax(badEsm, { sourceType: 'module' }), SyntaxError);

      const okClassic = path.join(dir, 'ok.js');
      fs.writeFileSync(okClassic, 'window.TEST_I18N = { ok: true };\n', 'utf8');
      assert.doesNotThrow(() => checkJsSyntax(okClassic, { sourceType: 'script' }));

      const badClassic = path.join(dir, 'bad.js');
      fs.writeFileSync(badClassic, 'function nope( { return 1; }\n', 'utf8');
      assert.throws(() => checkJsSyntax(badClassic, { sourceType: 'script' }), SyntaxError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
