import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider, type AppCheck } from "firebase/app-check";
import { getFirestore, connectFirestoreEmulator } from "firebase/firestore";
import { getAuth, connectAuthEmulator, type Auth } from "firebase/auth";
import {
  ensureAppCheckAttestationWithDeps,
  type AppCheckAttestationResult,
  type RecaptchaAuthAction,
} from "./appCheck";

// 1. 環境変数（Config: Vite / Node.js 両対応）
const proc = (typeof process !== 'undefined' && process.env) ? process.env : ({} as Record<string, string | undefined>);
// NOTE: Vite 8 (rolldown) only statically replaces direct `import.meta.env.KEY` accesses.
// Referencing the whole `import.meta.env` object would inline every VITE_* value (incl. debug token) into the bundle.
const env = {
  VITE_FIREBASE_API_KEY: import.meta.env?.VITE_FIREBASE_API_KEY ?? proc.VITE_FIREBASE_API_KEY,
  VITE_FIREBASE_AUTH_DOMAIN: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN ?? proc.VITE_FIREBASE_AUTH_DOMAIN,
  VITE_FIREBASE_PROJECT_ID: import.meta.env?.VITE_FIREBASE_PROJECT_ID ?? proc.VITE_FIREBASE_PROJECT_ID,
  VITE_FIREBASE_STORAGE_BUCKET: import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET ?? proc.VITE_FIREBASE_STORAGE_BUCKET,
  VITE_FIREBASE_MESSAGING_SENDER_ID: import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID ?? proc.VITE_FIREBASE_MESSAGING_SENDER_ID,
  VITE_FIREBASE_APP_ID: import.meta.env?.VITE_FIREBASE_APP_ID ?? proc.VITE_FIREBASE_APP_ID,
  VITE_FIREBASE_MEASUREMENT_ID: import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID ?? proc.VITE_FIREBASE_MEASUREMENT_ID,
  VITE_RECAPTCHA_ENTERPRISE_SITE_KEY: import.meta.env?.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY ?? proc.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY,
};

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY || "demo-key",
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || "demo-no-project.firebaseapp.com",
  projectId: env.VITE_FIREBASE_PROJECT_ID || "demo-no-project",
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || "demo-no-project.appspot.com",
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || "123456789",
  appId: env.VITE_FIREBASE_APP_ID || "1:123456789:web:abcdef",
  measurementId: env.VITE_FIREBASE_MEASUREMENT_ID || "G-ABCDEF",
};

// 2. 初期化
const app = initializeApp(firebaseConfig);

// 2.5. ローカル判定 & Firebase App Check 初期化
const isLocal = Boolean(
  (typeof window !== 'undefined' && (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"))
  || (typeof process !== 'undefined' && (process.env.FIRESTORE_EMULATOR_HOST || process.env.NODE_ENV === 'test' || process.env.ENABLE_EMULATOR === 'true')),
);
const isDemoProject = firebaseConfig.apiKey === "demo-key" || firebaseConfig.projectId === "demo-no-project";

const recaptchaSiteKey = typeof env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY === 'string'
  ? env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY.trim()
  : '';

let appCheckInstance: AppCheck | null = null;
let isAppCheckDebugMode = false;

if (typeof window !== 'undefined') {
  const isDev = import.meta.env?.DEV ?? false;
  if (isDev) {
    const rawDebugToken = typeof import.meta.env?.VITE_APPCHECK_DEBUG_TOKEN === 'string'
      ? import.meta.env.VITE_APPCHECK_DEBUG_TOKEN.trim()
      : '';
    if (rawDebugToken) {
      const globalTarget = (typeof self !== 'undefined' ? self : window) as unknown as {
        FIREBASE_APPCHECK_DEBUG_TOKEN?: string | boolean;
      };
      globalTarget.FIREBASE_APPCHECK_DEBUG_TOKEN = rawDebugToken === 'true' ? true : rawDebugToken;
      isAppCheckDebugMode = true;
    }
  }

  if (recaptchaSiteKey && !isDemoProject) {
    appCheckInstance = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(recaptchaSiteKey),
      isTokenAutoRefreshEnabled: true,
    });
  }
}

if (typeof window !== 'undefined' && !isLocal && !(import.meta.env?.DEV ?? false)) {
  if (!recaptchaSiteKey) {
    console.warn('VITE_RECAPTCHA_ENTERPRISE_SITE_KEY is not configured; Firebase App Check is inactive.');
  }
}

export const isFirebaseMisconfigured = !isLocal && isDemoProject;

export async function ensureAppCheckAttestation(
  action: RecaptchaAuthAction,
): Promise<AppCheckAttestationResult> {
  return ensureAppCheckAttestationWithDeps(action, {
    appCheck: appCheckInstance,
    siteKey: recaptchaSiteKey,
    isDebugMode: isAppCheckDebugMode,
    isLocal,
  });
}

// 4. Auth初期化（Firestoreより先に初期化してコンポーネント未登録を防ぐ）
let authInstance: Auth = { currentUser: null } as unknown as Auth;
if (typeof window !== 'undefined') {
  authInstance = getAuth(app);
  if (isLocal) {
    try {
      connectAuthEmulator(authInstance, "http://127.0.0.1:9099");
    } catch {
      // already connected
    }
  }
}

// 5. Firestore初期化
const dbInstance = getFirestore(app);
if (isLocal) {
  try {
    connectFirestoreEmulator(dbInstance, '127.0.0.1', 8080);
  } catch {
    // already connected
  }
}

export const auth = authInstance;

export const db = dbInstance;

