# Release Readiness Record

## 1. 現行 v1.2+ リリース準備状況（Firebase Spark プラン一本化 + PR 1〜4 統合版）

現行の **v1.2+** は Cloud Functions / Blaze 依存（`functions/`）および PoC 検証用ファイル（`supabase/` 等）を完全に整理・削除し、**Firebase Spark プラン（完全無料・`firestore.rules` 境界制御 + クライアント `runTransaction`）** に一本化されています。

### 継続検証パイプライン
- **CI / リリース共通ゲート**（`.github/workflows/reusable-validate.yml`, `ci.yml`, `release.yml`, `security-audit.yml`）:
  - Biome Lint（`npm run lint`）& TypeScript Strict（`npm run typecheck`）
  - 動的探索単体・SSR コンポーネントテスト（`npm test`）
  - 監査リグレッションスイート（`npm run test:audit`）
  - Firebase Emulator セキュリティルールテスト（`npm run test:rules`）& ゲートウェイ結合テスト（`npm run test:integration`）
  - 本番ビルド & バンドル・CSP・シークレット非混入検証（`npm run build`, `npm run test:bundle`）
  - Playwright モバイル E2E（Pixel 7 / iPhone SE: `npm run test:e2e:mobile`）
  - 依存脆弱性・PR 静的検査（`npm audit --omit=dev`, `npm audit --audit-level=moderate`, `Dependency Review`, `CodeQL`）

### 主なセキュリティ・設計保証
- **権限・データ境界分離**: `admins/{uid}`（Console 管理限定）、`admin_config/invite`（管理者専用招待コード隔離）、`teamStates/{team}/players/{uid}`（チーム内秘匿状態隔離）、`playerRegistrations/{uid}`（招待コード消費証跡）、`gameLogs/{logId}`（追記専用監査ログ）、`privateLocations/{uid}`（本人のみ読み書き）。
- **クライアント性能・無料枠保護**: `exposedLocations` の公開ウィンドウ/対象限定購読、期限切れ自己スナップショット削除、`SURVIVAL` モード捕獲のトランザクション読み取り削減、コンパクト v2 駅データ（`public/data/stations.json`）の Workbox ランタイムキャッシュ分離、`permission-denied` 再購読の上限設定（最大 5 回）。
- **手動運用ゲート（本番デプロイ前確認）**: 本リポジトリのリリース時は実 Firebase プロジェクトに対する App Check 設定（下表）と Firestore TTL（`privateLocations`, `exposedLocations`, `emergencyLocationProjections`）の有効化を手動確認すること。

---

## 2. Firebase App Check (reCAPTCHA Enterprise) 手動コンソール設定チェックリスト

公開リポジトリ運用に伴い、ボット対策は独自シークレットキー検証を排し **Firebase App Check（reCAPTCHA Enterprise）** に一本化しています（`firestore.rules` / Firebase Authentication の App Check 強制を推奨）。デプロイ前に以下を手動確認してください：

- [ ] **reCAPTCHA Enterprise Web キー（Google Cloud Console）**: Fraud Defense / reCAPTCHA Enterprise で Web キーを作成し、許可ドメインに**本番ドメインのみ**を設定済み（`localhost` は絶対に追加しない）。公開サイトキーを GitHub Actions の `VITE_RECAPTCHA_ENTERPRISE_SITE_KEY`（`vars` または `secrets`）に設定し、`VITE_APPCHECK_DEBUG_TOKEN` が本番ビルドに設定されていないこと（本番ビルド時は `vite.config.ts` が `<head>` へ `enterprise.js` を自動挿入する）。
- [ ] **Firebase Web API キー制限（Google Cloud Console）**: 「API とサービス > 認証情報」でブラウザ用 API キーに **HTTP リファラー制限**（本番ドメインのみ）を設定済み。
- [ ] **App Check 登録および強制（Firebase Console）**: Firebase Console > App Check に reCAPTCHA Enterprise サイトキーを登録し、メトリクスで正当なリクエストの通過を確認後、**Cloud Firestore / Firebase Authentication** の強制（Enforcement）を有効化済み。保護対象フォーム送信時（`REGISTER` / `LOGIN` / `ADMIN_LOGIN`）に `ensureAppCheckAttestation` が検証を実行すること。
- [ ] **ローカル開発デバッグトークン手順**: ローカル開発時は `.env.local` に `VITE_APPCHECK_DEBUG_TOKEN=true` を設定し、ブラウザコンソールに出力されるデバッグトークンを Firebase Console の「デバッグ トークンを管理」に登録して動作確認すること。

---

## 3. アーカイブ注記（pre-v1.2 Cloud Functions 検証履歴）

> 2026-10-15 時点の旧 Cloud Functions / Blaze 前提構成に対する検証記録（`git` 履歴参照）は v1.2 の Spark 一本化に伴い履歴アーカイブとなりました。現行構成の運用・設計・セキュリティ詳細は [README.md](README.md)・[SPARK_PLAN.md](SPARK_PLAN.md)・[firestore_design.md](firestore_design.md)・[SECURITY.md](SECURITY.md) を参照してください。
