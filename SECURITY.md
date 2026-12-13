# Security Policy

## Supported Versions

現在セキュリティアップデートが提供されているバージョンの一覧です。

| Version | Supported          |
| ------- | ------------------ |
| 1.2.x   | :white_check_mark: |
| < 1.2   | :x:                |

## Reporting a Vulnerability

脆弱性やセキュリティ上の問題を発見された場合は、公開の Issue 等で報告せず、以下の手順でプライベートにご報告ください。

### 報告手順
1. **GitHub Security Advisories** の [Report a vulnerability] ボタンで詳細をお送りください。
2. 報告には以下の情報を含めていただけますようご協力をお願いします：
   - 影響を受けるバージョンやコンポーネント
   - 脆弱性の再現手順・概念実証（PoC）コード
   - 潜在的な影響（特権昇格、情報漏洩など）

### 対応の流れ
- **一次答答**: 報告を受信してから **おおむね48時間以内** に確認の連絡をいたします。
- **調査と修正**: 受理された報告については、状況の確認を行い、パッチの作成およびリリーススケジュールの調整を進めます。
- **公開**: 修正パッチがリリースされた後、適切なセキュリティアドバイザリを発行・公開します。

ご協力ありがとうございます。

## 公開リポジトリ運用・Firebase App Check セキュリティ設定

本リポジトリは公開リポジトリであるため、reCAPTCHA のシークレットキーや実環境の認証情報をリポジトリおよび `.env` に保持しません。ボット対策・不正リクエスト防止は **Firebase App Check（reCAPTCHA Enterprise プロバイダ）** に一本化しています。

> **アーキテクチャ補足**: v1.2 以降の標準本番構成は **Firebase Spark プラン（Cloud Functions 未使用・クライアントトランザクション + `firestore.rules` 強制）** です（`functions/` パッケージは削除され Spark に一本化されました）。

本番環境およびローカル開発環境を運用する際は、以下の手動コンソール設定を必ず実施してください：

1. **reCAPTCHA Enterprise Web キーの作成（本番ドメイン限定）**
   - Google Cloud Console（セキュリティ > reCAPTCHA Enterprise）でウェブサイト用キーを作成する。
   - 許可ドメインには**本番ドメインのみ**（例: `<your-project-id>.web.app`, `<your-project-id>.firebaseapp.com`, 独自ドメイン）を登録し、**`localhost` や `127.0.0.1` は絶対に追加しない**。
   - 発行された公開サイトキーのみを `VITE_RECAPTCHA_ENTERPRISE_SITE_KEY`（ローカルは `.env.local`、CI/CD は GitHub Actions の `vars` / `secrets`）に設定する。シークレットキーは取得・保持しない。
2. **Firebase Web API キーへの HTTP リファラー制限**
   - Google Cloud Console（API とサービス > 認証情報）で Firebase Web API キーを選択し、アプリケーションの制限に「HTTP リファラー（ウェブサイト）」を設定して本番ドメインのみを許可する。
3. **Firebase App Check の登録と強制（Enforcement）**
   - Firebase Console > App Check で対象 Web アプリに reCAPTCHA Enterprise サイトキーを登録する。
   - 本番公開後のメトリクス（検証済みリクエスト率）を確認したうえで、**Cloud Firestore / Firebase Authentication** の App Check 強制（Enforce）を有効化する。
4. **保護対象フォームと送信時アテステーション（`REGISTER` / `LOGIN` / `ADMIN_LOGIN`）**
   - 本番ビルド時（`VITE_RECAPTCHA_ENTERPRISE_SITE_KEY` が設定され `VITE_APPCHECK_DEBUG_TOKEN` が空の場合）は、`vite.config.ts` により `<head>` に `https://www.google.com/recaptcha/enterprise.js?render=<SITE_KEY>` を自動注入する。
   - プレイヤー新規エントリー（`SetupView` / `REGISTER`）、プレイヤー再開ログイン（`SetupView` / `LOGIN`）、管理者ログイン（`AdminAuthGate` / `ADMIN_LOGIN`）の各フォーム送信時に `ensureAppCheckAttestation` を呼び出し、Firebase App Check トークンおよびアクション別 reCAPTCHA Enterprise 実行（`grecaptcha.enterprise.ready` / `execute`）を検証してから Firebase Auth リクエストを送信する。
5. **ローカル開発時のデバッグトークン運用**
   - ローカル開発（`localhost`）では本番サイトキーのドメイン許可に `localhost` を追加せず、`.env.local` に `VITE_APPCHECK_DEBUG_TOKEN=true` を設定して開発サーバーを起動する。
   - ブラウザのコンソールに出力される `App Check debug token` をコピーし、Firebase Console > App Check > アプリメニューの「デバッグ トークンを管理（Manage debug tokens）」に登録する（必要に応じて登録済みトークン文字列を `.env.local` の `VITE_APPCHECK_DEBUG_TOKEN` に固定設定する）。
   - `VITE_APPCHECK_DEBUG_TOKEN` は本番ビルドには絶対に含めない（本番ビルドでは `import.meta.env.DEV` ガードによりデバッグトークン初期化コード自体が除去される）。

## 自動セキュリティ検証（CI / GitHub Security）

- **GitHub CodeQL (Default Setup)**: `actions` および `javascript-typescript` に対して静的解析が有効化されています。
- **Dependabot**: `.github/dependabot.yml` により `npm` 依存および `github-actions` ワークフローの更新を毎週チェックし、通常バージョン更新にはクールダウン期間（`cooldown`）と関連アップデート集約（`groups`）を適用してサプライチェーンリスクと PR ノイズを抑えています（セキュリティアップデートは即時通知されます）。
- **二段依存脆弱性チェック & PR レビュー**: 共通検証ワークフロー（`.github/workflows/reusable-validate.yml`）経由で `.github/workflows/ci.yml` および `.github/workflows/release.yml` にて、本番依存監査（`npm audit --omit=dev`）に加えて全依存監査（`npm audit --audit-level=moderate`）を実行しています。また PR 時には `dependency-review-action` により新規の脆弱な依存混入を自動ブロックし、全ワークフローで GitHub Actions のフルコミット SHA ピン止めと `persist-credentials: false` を徹底しています。
- **週次定期セキュリティ監査**: `.github/workflows/security-audit.yml` により、コード変更がない期間も毎週自動で依存脆弱性監査（`npm audit --omit=dev` / `npm audit --audit-level=moderate`）、監査リグレッションテスト（`npm run test:audit`）、および Firestore セキュリティルールテスト（`npm run test:rules`）を実行します。
- **Hosting / 入力防御**: `firebase.json` にて HSTS・CSP に加え `Cross-Origin-Opener-Policy: same-origin`・`Cross-Origin-Resource-Policy: same-origin`・`X-Permitted-Cross-Domain-Policies: none` を強制し、管理画面のミッション JSON インポートには 512KB 上限検証を適用しています。
- **ルール・統合・E2E 検証**: `.github/workflows/ci.yml`（`.github/workflows/reusable-validate.yml`）にて Firestore セキュリティルールテスト（`npm run test:rules`）、エミュレータ結合テスト（`npm run test:integration`）、バンドル検証（`npm run test:bundle`）、およびモバイル E2E テスト（`npm run test:e2e:mobile`）を継続実行しています。
- **購読フェイルセーフ**: `permission-denied` 再試行には上限回数（`maxRetries = 5`）を設けており、期限切れの自己 `exposedLocations` スナップショットも端末側でベストエフォート削除します。

## Firestore データ境界と Spark プラン制約（PR 2 セキュリティ設計）

### コレクション境界分離
- **`admins/{uid}`**: クライアントからの `create` / `update` / `delete` は全面禁止（Admin SDK / Firebase Console で事前作成し、`role: 'admin'` かつ `password` 認証ユーザーのみ管理者とみなします）。
- **`admin_config/invite`**: 現在の招待コード `currentJoinCode` は管理者専用ドキュメントに隔離されており、一般参加者は読み取りできません。
- **`playerRegistrations/{uid}`**: 新規登録時の招待コード消費・参加受付チェック（`PRE_GAME` を含む全受付可能フェーズで `registrationOpen == true` を必須化）を不変レコードとして記録し、`users/{uid}` 作成と原子的に検証します。
- **`teamStates/{team}/players/{uid}`**: 最寄駅 (`lastStation`)・新幹線乗車記録 (`shinkansenStartTime`, `shinkansenSegmentCount`)・無敵カード残数 (`invincibleCards`) は同一チーム参加者と管理者のみ読み取り可能で、他チームからの参照を遮断しています。
- **`gameLogs/{logId}`**: 従来の `game_config/current.logs` 配列追記を廃止し、変更不可の監査ログコレクションとして分離しています。参加者による作成は状態遷移（`users/{uid}.lastLogId` または `game_config/current.lastLogId`）との原子的リンクを必須化しています。

### Spark プランにおけるクライアント実行制約と運用対策
Cloud Functions（Blaze プラン）を使用しない Spark 構成では、以下の処理がクライアント主導となる制約を前提にルールと運用で緩和しています：
1. **ミッション達成時 20% 無敵カード抽選 (`luckyReward`)**: `Math.random()` による抽選自体はクライアント実行となりますが、付与上限はルール上 1 回の新規ミッション達成につき `+1` 枚までに制限され、`game_config/current` のスコア加算および `gameLogs` 記録と原子的に検証されます。
2. **捕獲近接判定・GPS 座標提出**: 鬼・逃走者の近接距離判定および位置更新はクライアント端末の測位値に依存するため、本番運用時は **Firebase App Check 強制** による非公式クライアント遮断および運営ダッシュボードのログ監視・ペナルティ公開 (`penaltyRevealUntil`) で抑止します。
3. **オフライン時・待機復帰のタイマー実行**: クライアントのオフライン期間中はスナップショット露出や `WAITING -> ACTIVE` 自動復帰が停止するため、運営ダッシュボードからの強制公開・強制復帰操作で補完します。

