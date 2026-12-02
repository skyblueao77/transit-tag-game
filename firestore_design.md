# Firebase 設計 & デプロイガイド

## 1. Firestore データ構造設計（ゼロトラスト & Sparkプラン対応）

すべてのコレクションは `firestore.rules` により最小権限・セッション整合性・トランザクション整合性が強制されています。

### `users/{uid}`（プレイヤー公開プロフィール・基本状態）
- `id` (string): Firebase Auth UID
- `name` (string): 表示名（UTF-8 80バイト以下）
- `team` (string): `"A"` | `"B"`
- `role` (string): `"ONI"` | `"RUNNER"`
- `color` (string): ヘックスカラーコード
- `score` (number): 個人スコア
- `status` (string): `"ACTIVE"` | `"WAITING"` | `"EMERGENCY"` | `"RETIRED"` | `"CAPTURED"`
- `gameSessionId` (string): 参加中のゲームセッションID
- `protectionZone` (string): `"NONE"` | `"GREEN_CAR"` | `"SAFE_ZONE"`
- `invincibleUntil` / `waitingUntil` / `penaltyRevealUntil` / `lastCompletionId` / `lastLogId`

### `teamStates/{team}/players/{uid}`（チーム内秘匿状態・他チーム非公開）
- 同一チーム参加者（`team == "A"` または `"B"`）および管理者のみ読み取り可能（他チームからは読み取り不可）。
- `id` (string), `team` (`"A"` | `"B"`), `gameSessionId` (string)
- `lastStation` (string): 申告中の駅名・区間
- `shinkansenStartTime` (number | null), `shinkansenSegmentCount` (number), `invincibleCards` (number)

### `privateLocations/{uid}`（非公開リアルタイム位置情報）
- 本人（`request.auth.uid == uid`）のみ読み書き可能。管理者を含む他ユーザーからの直接参照は不可。
- `latitude` / `longitude` (number), `updatedAt` (timestamp), `expiresAt` (timestamp, +48h TTL推奨), `gameSessionId` (string)

### `exposedLocations/{uid}`（ゼロトラスト自己投影スナップショット）
- 全体開示・チーム別開示・定期公開・個別ペナルティ開示中に、プレイヤー端末が自身の座標を期限付きで投影するコレクション（`exposedLocations` は現在の公開対象・自己ドキュメントを中心にスコープ購読）。
- `latitude` / `longitude` (number), `revealScope` (`"GLOBAL"` | `"TEAM_A"` | `"TEAM_B"` | `"PENALTY"`), `expiresAt` (timestamp, TTL推奨), `gameSessionId` (string)
- 公開期限切れ後に端末から自分の古いスナップショットをベストエフォートでクリーンアップ可能。

### `emergencyLocationProjections/{uid}`（SOS緊急位置投影）
- `EMERGENCY` 状態のプレイヤー端末が管理者向けに自己投影（有効期限最大3分、`expiresAt` TTL設定推奨）。管理者のみ一覧・閲覧可能。
- `RETIRED` 等への状態遷移を伴うバッチ内でのみ本人による自己削除を許可。

### `game_config/current`（ゲーム全体設定・進行状態）
- `gameSessionId` (string), `gameStatus` (string), `day` (`1` | `2`)
- `teamAScore` / `teamBScore`, `teamARole` / `teamBRole`
- `victoryMode` (`"SURVIVAL"` | `"SCORE_SWAP"`), 各種動的ルールパラメータ（新幹線制限・待機時間・定期開示間隔/時間・捕獲待機時間・ペナルティ時間）
- `registrationOpen` (boolean), `broadcastMessage` / `broadcastTime`, `lastCaptureTargetId` / `lastCaptureEventId` / `lastLogId`
  （※ 招待コードは `admin_config/invite`、イベントログ履歴は `gameLogs/{logId}` に分離済み）

### `admin_config/invite`（管理者専用招待設定）
- 管理者のみ読み書き可能。`currentJoinCode` (string), `gameSessionId` (string), `updatedAt` (number) を保持。

### `joinCodes/{code}` & `playerRegistrations/{uid}`（招待コードゲート & 参加登録証跡）
- セッション初期化・リセット・コード再発行時にランダム英数字で生成される招待コード `joinCodes/{code}`（`gameSessionId`, `createdAt`）。
- 新規エントリー時、`firestore.rules` は `users/{uid}` / `teamStates/{team}/players/{uid}` / `playerRegistrations/{uid}` の同一バッチ書き込みを検証し、`joinCodes/{code}` 一致および参加受付状態（`registrationOpen == true`）を強制する（`create` のみ・変更不可）。

### `missions/{missionId}`, `missionCompletions/{completionId}`, `gameLogs/{logId}`
- `missions`: ミッション定義カタログ。
- `missionCompletions`: セッション単位の完了証跡（リプレイ攻撃・二重加点の防止用）。
- `gameLogs`: 変更不可（追記専用）の監査ログドキュメント。クライアント実行操作とトランザクション内で原子的にリンク検証される。

### `admins/{uid}`（管理者権限ドキュメント）
- ブラウザからの初回自己登録・自己昇格（旧 `system/admin_bootstrap`）はセキュリティルールで完全に廃止・禁止されています。
- 初回管理者は Firebase Console の Authentication と Firestore Database から `admins/{uid}`（`role: "admin"`, `createdAt`）を手動作成して登録します（メール/パスワード認証 `signInProvider == "password"` 必須）。

---

## 2. Firebase Hosting & Firestore デプロイ手順

### ステップ 1: Firebase プロジェクトの作成
1. [Firebase Console](https://console.firebase.google.com/) にアクセス。
2. 「プロジェクトを追加」をクリック（無料の Spark プランのまま利用可能）。
3. Authentication で「メール / パスワード」のみを有効化し、Firestore Database を作成（`asia-northeast1` 推奨）。

### ステップ 2: 依存インストールとビルド
```bash
npm ci
npm run build
```

### ステップ 3: ログインとデプロイ
プロジェクトローカルの `firebase-tools`（`npx firebase`）を利用できます。
```bash
npx firebase login
npx firebase use your-project-id
npx firebase deploy
```
※ `firebase.json` に従い `dist/` の Hosting（CSP・セキュリティヘッダー付き）および `firestore.rules` のみがデプロイされます（Cloud Functions は使用しません）。

---

## 3. 実運用のポイント
- **GPS スロットリングとバッテリー節約**: 30m 移動 / 60秒経過 / 5分生存心拍のみ `privateLocations` を更新し、駅サジェスト解析も 15m/450ms デバウンスを行うことで通信回数・バッテリー消費を抑えています。
- **ブラウザ互換性**: `Page Visibility API`・`Wake Lock API`・オフラインキャッシュ（PWA、`stations.json` コンパクト v2 ランタイムキャッシュ）により電車移動中も安定稼働します。
