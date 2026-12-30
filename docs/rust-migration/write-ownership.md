# 混在期間の書き込みの担当表

作成日: 2026-12-06

状態: 初版（決定案）。ADR-0011 が「提案」の段階なので、この表も ADR と一緒に確定する。

関連: [ADR-0011](../adr/0011-outbox-idempotency.md) §6（所有権の決め方）、[移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §5.1・§7、[inventory](inventory/README.md) §4.3・§5、[振り分け](request-splitting.md)

## 1. この資料の位置づけ

ADR-0011 §6 は混在期間の所有権の決め方（R1〜R8）を定めたが、実際の表はなかった。この資料は、[write-sites.csv](inventory/write-sites.csv) の371行（DBへ書き込むコード上の位置）それぞれに、どの操作の単位に属し、計画書 §7 のどのフェーズからどちらの実装が担当するかを割り当てた表である。

- 表の本体: [write-ownership.csv](write-ownership.csv)（371行。write-sites.csv と1対1）
- 生成: [scripts/rust-inventory/write-ownership.mjs](../../scripts/rust-inventory/write-ownership.mjs)。手で編集しない。判断を変えるときはスクリプトの `UNITS`・`RULES`・`ROWS` を直して再生成する
- 対象は DB への書き込みだけである。Redis・内部イベント・外部通信の副作用は §6 に書く

### 再生成

```sh
node scripts/rust-inventory/write-ownership.mjs
```

write-sites.csv を読み、すべての行が一つの単位に割り当たることと、行数が一致することを確かめてから書き出す。規則に当たらない行や、どの行にも当たらない個別の判断があると異常終了する。write-sites.csv を再生成した（`generate.mjs`）ときは、続けてこのスクリプトも実行する。

## 2. 列

| 列 | 内容 |
| --- | --- |
| `table`〜`line` | write-sites.csv と同じ。行の同定には `file`・`line` を使う |
| `apiCount`〜`cliCount` | write-sites.csv と同じ。その書き込みに届く入口の数 |
| `unit`・`unitName` | 操作の単位（§4） |
| `status` | `決定案` または `未決` |
| `rustPhase` | Rust 版が担当になるフェーズ。それより前は Node.js 版が担当する。未決の行は空 |
| `decideBy` | 未決の行で、遅くともこのフェーズに入る前に決める必要があるもの |
| `owner_phase0_1`〜`owner_phase6` | フェーズごとの担当（`Node.js`・`Rust`・`未決`）。フェーズ0と1は同じなのでまとめた |
| `basis` | 拠った ADR-0011 §6 の規則（R1〜R8） |
| `source` | `規則:<単位>` はスクリプトの `RULES`（クラス名・メソッド名・エンドポイント名の接頭辞）で単位ごとにまとめて当てた行。`個別:<method\|table\|op>` は `ROWS` で行ごとに手で判断した行 |
| `delegation` | フェーズ4で Rust 版の担当になる行のうち、フェーズ5まで Node.js 版に残る入口（ジョブ・サーバー直下のルート・CLI）から届くもの。その入口から内部RPCで Rust 版に渡す（R2） |
| `reason` | 個別に判断した行の理由。未決の行は、何が決まっていないか |

## 3. 判断の基準

### 3.1 フェーズの割り当て

計画書 §7 のフェーズ定義をそのまま使った。

| フェーズ | DB への書き込みの担当 | 根拠 |
| --- | --- | --- |
| 0・1 | すべて Node.js 版 | 基盤の整備だけで、業務の書き込みは移さない |
| 2 | すべて Node.js 版 | 匿名の参照だけ。ただし参照が lazyInit に触れると書き込みが起きる（§5.2） |
| 3 | すべて Node.js 版。認証・参照に伴う更新は未決 | 認証付きの参照と配信。完了条件に「認証に伴う更新の担当も確定」とある（§5.1） |
| 4 | 業務操作（ノートの作成・削除・編集、リアクション、投票、フォロー・ブロック、ミュート、ノートの付随操作、ユーザーの作成物、プロフィール・設定、通報、アカウントの削除の受付）が Rust 版 | §7 フェーズ4「投稿・削除・リアクション・フォローへ展開」。ユーザー自身のデータの作成・更新・削除もここに含めた |
| 5 | 連合、認証の発行、チャット、ドライブ、管理、外部への配送、インポート、定期処理とジョブの管理が Rust 版 | §7 フェーズ5の列挙。管理（`admin/*`）は「検索・管理・外部接続・定期処理」に含まれる |
| 6 | すべて Rust 版 | CLI・migration の最終移管。Node.js 版を削除できる状態 |

フェーズ4の中の順番（どの操作から始めるか）はこの表では決めていない。計画書は「限定した業務操作から開始し」としているので、フェーズ4の単位のうち、呼び出し元が少なく共有表への書き込みが少ないもの（`poll-vote`・`mute`・`note-aux` など）から始めるのが自然である。

### 3.2 単位への割り当て

1. 単位はテーブルではなく業務操作とする（ADR-0011 §6、計画書 §5.1）。同じテーブルを書く行でも、書いている操作が違えば単位も違う。
2. 書き込み元のクラスが一つの操作に対応するときは、クラスごとまとめて単位に入れた（`NoteCreateService` → `note-create`、`ChatService` → `chat`）。これが `規則` の行である（R3）。
3. 同じクラスに複数の操作が混ざるときは、メソッド単位で分けた（`AnnouncementService.read` はユーザーの操作で `profile`、作成・更新・削除は `admin`。`ApInboxService` のチャットの招待は `chat`、`deleteActor` は `ap`。`RelayService` の受理・拒否は `ap`、追加・削除は `admin`）。
4. ハブ（`apResolve` など）の中の書き込み（`ApPersonService` など）は、inventory では入口の数が0になっている。これらは連合の処理なので `ap`（フェーズ5）とした（R6）。フェーズ3〜4で Rust 版がこれらのハブに触れる参照・操作を受けるときは、ハブの処理を Node.js 版へ内部RPCで渡す。
5. 予約投稿の下書きの状態更新（`PostScheduledNoteProcessorService`）と note_outbox の claim・実行（`NoteOutboxService.run` など）は、ジョブの管理の一部として `periodic`（フェーズ5）にした。計画書 §5.3 は初期の Rust worker を Node.js の worker から呼ぶ形にしており、BullMQ の取得・再試行は Node.js が持つ。ADR-0011 の中継も Node.js 側に置く案である（R7）。
6. どの単位にも決めきれない行は `未決` とし、理由を `reason` に書いた（§5）。

### 3.3 内部RPC で渡す経路

ある操作を Rust 版が持つと、その操作に届く Node.js 版の入口はすべて Rust 版を呼ぶ必要がある（R2）。`delegation` 列は、ジョブ・サーバー直下のルート・CLI から届く行に印を付けた（48行）。多くは `inbox` ジョブ（フォロー・リアクション・ノートの作成・ピン留め）と `relationship` ジョブである。

APIの入口は、エンドポイント単位で振り分ける（[request-splitting.md](request-splitting.md)）ので、この列には含めていない。たとえば `DeleteAccountService.deleteAccount`（フェーズ4）は `admin/accounts/delete`（管理、フェーズ5まで Node.js 版）からも呼ばれるので、そのエンドポイントは Node.js 版のまま内部RPCで Rust 版を呼ぶ。逆向き（Rust 版の操作が、まだ Node.js 版の担当の書き込みを呼ぶ場合）も同じく内部RPCで渡す。その一覧は作っていない（§7）。

## 4. 単位

371行を、決定案の22単位と未決の5グループに分けた。

| 単位 | 名前 | 行 | Rust 版の担当 | 規則 | テーブル |
| --- | --- | ---: | --- | --- | --- |
| `note-create` | ノートの作成 | 8 | フェーズ4 | R1 R2 R3 | event, following, instance, note, poll, user |
| `note-delete` | ノートの削除 | 4 | フェーズ4 | R1 R2 | instance, note, user |
| `note-update` | ノートの編集 | 10 | フェーズ4 | R1 R2 | event, note, note_history, poll |
| `reaction` | リアクション | 7 | フェーズ4 | R1 R2 R3 R5 | note, note_reaction, reaction_bake_ledger |
| `poll-vote` | 投票 | 4 | フェーズ4 | R1 R2 | poll, poll_vote |
| `follow` | フォロー・ブロック | 23 | フェーズ4 | R1 R2 R4 | blocking, follow_request, following, instance, user, user_list_membership |
| `mute` | ミュート | 6 | フェーズ4 | R1 R2 | muting, note_thread_muting, renote_muting |
| `note-aux` | ノートの付随操作 | 18 | フェーズ4 | R1 R3 R4 | clip, clip_favorite, clip_note, note, note_draft, note_favorite, promo_read, user_note_pining |
| `user-content` | ユーザーの作成物 | 51 | フェーズ4 | R1 R3 | antenna, flash, flash_like, gallery_like, gallery_post, note, page, page_like, user_group, user_group_invitation, user_group_joining, user_list, user_list_favorite, user_list_membership, user_memo |
| `profile` | プロフィール・設定 | 16 | フェーズ4 | R1 R4 | announcement, announcement_read, registry_item, sw_subscription, user, user_profile, webhook |
| `abuse-report` | 通報の作成 | 1 | フェーズ4 | R1 R2 | abuse_user_report |
| `account-delete` | アカウントの削除（受付） | 1 | フェーズ4 | R1 R2 | user |
| `ap` | 連合の受信・リモートの解決 | 20 | フェーズ5 | R1 R6 | emoji, following, instance, poll, relay, user, user_note_pining, user_profile, user_publickey |
| `account-move` | アカウントの引っ越し | 8 | フェーズ5 | R1 R6 | antenna, instance, muting, user, user_list_membership |
| `auth-issue` | 認証の発行 | 44 | フェーズ5 | R1 R2 | access_token, app, auth_session, password_reset_request, registration_ticket, signin, user, user_pending, user_profile, user_security_key |
| `chat` | チャット | 24 | フェーズ5 | R1 R3 | chat_approval, chat_message, chat_room, chat_room_invitation, chat_room_membership |
| `drive` | ドライブ | 12 | フェーズ5 | R1 R3 | drive_file, drive_folder |
| `admin` | 管理・モデレーション | 61 | フェーズ5 | R1 R4 | abuse_report_notification_recipient ほか17 |
| `external-delivery` | 外部への配送 | 5 | フェーズ5 | R1 R5 | sw_subscription, system_webhook, webhook |
| `import` | インポート | 3 | フェーズ5 | R1 R7 | antenna, emoji, user_list |
| `periodic` | 定期処理・ジョブの管理 | 21 | フェーズ5 | R7 | (dynamic), antenna, note_draft, note_outbox, retention_aggregation, role_assignment, user_ip |
| `cli` | 運用コマンド | 1 | フェーズ6 | R1 | (dynamic) |
| 未決（§5） | | 23 | — | | |

集計: フェーズ4で Rust 版の担当になる行 149、フェーズ5 198、フェーズ6 1、未決 23。`規則` で当てた行 348、`個別` に判断した行 23（いまは個別の判断はすべて未決の行）。

`account-move`（`i/move`）は API から呼ばれるが、旧アカウントの `alsoKnownAs` の解決などリモートの処理が中心なので、連合と同じフェーズ5にした。`users/groups/*`（CherryPick で追加）はユーザーの作成物としてフェーズ4に入れた。

### 4.1 共有表

フェーズ4の時点で、同じテーブルを Node.js 版と Rust 版の両方が（別の行で）書くものがある。R4 のとおり書き込みサイトごとに持ち主を決めているので矛盾ではないが、列の単位で書き込みが重ならないこと、`update` が行全体を上書きしないこと（`save` を使わないこと）を移す時点で確かめる必要がある。

| テーブル | フェーズ4の担当（行数） |
| --- | --- |
| `user` | Node.js 19、Rust 11、未決 5 |
| `user_profile` | Node.js 22、Rust 3、未決 2 |
| `instance` | Node.js 4、Rust 6、未決 1 |
| `following` | Node.js 1、Rust 6、未決 1 |
| `antenna` | Node.js 3、Rust 3、未決 2 |
| `note_outbox` | Node.js 8、未決 2 |
| `poll` | Node.js 1、Rust 7 |
| `note_draft` | Node.js 4、Rust 3 |
| ほか | `abuse_user_report`・`announcement`・`follow_request`・`muting`・`sw_subscription`・`user_list`・`user_list_membership`・`user_note_pining`・`webhook`・`access_token`・`meta`・`user_ip` |

`user` と `user_profile` は inventory §4.3 が「呼び出し元の整理がもっとも重くなる」としたとおり、フェーズ5まで両実装が書く。カウンタ列（`notesCount`・`followersCount` など）はフェーズ4で Rust 版、プロフィールの内容とリモートのユーザーの更新は Node.js 版、という分かれ方になる。

## 5. 未決の行（23行）

### 5.1 認証・参照に伴う更新（9行、フェーズ3までに決める）

| 書き込み | 内容 |
| --- | --- |
| `AuthenticateService.authenticate` → `access_token` | トークンの `lastUsedAt` |
| `ApiCallService.logIp` → `user_ip` | IP 履歴（`enableIpLogging`） |
| `UserService.updateLastActiveDate` → `user` 3行・`following` 1行 | `lastActiveDate` と冬眠の解除。HTTP と Streaming から呼ばれる |
| `EP:i` → `user_profile` | 参照API `i` が `loggedInDates` を追記する |
| `EP:antennas/notes` → `antenna` 2行 | 参照API が `isActive`・`lastUsedAt` を書き、`antennaUpdated` を発行する |

フェーズ3で Rust 版が認証付きのリクエストを受けると、これらは Rust 版のリクエストでも起きる。R1（重複して書かない）を守る選択肢は、(a) Rust 版も同じ書き込みをする（同じ行を両実装が書く。値は時刻や配列の追記で、後勝ちで困らないか確かめる）、(b) Rust 版は Node.js 版に内部RPCで記録を頼む、(c) 書き込みを Redis などに溜めて片方がまとめて反映する、の三つ。冬眠の解除（`isHibernated`）は `following` も書くので、(a) を選ぶなら競合の確認が要る。

### 5.2 lazyInit（6行、フェーズ2までに決める）

| 書き込み | 内容 |
| --- | --- |
| `MetaService.fetch` → `meta`（upsert） | meta の行がなければ作る |
| `SystemAccountService.createCorrespondingUser` → `system_account`・`used_username`・`user`・`user_keypair`・`user_profile` | システムアカウントを初回アクセスで作る |

Rust 版の参照がこれらの行を読むとき、行がなければ作るのか、Node.js 版の起動（またはマイグレーション）で作り終えている前提にして、ない場合はエラーにするのかが決まっていない。フェーズ2の `emojis` は meta を読まないが、次の参照APIを選ぶ時点で必要になる。鍵の生成（`user_keypair`）を Rust 版で行うなら、鍵の形式の互換も要る。

### 5.3 共有の書き込み（5行、フェーズ4までに決める）

| 書き込み | 呼び出し元 |
| --- | --- |
| `ModerationLogService.log` → `moderation_log` | API 62・ジョブ 17。フェーズ4の操作とフェーズ5の管理操作の両方 |
| `HashtagService.updateHashtag` → `hashtag` 3行 | ノートの作成・削除と `i/update`（フェーズ4）、リモートのユーザーの更新（フェーズ5） |
| `FederatedInstanceService.fetchOrRegister` → `instance` | API 12・ジョブ 14・CLI。ノート操作（フェーズ4）と連合（フェーズ5） |

1か所の書き込みを、担当フェーズの違う複数の操作が呼ぶ。選択肢は、(a) 呼び出し元の操作ごとに担当を分け、Rust 版にも同じ書き込みを実装する（R4。同じテーブルを両実装が書くので、集計値の数え方を合わせる）、(b) どちらか一方に寄せ、他方は内部RPCで呼ぶ。`fetchOrRegister` は一意制約での衝突を前提にすれば (a) でも安全に見えるが、確認していない。

### 5.4 note_outbox への登録（2行、フェーズ4までに決める）

`NoteOutboxService.insert`・`cancelUnstarted`。ノート操作を Rust 版が持つとき、業務の書き込みと同じトランザクションで `note_outbox` に書くのか、ADR-0011 の汎用 outbox（`operation_outbox`）に書くのかが、ADR-0011 の要判断 #1 の決定待ちだった。2026-12-26 に汎用新表（`operation_outbox`）を作ると決まったので、前提はそろった。既存の `note_outbox` への登録をどちらが持つかは、まだ決めていない。claim と実行（`run` など8行）は、どちらの場合も中継・ジョブの管理として Node.js 版に残す（`periodic`）。

### 5.5 アカウント削除ジョブ（1行、フェーズ4までに決める）

`DeleteAccountProcessorService.process` → `user`（delete）。`db/deleteAccount` ジョブは、ノート（フェーズ4）、ドライブ（フェーズ5）、ページ、メール送信をまたぐ。受付（`DeleteAccountService.deleteAccount`）をフェーズ4で移しても、ジョブ自体をフェーズ5まで Node.js 版に残すか、ジョブの中からノートの削除だけを Rust 版へ渡すかが決まっていない。

## 6. 表に含めていないもの

- **チャートの保存**: チャートの書き込みはテーブルを動的に決めるので write-sites.csv には `Chart.tick`・`Chart.clean` の4行しかない（`periodic` に入れた）。メモリのバッファからの `save` は [charts.csv](inventory/charts.csv) にある。フェーズ3で Rust 版がタイムラインの参照を受けると `activeUsers` チャートの更新が起きるので、§5.1 と同じ判断が要る。
- **Redis の副作用と内部イベント**: R5 のとおり、書き込みと同じ操作の単位に含める。ただし [redis-commands.csv](inventory/redis-commands.csv)（113行）と [internal-events.csv](inventory/internal-events.csv)（31行）の各行への割り当てはこの表ではしていない。
- **外部への書き込み**: Elasticsearch の索引、メール、ActivityPub の配送、Web Push の送信（inventory §6.2 #7）。DB の行ではないので write-sites.csv にない。
- **抽出の限界**: inventory §3.3 のとおり、継承したメソッド、コールバック経由の呼び出し、クラスの外の関数からの書き込みは write-sites.csv にない。

## 7. 次の作業

1. §5 の未決23行を決める。フェーズ2までに lazyInit（§5.2）、フェーズ3までに認証・参照に伴う更新（§5.1）。
2. Rust 版の操作から、まだ Node.js 版の担当の書き込みへ向かう経路（§3.3 の逆向き）を、inventory の呼び出しの経路（`INVENTORY_TRACE`）から一覧にする。
3. Redis の副作用と内部イベントを、同じ単位で割り当てる（§6）。
4. フェーズ4の単位を移す順番を決める。
5. write-sites.csv を再生成したときは、このスクリプトも実行し、規則に当たらない行が出たら単位を足す。
