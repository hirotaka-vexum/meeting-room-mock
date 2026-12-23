# meeting-room-mock

## ファイル構成（HTML, スプレッドシート）

* index.html:ユーザーが閲覧する画面
* api/reservations.mjs:VercelからGASへのリクエストを中継する関数
* Code.gs:GASの公開関数、検証、スプレッドシートの読み書き
* appsscript.json:GASの実行環境、日本時間、Google Sheetsサービスの設定
* AI実践・開発/rooms:会議室情報
* AI実践・開発/users:利用者情報
* AI実践・開発/reservations:予約状況
* AI実践・開発/cancellations:キャンセル記録

### スプレッドシートの詳細

以下は、会議室予約システム要件定義書 v1.0 の §7 に基づく列定義。

#### `rooms`（会議室）

| 列 | カラム名 | 型 | 必須 | 説明 |
| --- | --- | --- | --- | --- |
| A | `id` | 数値 | ○ | 主キー |
| B | `name` | 文字列(50) | ○ | 会議室名 |
| C | `capacity` | 数値 | ○ | 定員 |
| D | `grace_minutes` | 数値 | ○ | 自動キャンセルまでの猶予時間（分）。一般会議室は15分、役員会議室は30分 |
| E | `is_active` | 真偽 | ○ | 使用可能かどうか。改装中は `false` |

テスト用として以下のように設定

id	name	capacity	grace_minutes	is_active
1	第１会議室	10	15	TRUE
2	第２会議室	10	15	TRUE
3	第３会議室	15	15	TRUE
4	第４会議室	30	15	TRUE
5	役員会議室	20	30	TRUE

#### `users`（社員）

| 列 | カラム名 | 型 | 必須 | 説明 |
| --- | --- | --- | --- | --- |
| A | `id` | 数値 | ○ | 主キー |
| B | `name` | 文字列(50) | ○ | 氏名 |
| C | `status` | 文字列(20) | ○ | `ACTIVE` / `LEAVE`（休職） / `RETIRED`（退職） |
| D | `role` | 文字列(20) | ○ | `MEMBER` / `ADMIN`（総務部管理者） |

#### `reservations`（予約）

| 列 | カラム名 | 型 | 必須 | 説明 |
| --- | --- | --- | --- | --- |
| A | `id` | 数値 | ○ | 主キー |
| B | `room_id` | 数値 | ○ | 外部キー → `rooms.id` |
| C | `start_at` | 日時 | ○ | 開始日時 |
| D | `end_at` | 日時 | ○ | 終了日時 |
| E | `user_id` | 数値 | ○ | 外部キー → `users.id`（予約者） |
| F | `status` | 文字列(20) | ○ | `BOOKED` / `IN_USE` / `USED` / `CANCELED` / `AUTO_CANCELED` |
| G | `created_at` | 日時 | ○ | 登録日時 |

#### `cancellations`（キャンセル記録）

| 列 | カラム名 | 型 | 必須 | 説明 |
| --- | --- | --- | --- | --- |
| A | `id` | 数値 | ○ | 主キー |
| B | `reservation_id` | 数値 | ○ | 外部キー → `reservations.id` |
| C | `canceled_by` | 数値 | ○ | 外部キー → `users.id`（実行者） |
| D | `canceled_at` | 日時 | ○ | 実行日時 |
| E | `is_proxy` | 真偽 | ○ | 代理キャンセルの場合は `true` |
| F | `reason` | 文字列(200) | △ | 代理キャンセルの場合は必須、本人キャンセルの場合は任意 |

## 実装する機能

1. 共通基盤
	会議室・社員・予約・キャンセル記録の4シートを使い、画面で指定した利用者IDからサーバー側で社員情報と権限を参照する。
2. 予約一覧
	日付を選択し、会議室ごとに開始時刻の昇順で表示する。5種類の状態に対応し、キャンセル済・自動キャンセル済は取り消し線付きにする。0件メッセージは該当日が0件の場合に表示し、表示件数の上限は設けない。
3. 予約登録
	会議室・開始日時・終了日時・予約者を指定して登録し、予約IDを返す。必須項目、時刻の前後関係、社員の ACTIVE 状態、重複、1人1日3件の上限を確認し、要件順で最初のエラーを1件返す。終了と開始が接する枠は登録可とし、キャンセル済・自動キャンセル済は重複判定から除外する。LockService で同時登録時の二重予約を防ぐ。
4. 本人キャンセル
	予約者本人が、開始24時間前までに「予約済」の予約をキャンセルできるようにする。理由は任意とし、操作履歴を保存して予約枠を即時開放する。
5. 管理者による代理キャンセル
	ADMIN が、開始24時間前を過ぎても「予約済」の予約を代理キャンセルできるようにする。理由は前後の空白を除いて1〜200文字。予約の存在 → 権限 → 理由の有無 → 文字数 → 予約状態の順に判定し、§9の文言を句点まで一致させる。状態更新とともに、実行者・実行日時・理由・代理区分を保存する。
6. キャンセル履歴
	予約詳細から、誰が・いつ・なぜキャンセルしたかを確認できるようにする。本人キャンセルで理由が空欄の場合は「（理由の記載なし）」と表示する。

## index.htmlの構成

現行の予約一覧をベースに、一覧・登録・詳細を1ページにまとめる。初期表示では一覧を開き、「予約登録」ボタンや各行の「詳細」ボタンから必要なフォームや情報を表示する。

| 画面の位置 | 表示・入力する内容 | 操作とGASの呼び出し |
| --- | --- | --- |
| ヘッダー | 画面タイトル、表示日、利用者ID、「予約登録」ボタン | 日付を変えると `listReservations(date)` で一覧を取得する。利用者IDは登録時の予約者ID、キャンセル時の実行者IDとして使う。 |
| 予約一覧（F-1） | 会議室名、開始・終了時刻、予約者名、状態、「詳細」ボタン | 会議室ごとに開始時刻順で表示する。キャンセル済・自動キャンセル済の行には取り消し線を付ける。 |
| 予約登録フォーム（F-2） | 会議室、開始日時、終了日時、予約者ID、「登録」ボタン | 会議室の選択肢は `rooms` のIDと名称を使い、`createReservation(input)` で登録する。成功時は予約IDを表示する。 |
| 予約詳細・履歴（F-5） | 選択した予約の内容と状態。キャンセル済みの場合は、記録された実行者・日時・理由 | `getReservationDetail(reservationId)` で取得する。本人キャンセルの理由が空欄なら「（理由の記載なし）」と表示する。 |
| 予約詳細内のキャンセル操作（F-3・F-4） | 本人用と代理用の操作を分け、理由欄に「任意」または「必須」を明示する | 本人は `cancelOwnReservation(...)`、管理者は `cancelReservationAsAdmin(...)` を呼び出す。権限、期限、予約状態、理由の最終判定はGAS側で行う。 |

- `<head>` には文字コード、ビューポート、ページタイトル、既存の表や状態表示をベースにしたスタイルを置く。`<body>` には上記の画面と、読み込み中・操作結果を伝える表示領域を置く。
- `<script>` で日付変更やフォーム送信を受け、同一オリジンの `/api/reservations` 経由でGASを呼び出す。一覧の取得が成功して0件だった場合に「この日に予約されている会議室はありません。」を表示する。
- 登録・キャンセルの成功後は表示日を維持して一覧を再取得し、開いている予約詳細も更新する。エラー時は入力を保持し、GASが返した要件上のメッセージを表示する。

## GASのフローチャート

GASで実装した関数の概要。各ボックスは関数または画面を表し、矢印は呼び出し・処理の順序を示す。データベースや読み込み済みデータの引数は図中で省略する。

### 画面から各機能への呼び出し

Vercelが `index.html` を表示する。画面から `/api/reservations` にPOSTし、Vercelのサーバー処理を経由してGASの `doPost()` が各機能を呼び出す。

```mermaid
flowchart TD
    page["Vercel index.html"] --> api["fetch(request) /api/reservations"]
    api -->|接続キー付きPOST| gas["doPost(e)"]
    gas -->|F-1 一覧| list["listReservations(date)"]
    gas -->|F-2 登録| create["createReservation(input)"]
    gas -->|F-3 本人キャンセル| cancel["cancelOwnReservation(reservationId, actorId, reason)"]
    gas -->|F-4 代理キャンセル| proxy["cancelReservationAsAdmin(reservationId, actorId, reason)"]
    gas -->|F-5 詳細・履歴| detail["getReservationDetail(reservationId)"]
```

### 一覧・登録・本人キャンセル・履歴の関数フロー

```mermaid
flowchart TD
    list["listReservations(date)"] --> listRows["readReservationsForDate_(date)"]
    listRows --> listView["buildReservationList_(rows)"]

    create["createReservation(input)"] --> checkCreate["validateRegistration_(input)"]
    checkCreate -->|検証成功| insert["insertReservation_(input)"]

    cancel["cancelOwnReservation(reservationId, actorId, reason)"] --> findOwn["findReservationById_(reservationId)"]
    findOwn --> checkOwner["validateOwnCancellation_(reservation, actorId, reason, now)"]
    checkOwner -->|検証成功| commit["commitCancellation_(reservation, actorId, reason, false)"]

    detail["getReservationDetail(reservationId)"] --> find["findReservationById_(reservationId)"]
    find -->|キャンセル済みの場合| history["readCancellationHistory_(reservation)"]
```

- `buildReservationList_()` は会議室名・予約者名と5種類の状態を返し、会議室ごとの開始時刻順に並べる。取り消し線と0件メッセージは画面側で切り替える。
- `validateRegistration_()` は B-1〜B-6 に沿って最初の違反を返す。`insertReservation_()` は採番した予約IDを返す。
- `validateOwnCancellation_()` は対象が本人の `BOOKED` の予約で、開始24時間前までであることを確認する。理由は任意とする。
- `readCancellationHistory_()` はキャンセル記録と実行者名を取得する。本人キャンセルの理由が空欄なら「（理由の記載なし）」を表示する。
- 登録とキャンセルは共通の `withReservationLock_()` を使い、`LockService` のロック内で最新状態の確認から書き込みまでを行う。

### F-4 管理者による代理キャンセルの関数フロー

```mermaid
flowchart TD
    request["cancelReservationAsAdmin(reservationId, actorId, reason)"]

    subgraph locked["withReservationLock_() の処理範囲"]
        find["findReservationById_(reservationId)"]
        check["validateProxyCancellation_(reservation, actor, reason)"]
        commit["commitCancellation_(reservation, actorId, trimmedReason, true)"]
        find -->|対象あり| check
        check -->|検証成功| commit
    end

    request --> find
    find -->|ID未指定・対象なし| invalid(["対象の予約が見つかりません。"])
    check -->|検証エラー| error(["§9の最初のエラーを返す"])
    commit -->|保存成功| success(["キャンセルしました。"])
```

1. `findReservationById_()` は予約IDを数値として照合する。対象がなければ、実行者や理由の検証に進まず結果を返す。
2. `findUserById_()` で実行者IDを数値として照合する。`validateProxyCancellation_()` は `ADMIN` 権限 → 理由の有無 → 理由が200文字以内 → 状態が `BOOKED` の順に確認する。理由は前後の空白を除去してから判定する。エラー文言は要件定義書 §9 に合わせる。
3. `commitCancellation_()` は予約を `CANCELED` に更新し、`cancellations` に予約ID・実行者ID・実行日時・理由・代理区分を記録する。状態更新と履歴保存の両方が完了してから成功を返す。

## GAS・Vercelへの配置と検証

1. 共有スプレッドシート「AI実践・開発」の Apps Script プロジェクトの `Code.gs` を本リポジトリの最新版に更新する。`appsscript.json` の設定で Google Sheets の拡張サービス（`Sheets`、v4）を有効にする。
2. 接続先は `Code.gs` の `DEFAULT_SPREADSHEET_ID`。検証用コピーを使用する場合はスクリプトプロパティ `SPREADSHEET_ID` にコピーのIDを設定する。スプレッドシートとスクリプトのタイムゾーンは `Asia/Tokyo` とする。
3. GASのプロジェクト設定にスクリプトプロパティ `GAS_API_TOKEN` を追加し、32文字以上のランダムな接続キーを設定する。接続キーはローカルのターミナルで `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` を実行すると生成できる。ウェブアプリを「自分」として実行し、VercelのサーバーがGoogleへのログインなしでPOSTできるアクセス設定（全員）でデプロイする。Google側の実行権限を承認し、発行された `/exec` で終わるURLを控える。
4. Vercelのプロジェクト設定（Settings → Environment Variables）に以下の2項目を追加する。featureブランチの動作確認にはPreview環境で設定する。

   | 環境変数 | 設定値 |
   | --- | --- |
   | `GAS_WEB_APP_URL` | GASウェブアプリの `/exec` URL |
   | `GAS_API_TOKEN` | 手順3でGASに設定した接続キーと同じ値 |

5. featureブランチの更新をVercelに反映し、環境変数設定後のPreviewデプロイを開く。接続キーはVercelのサーバーとGASのプロパティに保存する。要件の社内利用条件に合わせて、Vercelのアクセス制限を設定する。
6. VercelのURLで画面を開く。初期データの一覧確認には2026-10-05などの予約日を選択する。登録・本人キャンセルの検証には将来日時の予約を作成する。

GASのURLはVercelから呼び出す処理の接続先として使用する。GASの `/exec` URLをブラウザで開くと、Vercelの画面からアクセスするよう案内が表示される。

ローカルの回帰検証はリポジトリ内で `node --test tests/reservations.test.cjs` を実行する。テスト用のシート・時計・ロックを使って公開関数を呼び出すため、共有シートのデータを更新せずに、時間帯の境界、1日3件の上限、24時間の境界、代理キャンセルの判定順と文言、履歴保存を検証できる。

### 実装上の判断・未決事項

- 予約一覧とB-6の1日3件の上限は、予約の開始日を基準とする。件数にはキャンセル済みも含めて数え、B-5によるキャンセル済みの除外は重複判定に適用する。上限の数え方について運用側の確認が残る。
- 代理キャンセルの判定とエラー文言は §9 の順序に従い、実行者の権限判定には `ADMIN` を使用する。管理者自身の予約を代理扱いできるかは要件の確認事項とする。
- 入退室記録を取得する機能、利用率レポート、参加者の登録などは今回のF-1〜F-5に対応するデータ定義・スコープに含まれていない。既存の自動キャンセル済みの状態は一覧・詳細で表示し、保存されたキャンセル記録があれば詳細に表示する。
- キャンセルの状態更新と履歴追記は Google Apps Script の Google Sheets 拡張サービスを通じた [一括更新](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/batchUpdate) で確定する。予約の登録・キャンセルは共通のスクリプトロックで直列化する。
