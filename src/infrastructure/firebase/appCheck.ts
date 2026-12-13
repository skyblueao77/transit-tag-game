import { getToken, type AppCheck } from 'firebase/app-check';

export type RecaptchaAuthAction = 'REGISTER' | 'LOGIN' | 'ADMIN_LOGIN';

export interface AppCheckAttestationResult {
  status: 'verified' | 'debug' | 'inactive' | 'local-bypass';
  appCheckToken?: string;
  recaptchaToken?: string;
}

export interface EnsureAppCheckAttestationDeps {
  appCheck: AppCheck | null;
  siteKey: string;
  isDebugMode: boolean;
  isLocal: boolean;
  fetchAppCheckToken?: (appCheck: AppCheck, forceRefresh?: boolean) => Promise<{ token: string }>;
  getGrecaptchaEnterprise?: () => GrecaptchaEnterprise | undefined;
}

const RECAPTCHA_EXECUTE_TIMEOUT_MS = 10_000;

async function executeRecaptchaEnterpriseAction(
  enterprise: GrecaptchaEnterprise,
  siteKey: string,
  action: RecaptchaAuthAction,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('reCAPTCHA Enterprise execution timed out'), { code: 'appCheck/recaptcha-error' }));
    }, RECAPTCHA_EXECUTE_TIMEOUT_MS);

    try {
      enterprise.ready(() => {
        Promise.resolve(enterprise.execute(siteKey, { action }))
          .then(token => {
            clearTimeout(timer);
            resolve(token);
          })
          .catch(err => {
            clearTimeout(timer);
            reject(err);
          });
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

/**
 * 保護対象の認証フォーム送信時に Firebase App Check トークンと
 * reCAPTCHA Enterprise アクション別トークンを検証・取得します。
 */
export async function ensureAppCheckAttestationWithDeps(
  action: RecaptchaAuthAction,
  deps: EnsureAppCheckAttestationDeps,
): Promise<AppCheckAttestationResult> {
  if (!deps.appCheck) {
    return { status: 'inactive' };
  }

  const fetchToken = deps.fetchAppCheckToken ?? getToken;
  let appCheckTokenResult: { token: string };
  try {
    appCheckTokenResult = await fetchToken(deps.appCheck, false);
  } catch (err) {
    if (deps.isLocal) {
      console.warn(`Firebase App Check attestation skipped in local mode (${action}):`, err);
      return { status: 'local-bypass' };
    }
    throw err;
  }

  if (deps.isDebugMode) {
    return {
      status: 'debug',
      appCheckToken: appCheckTokenResult.token,
    };
  }

  const enterprise = deps.getGrecaptchaEnterprise?.()
    ?? (typeof window !== 'undefined' ? window.grecaptcha?.enterprise : undefined);

  if (enterprise && deps.siteKey) {
    try {
      const recaptchaToken = await executeRecaptchaEnterpriseAction(enterprise, deps.siteKey, action);
      return {
        status: 'verified',
        appCheckToken: appCheckTokenResult.token,
        recaptchaToken,
      };
    } catch (err) {
      if (deps.isLocal) {
        console.warn(`reCAPTCHA Enterprise action execute skipped in local mode (${action}):`, err);
        return {
          status: 'verified',
          appCheckToken: appCheckTokenResult.token,
        };
      }
      throw err;
    }
  }

  return {
    status: 'verified',
    appCheckToken: appCheckTokenResult.token,
  };
}
