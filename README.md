# 会議室予約システム

本社の会議室5室の予約を、Google Apps Script（GAS）とGoogle スプレッドシートで管理するWebアプリです。

## 閲覧方法

1. Chromeで、<https://script.google.com/a/macros/vexum-ai.com/s/AKfycbxIGf2J_pM4-qY_URBgImGPYkLpKMsRn_fUG9BchXPJ/dev>を開きます。Googleアカウントの選択が表示されたら、アクセス権のあるアカウントを使用します。
2. 一覧上部で表示日を選びます。同じ日付の一覧を再取得するには「更新」を押します。
3. 予約の「詳細」から内容やキャンセル履歴を確認できます。予約登録やキャンセルを行う場合は、画面で利用者を選択します。


## 実装内容

| 構成 | 役割 |
| --- | --- |
| [`index.html`](./index.html) | 日別の予約一覧、登録フォーム、予約詳細・キャンセルを1画面にまとめています。`google.script.run` でGASと通信します。 |
| [`Code.gs`](./Code.gs) | `doGet()` で画面を配信し、一覧取得・登録・本人キャンセル・管理者による代理キャンセル・履歴取得を処理します。登録時は予約の重複と1人1日3件の上限を確認します。更新は `LockService` で排他制御し、キャンセル時は状態変更と履歴保存を一括で行います。 |
| Google スプレッドシート | `rooms`、`users`、`reservations`、`cancellations` の4タブにデータを保存します。接続先は `Code.gs` の `BOOK` で指定します。 |

使用したスプレッドシート:<https://docs.google.com/spreadsheets/d/1M3owmlpBJPAqlCVK48FcPD-vjizcFBxl4SEE_ZvzyvY/edit?usp=sharing>

## 動作確認

- ローカル検証は、このディレクトリで `node test.cjs` を実行します。Chromeでの画面検証は [導入と検証.md](./導入と検証.md) を参照してください。
- 性能測定用の [予約100件](./test-data/reservations-100.tsv) と [テスト社員34名](./test-data/users-34.tsv) は検証用コピーに取り込み、Webアプリで **2027年1月12日** の一覧を表示します。「更新」から100件の表が描画されるまでをChromeのパフォーマンス記録で測定します。目標は3秒以内です。

<details>
<summary>データ定義と設計の詳細</summary>


## ファイル構成（HTML, スプレッドシート）

* index.html:ユーザーが閲覧する画面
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

現行の予約一覧をベースに、一覧・登録・詳細を1ページにまとめる案。初期表示では一覧を開き、「予約登録」ボタンや各行の「詳細」ボタンから必要なフォームや情報を表示する。

| 画面の位置 | 表示・入力する内容 | 操作とGASの呼び出し |
| --- | --- | --- |
| ヘッダー | 画面タイトル、表示日、利用者ID、「予約登録」ボタン | 日付を変えると `getReservations(date)` で一覧を取得する。利用者IDは登録時の予約者ID、キャンセル時の実行者IDとして使う。 |
| 予約一覧（F-1） | 会議室名、開始・終了時刻、予約者名、状態、「詳細」ボタン | 会議室ごとに開始時刻順で表示する。キャンセル済・自動キャンセル済の行には取り消し線を付ける。 |
| 予約登録フォーム（F-2） | 会議室、開始日時、終了日時、予約者ID、「登録」ボタン | 会議室の選択肢は `rooms` のIDと名称を使い、`createReservation(input)` で登録する。成功時は予約IDを表示する。 |
| 予約詳細・履歴（F-5） | 選択した予約の内容と状態。キャンセル済みの場合は、記録された実行者・日時・理由 | `getReservationDetail(reservationId)` で取得する。本人キャンセルの理由が空欄なら「（理由の記載なし）」と表示する。 |
| 予約詳細内のキャンセル操作（F-3・F-4） | 本人用と代理用の操作を分け、理由欄に「任意」または「必須」を明示する | 本人は `cancelOwnReservation(...)`、管理者は `cancelReservationAsAdmin(...)` を呼び出す。権限、期限、予約状態、理由の最終判定はGAS側で行う。 |

- `<head>` には文字コード、ビューポート、ページタイトル、既存の表や状態表示をベースにしたスタイルを置く。`<body>` には上記の画面と、読み込み中・操作結果を伝える表示領域を置く。
- `<script>` で日付変更やフォーム送信を受け、`google.script.run` の応答で表示を更新する。一覧の取得が成功して0件だった場合に「この日に予約されている会議室はありません。」を表示する。
- 登録・キャンセルの成功後は表示日を維持して一覧を再取得し、開いている予約詳細も更新する。エラー時は入力を保持し、GASが返した要件上のメッセージを表示する。

## GASのフローチャート

画面とGASの呼び出し関係を示します。内部処理の図にある補助関数名は設計時の名称です。

### 画面から各機能への呼び出し

`doGet()` が `index.html` を表示し、画面から `google.script.run` で各機能の公開関数を呼び出す。

```mermaid
flowchart TD
    openPage["doGet()"] --> page["index.html"]
    page -->|F-1 一覧| list["getReservations(date)"]
    page -->|F-2 登録| create["createReservation(input)"]
    page -->|F-3 本人キャンセル| cancel["cancelOwnReservation(reservationId, actorId, reason)"]
    page -->|F-4 代理キャンセル| proxy["cancelReservationAsAdmin(reservationId, actorId, reason)"]
    page -->|F-5 詳細・履歴| detail["getReservationDetail(reservationId)"]
```

### 一覧・登録・本人キャンセル・履歴の関数フロー

```mermaid
flowchart TD
    list["getReservations(date)"] --> listRows["readReservationsForDate_(date)"]
    listRows --> listView["buildReservationList_(rows)"]

    create["createReservation(input)"] --> checkCreate["validateRegistration_(input)"]
    checkCreate -->|検証成功| insert["insertReservation_(input)"]

    cancel["cancelOwnReservation(reservationId, actorId, reason)"] --> checkOwner["validateOwnCancellation_(reservationId, actorId)"]
    checkOwner -->|検証成功| commit["commitCancellation_(reservation, actorId, reason, false)"]

    detail["getReservationDetail(reservationId)"] --> find["findReservationById_(reservationId)"]
    find -->|対象あり| history["readCancellationHistory_(reservation)"]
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
        check["validateProxyCancellation_(reservation, actorId, reason)"]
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
2. `validateProxyCancellation_()` は `findUserById_()` で実行者IDを数値として照合し、`ADMIN` 権限 → 理由の有無 → 理由が200文字以内 → 状態が `BOOKED` の順に確認する。理由は前後の空白を除去してから判定する。エラー文言は要件定義書 §9 に合わせる。
3. `commitCancellation_()` は予約を `CANCELED` に更新し、`cancellations` に予約ID・実行者ID・実行日時・理由・代理区分を記録する。状態更新と履歴保存の両方が完了してから成功を返す。

</details>
