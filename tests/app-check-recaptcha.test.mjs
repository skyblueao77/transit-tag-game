import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { closeViteSsrServer, loadSsrModule } from './helpers/viteSsrLoader.mjs';

after(async () => {
  await closeViteSsrServer();
});

describe('Firebase App Check & reCAPTCHA Enterprise integration', () => {
  test('ensureAppCheckAttestationWithDeps returns inactive when App Check is not initialized', async () => {
    const { ensureAppCheckAttestationWithDeps } = await loadSsrModule('/src/infrastructure/firebase/appCheck.ts');
    const result = await ensureAppCheckAttestationWithDeps('REGISTER', {
      appCheck: null,
      siteKey: '',
      isDebugMode: false,
      isLocal: false,
    });
    assert.deepEqual(result, { status: 'inactive' });
  });

  test('ensureAppCheckAttestationWithDeps uses debug status without calling grecaptcha.enterprise in debug mode', async () => {
    const { ensureAppCheckAttestationWithDeps } = await loadSsrModule('/src/infrastructure/firebase/appCheck.ts');
    let grecaptchaCalled = false;
    const result = await ensureAppCheckAttestationWithDeps('LOGIN', {
      appCheck: { app: {} },
      siteKey: '6LdlGh4uAAAAAFdwUr_zDIc8Ie4AKbdn0S5DKYu-',
      isDebugMode: true,
      isLocal: true,
      fetchAppCheckToken: async () => ({ token: 'debug-app-check-jwt' }),
      getGrecaptchaEnterprise: () => ({
        ready(cb) {
          grecaptchaCalled = true;
          cb();
        },
        async execute() {
          grecaptchaCalled = true;
          return 'should-not-run';
        },
      }),
    });
    assert.equal(grecaptchaCalled, false);
    assert.deepEqual(result, {
      status: 'debug',
      appCheckToken: 'debug-app-check-jwt',
    });
  });

  test('ensureAppCheckAttestationWithDeps executes grecaptcha.enterprise for REGISTER, LOGIN, and ADMIN_LOGIN', async () => {
    const { ensureAppCheckAttestationWithDeps } = await loadSsrModule('/src/infrastructure/firebase/appCheck.ts');
    const executedActions = [];

    for (const action of ['REGISTER', 'LOGIN', 'ADMIN_LOGIN']) {
      const result = await ensureAppCheckAttestationWithDeps(action, {
        appCheck: { app: {} },
        siteKey: '6LdlGh4uAAAAAFdwUr_zDIc8Ie4AKbdn0S5DKYu-',
        isDebugMode: false,
        isLocal: false,
        fetchAppCheckToken: async () => ({ token: `app-check-${action}` }),
        getGrecaptchaEnterprise: () => ({
          ready(cb) {
            cb();
          },
          async execute(siteKey, options) {
            assert.equal(siteKey, '6LdlGh4uAAAAAFdwUr_zDIc8Ie4AKbdn0S5DKYu-');
            executedActions.push(options.action);
            return `recaptcha-${options.action}`;
          },
        }),
      });
      assert.deepEqual(result, {
        status: 'verified',
        appCheckToken: `app-check-${action}`,
        recaptchaToken: `recaptcha-${action}`,
      });
    }

    assert.deepEqual(executedActions, ['REGISTER', 'LOGIN', 'ADMIN_LOGIN']);
  });

  test('ensureAppCheckAttestationWithDeps blocks in production on failure and bypasses gracefully in local mode', async () => {
    const { ensureAppCheckAttestationWithDeps } = await loadSsrModule('/src/infrastructure/firebase/appCheck.ts');
    const recaptchaErr = Object.assign(new Error('reCAPTCHA failed'), { code: 'appCheck/recaptcha-error' });

    await assert.rejects(
      ensureAppCheckAttestationWithDeps('REGISTER', {
        appCheck: { app: {} },
        siteKey: '6LdlGh4uAAAAAFdwUr_zDIc8Ie4AKbdn0S5DKYu-',
        isDebugMode: false,
        isLocal: false,
        fetchAppCheckToken: async () => {
          throw recaptchaErr;
        },
      }),
      err => err === recaptchaErr,
    );

    const localResult = await ensureAppCheckAttestationWithDeps('LOGIN', {
      appCheck: { app: {} },
      siteKey: '6LdlGh4uAAAAAFdwUr_zDIc8Ie4AKbdn0S5DKYu-',
      isDebugMode: false,
      isLocal: true,
      fetchAppCheckToken: async () => {
        throw recaptchaErr;
      },
    });
    assert.deepEqual(localResult, { status: 'local-bypass' });
  });

  test('formatFirebaseAuthError translates App Check and reCAPTCHA error codes', async () => {
    const { formatFirebaseAuthError } = await loadSsrModule('/src/lib/authErrors.ts');
    for (const code of [
      'auth/firebase-app-check-token-is-invalid',
      'appCheck/recaptcha-error',
      'appCheck/fetch-status-error',
    ]) {
      const message = formatFirebaseAuthError({ code }, 'fallback');
      assert.match(message, /reCAPTCHA Enterprise \/ App Check/);
    }
  });

  test('SetupView and AdminAuthGate wire ensureAppCheckAttestation for REGISTER, LOGIN, and ADMIN_LOGIN', () => {
    const setupSource = fs.readFileSync(path.resolve('views/SetupView.tsx'), 'utf8');
    assert.match(setupSource, /ensureAppCheckAttestation\('REGISTER'\)/);
    assert.match(setupSource, /ensureAppCheckAttestation\('LOGIN'\)/);

    const adminGateSource = fs.readFileSync(path.resolve('views/admin/AdminAuthGate.tsx'), 'utf8');
    assert.match(adminGateSource, /ensureAppCheckAttestation\('ADMIN_LOGIN'\)/);
  });

  test('vite.config.ts conditionally injects reCAPTCHA Enterprise script in head only for non-debug builds', () => {
    const viteConfigSource = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
    assert.match(viteConfigSource, /https:\/\/www\.google\.com\/recaptcha\/enterprise\.js\?render=/);
    assert.match(viteConfigSource, /injectTo:\s*'head'/);
    assert.match(viteConfigSource, /RECAPTCHA_SITE_KEY_PATTERN\.test\(siteKey\)\s*&&\s*!debugToken/);
  });
});
