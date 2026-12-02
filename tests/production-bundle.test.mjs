import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('production bundle loads Firebase auth and firestore without Component registration errors', async () => {
  const distDir = path.resolve('dist');
  assert.equal(fs.existsSync(distDir), true, 'dist directory must exist (run npm run build before npm run test:bundle)');

  const assetsDir = path.join(distDir, 'assets');
  assert.equal(fs.existsSync(assetsDir), true, 'dist/assets directory must exist');

  const files = fs.readdirSync(assetsDir);
  const indexJs = files.find(f => f.startsWith('index-') && f.endsWith('.js'));
  assert.ok(indexJs, 'dist/assets must contain built index-*.js bundle');

  globalThis.window = globalThis;
  const head = { appendChild: () => {} };
  globalThis.document = {
    head,
    createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
    createTextNode: () => ({}),
    querySelectorAll: () => [],
    getElementsByTagName: () => [head],
  };
  if (!globalThis.location) {
    globalThis.location = { origin: 'http://localhost', hostname: 'localhost' };
  }
  globalThis.MutationObserver = class { observe() {} };
  globalThis.isSecureContext = false;

  const stationsOutPath = path.join(distDir, 'data', 'stations.json');
  assert.equal(fs.existsSync(stationsOutPath), true, 'dist/data/stations.json must be emitted');
  const stationsBytes = fs.statSync(stationsOutPath).size;
  assert.ok(stationsBytes < 1_200_000, `Expected compact v2 stations.json (${stationsBytes} bytes) to be < 1.2MB`);
  const parsedStations = JSON.parse(fs.readFileSync(stationsOutPath, 'utf8'));
  assert.equal(parsedStations.v, 2, 'dist/data/stations.json must use compact v2 format');

  const swContent = fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8');
  assert.match(swContent, /stations-dataset/, 'Service worker runtimeCaching must include stations-dataset cache');

  for (const file of files) {
    if (file.endsWith('.js')) {
      const size = fs.statSync(path.join(assetsDir, file)).size;
      assert.ok(size < 700_000, `Expected ${file} (${size} bytes) to stay under 700kB chunk bound`);
    }
  }

  const indexBundleContent = fs.readFileSync(path.join(assetsDir, indexJs), 'utf8');
  assert.doesNotMatch(
    indexBundleContent,
    /revealRequests|scoreAdjustmentRequests|resetReceipts/,
    'Main entry chunk must not inline admin gateway collections',
  );
  assert.equal(
    files.some(f => f.startsWith('EmergencyProjectionMap-') && f.endsWith('.js')),
    true,
    'EmergencyProjectionMap must be split into a lazy chunk',
  );

  try {
    await import(path.join(assetsDir, indexJs));
  } catch (err) {
    assert.doesNotMatch(
      err.message,
      /Component.*has not been registered yet/i,
      'Firebase components must be properly registered without race conditions or duplication',
    );
  }
});
