/** Translates Firebase Auth/Firestore error codes into user-facing Japanese messages. */
export function formatFirebaseAuthError(err: unknown, fallbackMessage: string): string {
  const code = (err as { code?: string })?.code || '';
  if (code === 'auth/operation-not-allowed') {
    return '⚠️ Firebase Console の「Authentication > ログイン方法」で「メール/パスワード」が有効になっていません。Firebase Console で有効化してください。';
  }
  if (code === 'auth/invalid-api-key' || code.includes('api-key-not-valid')) {
    return '⚠️ Firebase APIキーが正しくありません。.env の VITE_FIREBASE_API_KEY を確認してください。';
  }
  if (code === 'permission-denied') {
    return '⚠️ Firestore セキュリティルールによって拒否されました。npx firebase deploy --only firestore:rules を実行したか確認してください。';
  }
  if (code === 'auth/email-already-in-use') {
    return 'このユーザーIDは既に登録されています。「再開ログイン」タブからログインするか、別のIDを入力してください。';
  }
  if (code === 'auth/weak-password') {
    return 'パスワードは8文字以上で入力してください。';
  }
  if (code === 'auth/invalid-email') {
    return 'ユーザーIDの形式が正しくありません。半角英数字・記号を確認してください。';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') {
    return 'ログインに失敗しました。ユーザーIDとパスワードをご確認ください。';
  }
  if (
    code === 'auth/firebase-app-check-token-is-invalid'
    || code.startsWith('appCheck/')
    || code.includes('app-check')
  ) {
    return '⚠️ セキュリティ検証（reCAPTCHA Enterprise / App Check）に失敗しました。通信環境や許可ドメイン設定をご確認のうえ、再読み込みしてお試しください。';
  }
  return fallbackMessage;
}
