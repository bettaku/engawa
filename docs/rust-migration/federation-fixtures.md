# RUST-08 連合の署名・HTML・拡張プロパティのfixture

作成日: 2027-01-01

状態: 記録済み。Mastodon 5.0.4・Misskey 2026.12.1・Engawa が実際に送った署名つきの要求と、境界・不正な要求を保存し、いまのNode.js版の結果を記録した。単体試験147件で比較する。

関連: [Rust移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §4.3・§8.2・§12（RUST-08）、[ADR-0013](../adr/0013-federation-fixtures.md)、[contract/README.md](contract/README.md)（HTTP APIの契約）

## 1. 対象と選び方

本番の`instance`表から、直近30日に受信があり、応答しているサーバーを数えた（2027-01-01）。系統ごとに、サーバー数の最も多いものを1つずつ選んだ。

| 系統 | 本番での数 | 採った版 |
| --- | ---: | --- |
| Mastodon 5系 | 166サーバー | 5.0.4（2026-12-18公開） |
| Misskey 2026系 | 27サーバー | 2026.12.1（2026-12-27公開） |

版は、2027-01-01時点の最新の正式版（[Mastodon](https://github.com/mastodon/mastodon/releases)・[Misskey](https://github.com/misskey-dev/misskey/releases)のリリース一覧で確認）。Mastodon 4系（107サーバー）、Pleroma / Akkoma（3サーバー）、GoToSocialは採っていない。

## 2. 置き場所と形式

[packages/backend/test/fixtures/federation/](../../packages/backend/test/fixtures/federation/)

| ファイル | 中身 |
| --- | --- |
| `keys.json` | 試験専用の鍵（3組）。このfixtureのために作ったもので、実在の鍵ではない |
| `mastodon/`・`misskey/` の `requests.json` | 各実装が Engawa 宛てに送った要求（各19件） |
| `engawa/requests.json` | Engawa が連合先へ送った要求（18件） |
| `<名前>/actor.json` | 送った利用者のActorの文書。公開鍵の取得元になる |
| `synthetic/requests.json` | 本物は送らない、境界・不正な要求（34件） |
| `node-results.json` | いまのNode.js版の結果。**あるべき姿ではなく、記録** |
| `generate/` | 再生成の道具 |

`requests.json`の形:

- `now`: 要求を作った時刻。検証する側の時計も、この時刻に固定する（`Date`のずれを300秒まで見るため）。
- `key`: 署名に使った鍵の、`keys.json`での名前。
- `requests[]`: `id`・`method`・`url`・`headers`（届いた順と大文字・小文字のままの組の配列）・`body`（届いた文字列のまま。整形するとdigestが合わなくなる）・`answered`（生成のとき、受け取る側が返した状態コード）。
- `id`の末尾の`#2`は、同じ操作で届いた2件目。

`node-results.json`の分類:

| 分類 | 記録しているもの |
| --- | --- |
| `receive/<名前>` | `/inbox`の状態コード、ジョブに渡る署名（`signingString`を含む）、`signatureVerified`（公開鍵での検証）、`keyIdAccepted`。GETは「署名つきの取得だけを許可」を有効にした結果で、403なら拒否、404なら署名は受け入れたがノートがない |
| `ld-signature/mastodon` | 本文のLD-Signature（RsaSignature2017）の検証結果と、手元になく取りに行ったJSON-LDコンテキストのURL |
| `html-to-mfm/<名前>` | 受信した`content`をMFMに変えた結果 |
| `send/engawa` | 送信の`signingString`と、受け取った側で検証できるか |

**202は「署名が正しい」という意味ではない。** Node.js版は、形式・日時・digestだけを見て202を返し、署名の検証はあとのジョブで行う。Rust版でも、状態コードと検証結果を分けて比べる。

## 3. 使い方

```sh
pnpm --filter backend vitest test/unit/federation-fixtures.ts
```

DB・Redis・Dockerは要らない。試験は[federation-fixtures.ts](../../packages/backend/test/unit/federation-fixtures.ts)にあり、次を確かめる。

- 受信: `ActivityPubServerService`の経路に要求をそのまま入れ、記録と比べる。置き換えたのは、公開鍵の取得・キューへの投入・ノートの取得だけ。
- 送信: 同じ鍵・時刻・本文から、同じ署名とヘッダーができること。MFMから同じHTMLができること。`@context`が`contexts.ts`と同じこと。

Rust版は、同じ`requests.json`を読み、`node-results.json`と同じ結果になることを確かめる。署名は RSASSA-PKCS1-v1_5 で毎回同じ値になるので、送信も完全一致で比べられる。

意図してNode.js版の挙動を変えたときは、記録し直して差分を見る。

```sh
FEDERATION_FIXTURES_UPDATE=1 pnpm --filter backend vitest test/unit/federation-fixtures.ts
```

## 4. 再生成

```sh
cd packages/backend/test/fixtures/federation/generate
./run.sh mastodon   # misskey・engawa も同じ
node synthetic.mjs  # mastodon を作り直したら、これも
```

- 公式イメージ（版とdigestを固定）の中で、固定した鍵・時刻と架空の利用者を使い、実際の配送の処理に要求を送らせて記録する。署名・ヘッダー・本文は、各実装自身が作る。
- ネットワークは外に出られない設定（`internal`）で、宛先は`*.example`の代役。外のサーバーには届かない。
- Engawaのイメージは`engawa-baseline:local`（[test-baseline](../../packages/backend/test-baseline/README.md)でビルドする）。記録に使ったのは`9695934b3e`のビルドで、それ以後`3f979ae8fc`までに`src/core/activitypub`・`MfmService.ts`・`src/misc`の変更はない。別の版で作るときは`ENGAWA_IMAGE`・`ENGAWA_COMMIT`を渡す。
- IDの一部は実行ごとに変わるので、作り直したら`node-results.json`も記録し直す。
- 例外が1つある。Mastodonの`delete-person`は、退会の処理全体ではなく、そのシリアライザーと配送のワーカーだけを通して作った。

## 5. 記録から分かったNode.js版の挙動

Rust版で取り違えやすいもの、直すかどうかを決めるもの。

| # | 挙動 | 根拠 |
| --- | --- | --- |
| 1 | RFC 9421の署名（`Signature-Input`）は受け付けない。POSTは401、GETは403。Mastodon 5は先にdraft-cavageで送り、400か401が返ったときだけRFC 9421で送り直すので、いまは1回目で通る | `receive/mastodon`の`rfc9421-*` |
| 2 | **Engawaが送るGETは、クエリのあるURLだと署名が合わない。** 署名対象にクエリを入れていないため。Misskey 2026.12.1はクエリを入れる。Mastodon 5.0.4は互換のため、クエリのない署名も受け入れる（`app/lib/signed_request.rb`。「いずれ外す」と書かれている） | `send/engawa`の`signed-get` |
| 3 | `Date`が日時として読めない文字列だと、時刻のずれを調べずに通す（差の計算がNaNになる） | `receive/synthetic`の`date-invalid` |
| 4 | MastodonのUpdate Personは、JSON-LDコンテキスト`https://purl.archive.org/socialweb/webfinger`が手元になく、LD-Signatureの検証のたびに外から取る。HTTP署名が通れば、LD-Signatureは見ない | `ld-signature/mastodon`の`update-person` |
| 5 | Mastodon 5の`keyId`は`…#rsa-<16進>`で、Actorの`publicKey.id`と同じ値。`#main-key`と決めつけない。Actorの`id`も`/ap/users/<数字>` | `mastodon/actor.json` |
| 6 | `created`だけで`Date`のない署名は401。`Date`は必須 | `created-without-date` |
| 7 | `algorithm`のない署名は401。`hs2019`はRSA-SHA256として検証する。`rsa-sha512`も通る | `algorithm-*` |
| 8 | `Signature`のほか、`Authorization: Signature …`でも受け付ける | `valid-authorization-header` |
| 9 | 時刻のずれは前後300秒まで（300秒は通り、301秒は401） | `date-30*` |
| 10 | `Digest`は`SHA-256`の1つだけ。名前の大文字・小文字は問わない。値を2つ並べると401 | `digest-*` |
| 11 | `keyId`が`acct:`のものは、受付では202、ジョブで捨てる | `key-id-acct` |

## 6. 含めていないもの

- 上に挙げた2つ以外のソフト（Mastodon 4系を含む）の要求。
- 添付ファイル・連合先のカスタム絵文字つきのノート、チャット、Move、Flag、Block。
- Ed25519などRSA以外の鍵。Mastodon 5のモデルには定義があるが、配送で使うのはRSA。
- 受信したActivityをDBに保存した結果（ノートの公開範囲、`_misskey_*`の反映など）。本文は保存してあるので、保存先の比較はフェーズ5で足せる。
- Rust版への適用は**未実行**（Rust版にまだ連合の実装がない）。
