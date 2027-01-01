# ADR-0013: 連合の署名・HTML・拡張のfixtureの形と作り方（RUST-08）

- 状態: 提案
- 作成日: 2027-01-01
- 関連: [移行計画](../RUST_BACKEND_MIGRATION_PLAN.md) §4.3・§8.2・§12（RUST-08）、[手順と記録](../rust-migration/federation-fixtures.md)、[ADR-0004](0004-serialization.md)

## 背景

移行計画 §8.2 は、利用実績から選んだMisskey系・Mastodon系について、HTTP署名・HTML・拡張のfixtureを固定することを求めている。Rust版の連合の実装（フェーズ5）より先に、いまのNode.js版が「何を受け入れ、何を断り、何を送るか」を、実装に依存しない形で残す必要がある。

- 受信の検証は`@peertube/http-signature` 1.7.0（draft-cavage）が行う（[ActivityPubServerService.ts](../../packages/backend/src/server/ActivityPubServerService.ts)）。受付では形式・日時・digestだけを見て202を返し、署名は[InboxProcessorService.ts](../../packages/backend/src/queue/processors/InboxProcessorService.ts)が検証する。
- RFC 9421（`Signature-Input`）を扱うコードは、`packages/backend/src`にない。
- 既存の署名の試験（[ap-request.ts](../../packages/backend/test/unit/ap-request.ts)）は、自分で作った署名を自分で検証するもので、ほかの実装の要求は含まない。

## 検討した選択肢

- **A. 各実装の公式イメージに、固定の鍵・時刻で実際に送らせて記録する（採る案）**: ヘッダーの順、署名対象、JSONのエスケープまで本物になる。生成にDockerと約925MBのイメージが要るが、試験には要らない。
- **B. 各実装のソースを読み、同じ形の要求を自分で組み立てる**: 読み違いがそのままfixtureになる。本物が送らない不正な要求にだけ使う（`synthetic`）。
- **C. 本番で受信した要求を保存する**: 実在の利用者のデータと署名が入る。採らない。
- **D. 実装どうしをつなぐE2E（`test-federation`）だけで見る**: Rust版ができるまで使えず、どのバイトが違ったかも分かりにくい。fixtureの代わりにはしない。

## 決定案

1. Aで作った要求を、届いたままの形（ヘッダーの順、本文の文字列）で保存する。鍵は試験専用のものをリポジトリに置く。
2. 結果は「あるべき姿」ではなく、いまのNode.js版の記録として、要求と別のファイル（`node-results.json`）に置く。直すべき挙動が見つかっても、fixtureの側では直さない。
3. 受付の応答と署名の検証結果を分けて記録する。
4. 対象はMastodon 5系とMisskey 2026系。版はイメージのdigestまで固定する。

## 採用前に検証すること

- Rust版の署名の検証・生成を、同じfixtureに当てて一致すること（未実行。Rust版に連合の実装がない）。
- Rust版のJSON-LDの正規化が、`ld-signature`の結果と一致すること（未実行）。

## 影響

- `packages/backend`の単体試験が147件（手元で約0.4秒）増える。DB・Redisは使わない。
- 署名・MFM変換・`contexts.ts`を変えると、この試験が落ちる。意図した変更なら記録し直し、差分をレビューする。
- 相手の実装の新しい版には、自動では追従しない。

## 要判断

| # | 判断すること | 選択肢 | 推奨 | 決定 | 決定日 |
| --- | --- | --- | --- | --- | --- |
| 1 | RFC 9421の受信に対応するか | (a) いまは記録だけ (b) Node.js版に足す (c) Rust版で足す | (a)。Mastodon 5はdraft-cavageを先に送るので、いまは困らない。やめる動きが出たら(b) | 未決（fixtureは(a)で作った） | — |
| 2 | 送信するGETの署名にクエリを入れるか | (a) いまのまま (b) Node.js版を直す (c) Rust版でだけ直す | (b)。いまは、クエリのあるURLの取得が、厳密に検証する相手に断られる。直したら記録も更新する | 未決 | — |
| 3 | 読めない`Date`を断るか | (a) いまのまま (b) Node.js版で断る (c) Rust版でだけ断る | (b)。悪用には、もともと不正な`Date`で署名された要求が要るので、急がない | 未決 | — |
| 4 | Mastodon 5のwebfingerのコンテキストを手元に持つか | (a) 都度取得 (b) `PRELOADED_CONTEXTS`に足す | (b)。外部のサイトが止まっても検証できる | 未決 | — |

## 出典

確認日はすべて2027-01-01。

- Mastodon v5.0.4: [request.rb](https://github.com/mastodon/mastodon/blob/v5.0.4/app/lib/request.rb)（draft-cavageの後にRFC 9421で送り直す）、[signed_request.rb](https://github.com/mastodon/mastodon/blob/v5.0.4/app/lib/signed_request.rb)（クエリのない署名の受け入れ）、[http_signature_draft.rb](https://github.com/mastodon/mastodon/blob/v5.0.4/app/lib/http_signature_draft.rb)、[delivery_worker.rb](https://github.com/mastodon/mastodon/blob/v5.0.4/app/workers/activitypub/delivery_worker.rb)
- Misskey 2026.12.1: [ApRequestService.ts](https://github.com/misskey-dev/misskey/blob/2026.12.1/packages/backend/src/core/activitypub/ApRequestService.ts)
