// Paperclip keeps review and engineer worktrees under .paperclip/ (git-excluded) inside the main
// checkout. Lint, typecheck and tests run there must not pick up those copies of the repo.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import ts from 'typescript';
import vitestConfig from '../../vitest.config';

const ROOT = join(__dirname, '..', '..');
const WORKTREE_FILE = '.paperclip/worktrees/PRI-1-example/src/lib/example.ts';

describe('tooling ignores .paperclip/', () => {
  // Building ESLint cold takes about 3.5 s, past vitest's 5 s default under a loaded parallel run
  // (PRI-220): a generous timeout, like the other tests that start heavy tooling.
  it('ESLint ignores files under .paperclip/ and still lints src/', { timeout: 30_000 }, async () => {
    const eslint = new ESLint({ cwd: ROOT });
    expect(await eslint.isPathIgnored(join(ROOT, WORKTREE_FILE))).toBe(true);
    expect(await eslint.isPathIgnored(join(ROOT, 'src/lib/example.ts'))).toBe(false);
  });

  it('tsconfig.json leaves .paperclip/ out of the program', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pk-tsconfig-'));
    try {
      writeFileSync(join(dir, 'tsconfig.json'), readFileSync(join(ROOT, 'tsconfig.json')));
      for (const file of [WORKTREE_FILE, 'src/lib/example.ts']) {
        mkdirSync(join(dir, file, '..'), { recursive: true });
        writeFileSync(join(dir, file), 'export {};\n');
      }
      const { config } = ts.readConfigFile(join(dir, 'tsconfig.json'), ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir);
      const files = parsed.fileNames.map((f) => f.slice(dir.length + 1));
      expect(files).toContain('src/lib/example.ts');
      expect(files.filter((f) => f.startsWith('.paperclip/'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('vitest only collects tests under src/', () => {
    const include = vitestConfig.test?.include ?? [];
    expect(include.length).toBeGreaterThan(0);
    for (const pattern of include) expect(pattern.startsWith('src/')).toBe(true);
  });
});
