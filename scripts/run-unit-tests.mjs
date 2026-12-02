import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = resolve(ROOT_DIR, 'tests');

const EXCLUDED_DIRS = new Set(['audit', 'e2e', 'helpers']);
const EXCLUDED_FILES = new Set([
  'tests/firestore-rules.test.mjs',
  'tests/gateway-integration.test.mjs',
  'tests/production-bundle.test.mjs',
]);

function collectUnitTestFiles(dir) {
  const discovered = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      discovered.push(...collectUnitTestFiles(absPath));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.test.mjs')) continue;
    const relPath = relative(ROOT_DIR, absPath).split('\\').join(posix.sep);
    if (EXCLUDED_FILES.has(relPath)) continue;
    discovered.push(relPath);
  }
  return discovered;
}

const testFiles = collectUnitTestFiles(TESTS_DIR).sort();
if (testFiles.length === 0) {
  console.error('No unit test files discovered under tests/.');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...testFiles], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
