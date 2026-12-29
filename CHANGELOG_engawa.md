<!--
## x.x.x (unreleased)

### General
- 

### Client
- 

### Server
- 

### Misc
- 
-->

## x.x.x (unreleased)

### General
- 

### Client
- 

### Server
- Security: SQLでのノート検索で、`searchableBy: 'reacted'`（リアクションした人のみ検索可）のノートを、リアクションしていないログインユーザーも検索できていた問題を修正 (GHSA-7xxp-6fhx-9pmm)
	- あわせて、ログイン時の検索で `note_reaction` を全件読む重いクエリになり、データベースに負荷がかかる問題を修正しました
- Security: 全文検索にElasticsearchを使う構成で、「フォロワー」だけが検索できるノート（`searchableBy: 'followers'`）を、投稿者にフォローされている人が検索できていた問題を修正 (GHSA-874f-6vj4-g3v7)
	- あわせて、「リアクションした人」だけが検索できるノートを投稿者もリアクションした人も検索できなかった問題、ログインしていないと検索の条件が正しく作られなかった問題、フォローが1000人を超えると一部の「フォロワー」のノートを検索できなかった問題を修正しました
- Fix: RedisやPostgreSQLが接続したまま応答しないとき、`/healthz` も応答しなくなることがある問題を修正（2秒で打ち切り、503を返します）
- Fix: ノートのピン留めを外した直後の応答に、外したノートが残ることがある問題を修正
- Fix: ロールの割り当て・解除で、ロールの最終使用日時の更新に失敗したときのエラーが処理されていなかった問題を修正
- Fix: URLからのドライブへのアップロード（`drive/files/upload-from-url`）で、取得などに失敗したときのエラーが処理されていなかった問題を修正（ログに記録します）

### Misc
- Rustバックエンド移行（RUST-05）の基盤を `packages/backend-rs/` に追加（既存のNode.jsバックエンドは変更なし）
  - 最小サーバー（`POST /api/ping`・`GET /healthz`）、PostgreSQL（SQLx）/Redis接続、既存設定スキーマの読み取り、構造化ログ、SIGTERMによるgraceful shutdown
  - ライブラリ選定ADR（`docs/adr/0009-rust-05-library-selection.md`）
  - Cargoパッケージ `engawa-backend`、`rust-toolchain.toml`（Rust 1.100.0）、`Cargo.lock`、`cargo-deny`、`.github/workflows/rust-backend.yml`

## 2.0.1

### General
- 

### Client
- 

### Server
- Enhance: プロセス間で受け渡す内部イベント（ロール・Webhook・アンテナ・アバターデコレーション・サーバー設定の変更）を、エンティティ全体ではなくIDなどだけを渡す形式にしました
	- サーバー設定の変更のイベントに、SMTPのパスワードやオブジェクトストレージの秘密鍵などが含まれなくなりました
- Enhance: Redisのキャッシュの保存形式を、キャッシュごとに保存する項目を決めた形式（`kvcache:v2:*`、`singlecache:v2:*`）に切り替えました
	- プロフィールのキャッシュに、パスワードのハッシュ・二段階認証の秘密・メールアドレスなどを保存しなくなりました
	- ユーザーの鍵ペアをRedisにキャッシュせず、各プロセスのメモリだけにキャッシュするようになりました（秘密鍵をRedisに置かないため）
- Enhance: ジョブに登録する内容を、次の形式に切り替えました
	- 受信（`inbox`）: 署名の検証に使う値だけを持ちます
	- Webhookの送信: 送信先とシークレットを持たず、送信時にデータベースから読みます。送信までの間にWebhookが削除・無効化されたときは送りません（テスト送信を除く）
	- アンテナのインポート: ファイルの中身ではなくファイルのIDを持ち、処理時にファイルを読みます
- **更新時の注意**（上の3項目）: 2.0.0（内部イベント・キャッシュ・ジョブの新しい形式を読める版）を、すべてのプロセスで動かしてから更新してください。2.0.0より前の版のプロセスが残っていると、新しい形式のイベントやジョブを処理できません。また、この版から前へ戻すときは、2.0.0より前へは戻さないでください
- Fix: 利用者の多いサーバーで、20分ごとのチャートの保存のたびに、数十秒〜数分のあいだすべてのAPIの応答が止まる問題を修正しました
	- 保存までに積まれた件数の2乗の時間がかかっていた集計を、件数に比例する時間で終わるようにしました。停止時の保存が間に合わずにチャートのデータが失われることもなくなります

### Misc
- 

## 2.0.0

### General
- Security: イベントのURL・チケットURLに `javascript:` などのURLを指定すると、クリックした人のブラウザーでスクリプトが実行される問題を修正 (GHSA-whj5-86xj-r694)

### Client
- Fix: 削除予定のあるノートを編集するとき、投稿フォームに削除予定が引き継がれない問題を修正
- Fix: 既定の公開範囲（または記憶した公開範囲）が「指名」のときにリノートすると、公開範囲が「指名」のリノートが作られてしまう問題を修正
	- リノートを送らずに、公開範囲を変えるか引用するよう案内するようになりました。公開範囲を自動で広げることはしません

### Server
- Security: イベント検索（`notes/events/search`）の `filters` に負荷の高い正規表現を渡して、データベースに負荷をかけられる問題を修正 (GHSA-8r7x-c3c9-hgmc)
	- `filters` の値は正規表現ではなく、大文字小文字を区別しない部分一致として扱うようになりました
	- このAPIにレート制限（1分あたり60回）と、`filters` の件数・長さの上限を追加しました
- Security: セキュリティの修正 (GHSA-rqj9-44cm-xxfv)
- Feat: 起動時に設定ファイルの誤りや非推奨キーを警告するようになりました。ビルド後は `pnpm check:config` で事前に検証できます (#354)
- Fix: ノートの削除予定を延期・解除しても、元の時刻に削除されてしまう問題を修正
	- 削除するかどうかを、実行の時点でデータベースの削除予定時刻から判断するようになりました
	- 編集のときに削除予定を指定しなかったノートは、削除予定が解除された状態になり、削除されません（これまでは、編集前の時刻に削除されていました）
	- **更新時の注意**: 更新前の版のキュープロセスが残っていると、この修正が効きません。ローリング更新は避け、キュープロセスをすべて停止してから新しい版を起動してください
- Fix: ノートの自動削除で、削除がリモートのサーバーに配送されず、返信数・チャート・検索索引も更新されない問題を修正
	- 自動削除はユーザーごとのジョブ（`autoDeleteUserNotes`）に分けて実行するようになりました
- Fix: 削除予定のあるノートを作成すると、削除ジョブが二重に登録される問題を修正
- Fix: 予約投稿が、ジョブの再実行などで二重に投稿されることがある問題を修正
	- ノートの作成と「投稿済み」の記録を同じトランザクションで確定し、1つの予約から作成されるノートを1つだけにしました。投稿後にノートを削除しても、再び投稿されることはありません
	- **更新時の注意**: 更新前の版のキュープロセスが残っていると、この修正が効きません。ローリング更新は避け、キュープロセスをすべて停止してから新しい版を起動してください
	- **切り戻すときの注意**: 更新前の版へ戻す前に、キュープロセスを停止し、`DELETE FROM note_draft WHERE "postedAt" IS NOT NULL;` で投稿済みの予約を片付けてください。残っていると、更新前の版が同じ予約から再び投稿します
- Fix: リアクションのバッファリングを無効にしたとき、すべてのプロセスが同時にバッファの反映を行い、リアクション数が欠けることがある問題を修正
	- バッファの反映は、定期ジョブ（毎日0時）だけが行うようになりました。バッファリングを無効にした後に残ったリアクションも、このジョブで反映されます
	- バッファリングを無効にしてから次の定期ジョブまでの間は、バッファに残ったリアクションの数が表示に含まれません
- Fix: リアクションのバッファをデータベースへ反映するとき、リアクション数が失われたり、別のリアクションの数で上書きされたりする問題を修正
	- 反映中に届いたリアクションや、データベースの更新に失敗したリアクションが失われなくなりました。途中で停止しても、次の実行で一度だけ反映されます
	- `redisForReactions` の `prefix` を `redis` と別の値にしていると、バッファがまったく反映されない問題を修正
	- **更新時の注意**: この版は、bakeを定期ジョブだけが行う版（上記）をすべてのプロセスに配布した後で適用してください。適用するときはキュープロセスをすべて停止し、実行中のbakeが終わってから新しい版を起動してください
	- **切り戻すときの注意**: キュープロセスを止めてから `pnpm --filter backend cli bake-reactions` を実行し、反映中のバッファを空にしてから旧版を起動してください
- Fix: 予約投稿やAPIからの投稿で、検索を許可する範囲（`searchableBy`）の指定が無視され、常に「公開」になっていた問題を修正
- Fix: 予約投稿の一時的な失敗で再試行せず、そのまま失敗扱いになっていた問題を修正
- Fix: 公開範囲が「指名」の（引用でない）Renoteを作成できてしまい、削除するときに配送でエラーになる問題を修正
	- 公開範囲が「指名」のRenoteは作成できなくなりました。`notes/create` は `CANNOT_PURE_RENOTE_WITH_SPECIFIED_VISIBILITY` エラーを返します。本文・ファイル・投票のある引用Renoteは、これまでどおり「指名」で作成できます
	- 他のサーバーから届いた、公開範囲が「指名」のRenote（Announce）は取り込まずにスキップします
	- 失敗したときは間隔をあけて最大5回まで再試行し、再試行しても成功しない場合だけ失敗を通知するようになりました。返信先が削除されたなど、再試行しても成功しない場合はすぐに通知します
- Enhance: 予約投稿のジョブが失われても、予約時刻を過ぎて投稿されていない予約を5分ごとに確認して投稿するようになりました（1つの予約につき3回まで）
- Enhance: 予約投稿の変更・取り消しで、キュー内のジョブを全件探索しないようにしました
- Enhance: 削除予定のジョブが失われても、削除予定時刻を過ぎたノートを5分ごとに確認して削除するようになりました
- Enhance: コントロールパネルのジョブキューに、ノートの予約削除（`scheduledNoteDelete`）を表示するようになりました
	- `admin/queue/*` の `queue` に `scheduledNoteDelete` を指定できます
- Enhance: プロセス間で受け渡す内部イベントを、次の版でIDだけを渡す形式に切り替えるための準備をしました
	- この版のプロセスは、新旧どちらの形式のイベントも処理できます。次の版へ更新した後に切り戻すときは、この版より前へは戻さないでください
- Enhance: Redisのキャッシュを更新・削除するとき、次の版の形式（`kvcache:v2:*`、`singlecache:v2:*`）のキーも削除するようにしました
	- キャッシュの保存形式を切り替える準備です。この版より前へ戻すと、次の版で保存形式を切り替えた後にキャッシュが古いまま残るので、戻さないでください
- Fix: 複数のプロセスで動かしているとき、ミュート・ブロック・Renoteミュート・フォロー解除・プッシュ通知の購読・カスタム絵文字などの変更が、ほかのプロセスに最大で数分反映されないことがある問題を修正
	- キャッシュを更新・削除すると、ほかのプロセスのメモリ上のキャッシュも消えるようになりました
	- Redisとの接続が切れてつなぎ直したときは、切れている間の変更を受け取れていないので、メモリ上のキャッシュを捨てるようにしました
- Fix: ユーザーリストのメンバーを追加・削除しても、Redisのキャッシュが更新されず、ほかのプロセスでは古いメンバーのまま扱われることがある問題を修正
- Fix: プロフィールの設定画面以外（パスワードの変更、二段階認証の設定、メールアドレスの確認、実績の獲得、管理者による操作など）でプロフィールを変更したとき、キャッシュが更新されない問題を修正
- Fix: ノートを削除しても、Renote先のRenote数と投稿者のノート数が減らない問題を修正
- Enhance: 非正規化されたカウンタ（ノートの返信数・Renote数・クリップ数、ローカルユーザーのノート数・フォロー数・フォロワー数）を確認・修復するコマンドを追加
	- `pnpm --filter backend cli check-counters` でずれを確認し（ずれがあると終了コード1）、`pnpm --filter backend cli repair-counters` で数え直して修復します。カウンタ名を指定すると、そのカウンタだけを対象にします
	- これまでの不具合でずれた値は、更新後に `repair-counters` を実行すると直ります
	- ノートの返信数・Renote数とローカルユーザーのノート数は、書き込み中でも修復できます（修復は行ロックを取ってから数え直します）。確認は書き込み中の一時的なずれも報告するので、修復の後にもう一度確認してください
	- クリップ数・フォロー数・フォロワー数の修復は通常のカウンタの更新と同期しないので、フォロー・クリップの書き込み中は、修復後もカウンタがずれることがあり、確認の結果も確定しません。確実に直すには、書き込みを止め、実行中の処理が終わってから修復し、もう一度確認してください
	- 標準出力にはレポート（JSON Lines）だけを出し、ログは標準エラー出力へ出します
- Fix: ノートの作成・編集・削除の直後にプロセスが停止すると、配送・タイムライン・通知・チャート・検索索引などの後処理が失われる問題を修正
	- 後処理をデータベース（`note_outbox`）に記録してから実行するようになりました。停止や失敗で残った後処理は、定期ジョブ（`sweepNoteOutbox`、毎分）が処理します。途中で止まった場合は、終わっていない後処理だけを実行します
	- 失敗した後処理は、間隔をあけて最大5回まで再試行します
	- ノートのチャート（ノート数・ユーザーごとのノート数・連合サーバー・アクティブユーザー）は、後処理のたびに保存を予約し、データベースへ保存されてから後処理を完了とするようになりました（これまでは最大20分ぶんをメモリに溜めていました）。連合サーバーのノート数も、まとめずにすぐ加算します
	- **切り戻すときの注意**: この版より前へ戻す前に、serverプロセスとキュープロセスをすべて止めてから（予約投稿・予約削除・受信の処理もノートを書き込むため）、`pnpm --filter backend cli drain-note-outbox` を実行し、残りが0になるまで繰り返してください（残っていると終了コード1）。残っている後処理は、前の版では実行されません
- Fix: プロセスが停止すると、未読の通知・チャットのイベントとPush通知、ログインの通知・記録・メールが失われることがある問題を修正
	- 通知を作ってから2秒後（チャットは3秒後）に未読かどうかを確かめる処理と、ログインの後の通知・メールを、プロセス内のタイマーではなくジョブ（`unreadNotification`・`unreadChatMessage`・`signinNotification`）で実行するようになりました
	- ログインの履歴は、応答を返す前に記録するようになりました
	- 未読のイベントは、送る時点で通知・メッセージを読み直します。その間に削除されたノートの通知や、削除されたメッセージは送りません
	- **更新時の注意**: 更新前の版のキュープロセスが残っていると、新しいジョブを処理できずに失敗させます。これらのジョブは再試行しないため、その間の未読の通知・ログインの通知は失われます。キュープロセスをすべて停止し、新しい版のキュープロセスをserverと同時か、それより先に起動してください
- Enhance: 連合サーバーからの最終受信時刻と、応答なしによる自動停止の解除を、プロセスのメモリではなくRedisに集約し、定期ジョブ（`flushInstanceRequestReceived`、5分ごと）でデータベースへ書くようになりました
	- 集約している間に管理者が停止した連合サーバーは、受信があっても停止を解除しません
	- 最終受信時刻として、データベースへ書いた時刻ではなく、実際に受信した時刻を記録するようになりました
	- この版へ更新した後に前の版へ戻すと、Redisに集約されていた最大5分ぶんの受信時刻は書かれませんが、次の受信で回復します
- Enhance: ユーザー・ページ・サーバー情報を返すときに、データベースへの書き込みやリモートサーバーへの問い合わせをしないようにしました
	- ユーザーの移行先（`movedTo`）は、このサーバーに登録済みのユーザーだけを返します。未登録の移行先は、アカウントを受信・更新したときにジョブ（`resolveRemoteUser`）で取得して登録します
	- ページの旧形式の入力ブロックは、表示のたびに書き戻すのではなく、マイグレーションでまとめて変換し、保存するときに変換するようになりました
	- サーバー情報（`meta`の詳細）を返すときに、プロキシアカウントを作らないようにしました。まだ作られていなければ `proxyAccountName` は `null` になります
	- **更新時の注意**: 更新前の版のキュープロセスが残っていると、`resolveRemoteUser` ジョブを処理できずに失敗させます（再試行の後、移行先は次の受信で改めて登録されます）
- Fix: ログインしていないとき、ユーザーの一覧（`users/show` で複数指定した場合など）でピン留めしたノートが空になる問題を修正
- Enhance: ノートの返信を、返信の返信まで際限なく詳細に読み込まないようにしました。詳細（リアクション・返信先など）を含めるのは直接の返信までです
- Enhance: 起動時と `pnpm check:config` で、環境変数も検証するようになりました
	- `NODE_ENV` などの形式が決まっている変数に不正な値を渡すとエラー、`CP_*` フラグに `0` や `false` を渡すと（無効にならないため）警告、`CP_`・`CHERRYPICK_` で始まる未知の変数は警告になります。起動を止めるのは `CHERRYPICK_CONFIG_VALIDATION=error` のときだけです
	- 環境変数の一覧は、設定のJSONスキーマ（`packages/backend/config.schema.json`）の `$defs.environment` に載せました
	- 環境変数は起動時に一度だけ読むようになりました。起動後に変えても反映されません
- Enhance: APIのエラー応答の形をそろえました
	- `/api` 以下の2xx以外の応答は、すべて `{ "error": { "message", "code", "id", "kind" } }` の形になります。これまでは、JSONの構文の誤り・本文のサイズ超過・未知のパスへのPOSTなどでFastifyの既定の形が、GETを受け付けないエンドポイントへのGETやサインアップの一部の失敗では本文のない応答が返っていました
	- 新しいエラーコード: `INVALID_REQUEST`（400）、`METHOD_NOT_ALLOWED`（405）、`PAYLOAD_TOO_LARGE`（413）、`UNSUPPORTED_MEDIA_TYPE`（415）。未知のパスは、メソッドにかかわらず `UNKNOWN_API_ENDPOINT`（404）を返します
	- パスワードや二段階認証のコードの誤り、存在しないユーザー・サーバー・絵文字・ノートの指定などで、500（`INTERNAL_ERROR`）ではなく、それぞれのエラー（`INCORRECT_PASSWORD`、`TWO_FACTOR_AUTHENTICATION_FAILED`、`NO_SUCH_USER` など）を返すようになりました
	- 翻訳（`notes/translate`・`notes/polls/translate`・`users/translate`）で翻訳サービスの設定が足りないとき、HTTP 200で本文が `204` になっていたのを、`UNAVAILABLE` または `NO_TRANSLATE_SERVICE` のエラーにしました
	- `notes/update` の応答（`updatedNote`）をAPIの定義に加えました。`users/groups/invitations/accept`・`reject` は値を返さなくなりました（204）
	- `i` に文字列以外を渡すと応答が返らなかった問題を修正（400 `INVALID_PARAM`）
	- サインイン（`signin-flow`・`signin-with-passkey`）のエラーは、これまでの `id` に加えて `message`・`code`・`kind` も返すようになりました
	- `users/translate` の `NO_SUCH_DESCRIPTION` のidが `notes/translate` の `NO_SUCH_NOTE` と重複していたので、新しいidにしました。`notes/drafts/update` のエラーコード `CANNOT_REPLY_TO_SPECIFIED_NOTE_WITH_EXTENDED_VISIBILITY` を、同じidを使う `notes/create` と同じ `CANNOT_REPLY_TO_SPECIFIED_VISIBILITY_NOTE_WITH_EXTENDED_VISIBILITY` にしました
- Enhance: APIの仕様（OpenAPI、`/api.json`）を、実際の応答と一致させました
	- エラー応答を、実際に返すHTTPステータスごとに記載するようになりました（これまでは、権限のエラーなども400の例に含めていました）。認証の失敗（`AUTHENTICATION_FAILED`）は401、権限・ロールのエラーは403、413・415も記載します
	- 実際には返さない418（`I_AM_AI`）を削除しました
	- GETで呼べるエンドポイントは、引数をクエリ文字列（`parameters`）として記載するようになりました
	- エラーオブジェクトのスキーマに `kind` と `info` を加えました
	- リポジトリに `packages/backend/api.json` をコミットし、エンドポイントの定義と一致しているかをCIで確認するようにしました（更新は `pnpm --filter backend update-api-json`）
- Fix: Playのトークンで権限のないエンドポイントを呼んだとき、`PERMISSION_DENIED` が400で返っていたのを、アプリのトークンと同じ403にしました
- Fix: ノートを作成した直後に削除すると、Renote先のRenote数・返信先の返信数・投稿者のノート数が1多いまま残ることがある問題を修正
	- これらのカウンタは、ノートの作成・削除と同じトランザクションで更新するようになりました
- Fix: Renoteした後で「Botとして設定」を切り替えてから削除すると、Renote先のRenote数がずれる問題を修正
	- Renote数に数えたかどうかを、作成時にノートへ記録するようになりました（`note.renoteCounted`）。この版より前に作成したRenoteは、これまでどおり投稿者の現在の設定で判定します
- Fix: Renote数・返信数が上限（32767）に達しているノートで、Renote・返信を同時に削除するとカウンタがずれる問題と、上限を超える加算が失われる問題を修正
- Fix: Elasticsearchで、ノートの削除・編集・公開範囲の変更の後も、検索索引にノートが残ることがある問題を修正
	- 索引の更新はジョブ（`syncNoteIndex`）で行い、実行の時点のデータベースの状態を反映するようになりました。本文が空になったノート、公開範囲が「ホーム」「公開」以外になったノート、検索を許可していないユーザーのノートは、索引から削除されます
	- 修正前に索引へ入った削除済みのノートなどは、コントロールパネルから索引を作り直すと取り除かれます
- Fix: 定期ジョブの登録を、ジョブキューのプロセスだけで行うようにしました
	- これまではWebサーバーのプロセスも起動のたびに登録していたため、Redisに障害があるとWebサーバーも起動できませんでした
	- 登録のときに削除するのは、以前の版で使っていた定期ジョブだけになりました。知らない名前の定期ジョブ（版の異なるプロセスや別の実装が登録したもの）は削除しません
	- 環境変数 `CP_NO_JOB_SCHEDULERS` を有効にしたプロセスは登録しません。すべてのジョブキューのプロセスで有効にした場合は、`pnpm --filter backend cli register-job-schedulers` で登録してください
- Enhance: ジョブキューのジョブに形式の版を付け、次の版でwebhook・inbox・アンテナのインポートのジョブの形式を切り替えるための準備をしました
	- この版のジョブキューのプロセスは、新旧どちらの形式のジョブも処理できます。次の版へ更新した後に切り戻すときは、新しい形式のジョブが残っている間は、この版より前へは戻さないでください
	- 処理できない版のジョブは、再試行せずに失敗として残ります。処理できる版へ更新した後で、コントロールパネルから再実行できます
	- 新しい形式のwebhookのジョブは、送信先とシークレットを送信時に読み込み、削除・無効化されたwebhookには送信しません
- Fix: 公開範囲が「フォロワー」の自分への返信が、一部の操作（リアクション・お気に入りなど）で見えないものとして扱われることがある問題を修正
- Breaking: 全文検索のMeilisearchへの対応を削除しました (#325)
	- 設定ファイルで `fulltextSearch.provider: meilisearch` を指定していると、起動時にエラーになります。`sqlPgroonga` または `elasticsearch` に切り替えてください（設定を消すと `sqlLike` になります）
	- 設定ファイルの `meilisearch` は使われなくなりました。削除してください
- Fix: リモートユーザーへのフォロー・解除や申請取消を繰り返すと、Activity IDの重複により解除が反映されない問題を修正 (#327)
- Fix: 設定ファイルの `cloudLogging` が読み込まれず、Google Cloud Logging へのログ送信が常に無効になっていた問題を修正 (#354)
	- これまで `cloudLogging` を設定していたサーバーでは、この更新からログの送信が始まります。不要な場合は設定ファイルから `cloudLogging` を削除してください
- Fix: `i` などで返る自分のユーザー情報に、ノートの自動削除設定（`autoDeleteNotesAfterDays`・`autoDeleteKeepFavorites`）が含まれていなかった問題を修正 (#363)
- Fix: API仕様（`api.json`）とSDKの型が、実際の応答と食い違っていた箇所を修正 (#363)
	- `i/2fa/register-key`: 省略されることがあるプロパティを省略可にしました
	- `i/2fa/update-key`・`i/2fa/remove-key`: 応答（空のオブジェクト）を仕様に記載しました
	- `User`・`UserDetailed`: `oneOf` を `anyOf` にしました
	- ロールのポリシー値に、文字列と文字列の配列を追加しました
	- 自分のユーザー情報の `securityKeysList[].id` から、内部IDの形式指定を外しました
- Fix: ドライブのフォルダーを続けて移動すると、循環するフォルダー構造を作れてしまうことがある問題を修正
- Fix: 同じミリ秒に作られた通知の既読・未読の判定を誤り、未読の通知があるのに通知が届かなかったり、既読のイベントが送られなかったりすることがある問題を修正
- Fix: IDの方式に `ulid` を使っているとき、通知を作成する処理が終わらなくなる問題を修正

### Misc
- Fix: 脆弱性が報告されていた依存パッケージを更新
	- `happy-dom` 21.0.4、`body-parser` 1.20.9 / 2.4.0、`undici` 6.29.1 / 7.30.1 / 8.12.2、`multer` 2.5.0、`joi`、`fast-uri`、`follow-redirects`、`uuid` 11.1.1、`nodemailer`、`systeminformation` を更新
	- 開発用の `vitest` 4.1.12、`glob` 14、`minimatch` 11、`astro` 7.3.3（ドキュメント）を更新
- Enhance: マイグレーションを適用したDBのスキーマを `packages/backend/schema/schema.sql` に置き、CIで差分を検査するようにしました。マイグレーションを追加するときは `pnpm --filter backend schema:snapshot` で作り直してください（`docs/rust-migration/db-schema.md`）

## 1.0.0

### NOTE
- これまでのCHANGELOG_engawaは2025年2月以降更新されていなかったことと、リブランディングを計画しているためarchivedになりました。
- **サポートされるNode.jsの最小バージョンが24.15.0になりました**
	- Node.js 22.xのサポートは終了しました
	- 推奨環境はNode.js v24 LTSの最新版です
	- 追加サポートとしてNode.js v26でも動作します
- **バージョン番号を独自の SemVer（1.0.0〜）に変更しました**
	- これまでの `4.17.0-engawa20260408` のような表記（CherryPick のバージョン + 日付）はやめ、engawa 独自の `1.0.0` から始めます。土台にしている CherryPick のバージョン（4.17.0）は `basedCherryPickVersion` として残し、起動ログと「Engawaについて」に表示します
	- 管理画面のアップデート確認は、engawa（bettaku/engawa）のリリースを見るようになりました。CherryPick のリリースをスキップした設定は、マイグレーションでリセットされます
	- 旧表記のバージョンから更新したときに、他のソフトウェアからの移行として扱われ、キャッシュ削除の案内が出ていたのを、通常の更新として扱うようにしました
- **ソフトウェアの名前を CherryPick から Engawa に変更しました**
	- nodeinfo のソフトウェア名が `cherrypick` から `engawa` に、User-Agent が `Engawa/<バージョン>` に変わります。他のサーバーからは Engawa として認識されます
	- リポジトリURLとフィードバックURLの既定値を `https://github.com/bettaku/engawa` に変更しました。既定値のまま使っているサーバーは、マイグレーションで新しいURLに移ります（管理者が設定した値は変わりません）
	- アバターデコレーションの連合は、相手が `engawa` の場合も行われます

### General
- enhance: 管理画面におけるアイコンデコレーションをページネーションで取得するように
- chore: yojo-art 由来の実績（名前を「幼女」にする、「おはようようじょー！」と投稿する）を削除 ( [#339](https://github.com/bettaku/engawa/issues/339) )
	- これらはすでに獲得できなくなっていました。獲得済みの記録は、マイグレーションで削除されます

### Client
- fix(frontend): リリース用ビルドで依存先のCSSが読み込まれず、絵文字のサイズやアカウント名の配置が崩れる問題を修正
- enhance(frontend): enable to display more timezone on clock widgets
- enhance(frontend): 投稿フォームの添付ファイルとアップローダーで、代替テキスト（ALT）が設定されているかどうかを表示するように ( [#301](https://github.com/bettaku/engawa/issues/301) )
- enhance(frontend): セレクトメニュー（EnumForm）で選択肢の検索・カテゴリ分けができるように
	- ウィジェット追加画面のウィジェット選択がカテゴリ別に表示され、検索できるようになりました
	- 時計ウィジェットのタイムゾーン選択が地域別に表示され、検索できるようになりました
- fix(frontend): チャンネルに関する消し忘れを修正
- fix(frontend): ドライブからファイルを添付した際に投稿フォームに何も表示されない問題
- enhance(frontend): サイコロウィジェットで複数個振ったときに個々の出目を表示するように
	- あわせて一度に振れるサイコロの数を999個までに制限しました
- fix(frontend): 脆弱性が報告されていた依存パッケージを更新・排除
	- `sanitize-html` 2.17.7（`javascript:` URI の検証不備）、`uuid` 14、`happy-dom` / `minimatch` / `vite` / `rollup` / `vitest` / Storybook 9.1.20 などの開発用依存を更新
	- `@tabler/icons-webfont` が同梱する未使用の `sharp` 0.33 系を override で排除、`@misskey-dev/summaly` の更新で `private-ip` への依存を排除
- fix(frontend): 「Shift + Enterキーを押して送信」の設定が設定画面から消えていたのを修正
	- オンにしているときに、Ctrl（Cmd）+ Enterキーでも送信できるようにする設定を追加しました
	- 以前この設定をオンにしていた場合は、そのまま引き継がれます。簡易投稿フォームでも使えるようになりました
- fix(frontend): 英語・韓国語で一部の表示が抜けていたのを修正
	- 検索可能範囲、インデックス許可、MFC のボーダー、セキュアモードなどの訳を追加しました
	- どこからも使われていないロケールのキーを削除しました
	- `cherrypick-js` のテスト基盤を vitest 4 に更新（vitest 3 系の任意ファイル読み取り脆弱性）
	- `vue` 3.5.44（`@vue/server-renderer`）、`sanitize-html` 2.18.1、`vite` 8.2.4、Storybook 9.1.21、`start-server-and-test` 2.1.5（`axios` / `joi` / `follow-redirects`）などを更新

### Server
- fix(docker): pnpm 11 への更新後、コンテナイメージが起動直後に `pnpm install` を走らせようとして起動できなかった問題を修正
- enhance(docker): `compose_example.yml` の PostgreSQL を 15 から 18 に、Redis 7 を Valkey 9.0 に更新
	- PostgreSQL 18 のイメージに合わせて、ボリュームのマウント先を `/var/lib/postgresql/data` から `/var/lib/postgresql` に変更しました（データは `./db/18/docker` に置かれます）
	- Valkey は Redis 互換で、サービス名は `redis` のままなので、`default.yml` の `redis:` の設定は変更不要です
	- **既存の環境では、イメージを書き換えるだけでは移行できません**。古い `db` ディレクトリのまま起動すると、エラーにならずに空のデータベースが作られます。また、Redis 7 が保存したデータが残っていると Valkey が起動しません。次の手順で移行してください
		1. `docker compose stop web` で engawa を止め、`docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > engawa.sql` でバックアップを取る
		2. `docker compose down` で止め（Redis はデータを保存してから止まります）、`mv db db-pg15` で古いデータベースを退避する
		3. `compose.yml` の `redis` と `db` を新しい `compose_example.yml` と同じ内容に書き換える
		4. `docker run --rm -v "$PWD/redis:/data" valkey/valkey:9.0-alpine sh -c 'valkey-server --rdb-version-check relaxed --daemonize yes && until valkey-cli ping 2>/dev/null | grep -q PONG; do sleep 1; done && valkey-cli save && valkey-cli shutdown nosave'` で Redis のデータを Valkey 用に変換する
		5. `docker compose up -d --wait db` で PostgreSQL 18 を起動し、`docker compose exec -T db sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < engawa.sql` でリストアする
		6. `docker compose up -d` で起動し、問題がなければ `db-pg15` を削除する
- fix(backend): chat
	- チャットの連合機能に関する不具合の修正
- fix(backend): Hacker's Pubなどのh2タグ内にハッシュタグから始まるidを持っているHTMLが来た場合、無視するように
- fix(backend): 深刻な脆弱性が報告されていた依存パッケージを更新・置き換え
	- `@fastify/express`（認証バイパス）、`@fastify/http-proxy`（ヘッダー除去）、`@fastify/static`（パストラバーサル）、`fastify`（バリデーションバイパス）、`nodemailer`（任意ファイル読み取り/SSRF）、`sharp`（libvips）、`systeminformation`（コマンドインジェクション）、`ws`/`nanoid`/`tmp`/`happy-dom` ほか
	- `@aws-sdk/client-s3` の更新で `fast-xml-parser` の critical な脆弱性を解消
	- `deep-email-validator` の更新で脆弱な `axios@0.24` への依存を排除、`@misskey-dev/summaly` の更新で修正版のない `private-ip` への依存を排除
	- `ip-cidr`（脆弱な `ip-address@9` に依存）を削除し、既存依存の `ipaddr.js` でIPハッシュを計算するように置き換え（ハッシュ値は従来と互換）
	- `@simplewebauthn/server` を v13 に更新（`@simplewebauthn/types` は同梱化されたため削除）
	- `jsonld` を v9 に更新（`normalize` の既定アルゴリズムは RDFC-1.0 になりましたが URDNA2015 と同一の出力です）
	- `js-yaml` 4.3.2（マージキーによる CPU 消費 DoS）、`postcss` 8.5.26（sourceMappingURL 経由の任意ファイル読み取り）
	- `nodemailer` を v10 に更新（Node.js 20 以上が必須になった以外の破壊的変更なし）
	- `@nestjs/*` 11.2.7（`multer`）、`body-parser` 1.20.8（`qs`）、`fastify` 5.12.7、`probe-image-size` 7.4.0、`sharp` 0.35.5、`@swc/cli` 0.7.10（`piscina` / `@xhmikosr/decompress`）を更新
	- 間接依存の `proxy-addr`、`undici`、`@fastify/busboy`、`fast-uri`、`@grpc/grpc-js`、`brace-expansion` などを修正版に更新

### Misc
- chore: パッケージマネージャーを pnpm v11 に更新
	- `.npmrc` の設定と build 許可リスト（`allowBuilds`）を `pnpm-workspace.yaml` に移行
- chore(dev): 開発用の `compose.local-db.yml` と devcontainer で、PostgreSQL 18 と Valkey 9.0 を使うように
	- 既存のデータベースは引き継がれません。必要なら `pg_dump` でバックアップを取ってから更新してください
	- 既存の Redis 7 のデータ（`./redis` や devcontainer の `redis-data` ボリューム）が残っていると Valkey が起動しないため、削除してください
- enhance(ci): Issueラベルの自動管理化
- chore(docs): Improve Issue Template
- refactor(backend): テスト基盤をJestからVitestに移行
- refactor(frontend): サイコロのロジックを自前実装にし、`@dice-roller/rpg-dice-roller` への依存を削除
- enhance(ci): リリース管理を GitHub Actions のワークフローから GitHub App（engawa Release Manager）に移行
	- `/release start` などのコメントでプレリリース・リリースPR・タグ・GitHub Release を作成します
- enhance(ci): コンテナイメージの公開先を Docker Hub から GitHub Container Registry（`ghcr.io/bettaku/engawa`）に変更
	- リリースごとにサブモジュール込みのソースtarballと `SHA256SUMS` を GitHub Release に添付します
	- イメージとtarballには来歴証明（attestation）が付き、`gh attestation verify` で検証できます
	- npm への cherrypick-js の自動公開はひとまず止めました

