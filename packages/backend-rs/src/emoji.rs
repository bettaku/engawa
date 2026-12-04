/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! カスタム絵文字（`emoji`テーブル）。RUST-06。
//!
//! Node.js版の`packages/backend/src/server/api/endpoints/emojis.ts`と
//! `EmojiEntityService.packSimple`を再現する。テーブルの定義はTypeORMの`MiEmoji`が正で、
//! ここでは読むだけ（ADR-0003）。

use serde::Serialize;
use sqlx::PgPool;

/// `emoji`テーブルの1行のうち、`packSimple`が使う列。
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EmojiRow {
    /// `name`.
    pub name: String,
    /// `category`（NULLあり）。
    pub category: Option<String>,
    /// `originalUrl`.
    #[sqlx(rename = "originalUrl")]
    pub original_url: String,
    /// `publicUrl`（既定は空文字）。
    #[sqlx(rename = "publicUrl")]
    pub public_url: String,
    /// `aliases`.
    pub aliases: Vec<String>,
    /// `localOnly`.
    #[sqlx(rename = "localOnly")]
    pub local_only: bool,
    /// `isSensitive`.
    #[sqlx(rename = "isSensitive")]
    pub is_sensitive: bool,
    /// `roleIdsThatCanBeUsedThisEmojiAsReaction`.
    #[sqlx(rename = "roleIdsThatCanBeUsedThisEmojiAsReaction")]
    pub role_ids_that_can_be_used_this_emoji_as_reaction: Vec<String>,
}

/// `EmojiSimple`（`packSimple`の結果）。
///
/// プロパティの順は`packSimple`のオブジェクトリテラルと同じ（JSONの並びも揃える）。
/// `localOnly`・`isSensitive`は`true`のときだけ、`roleIdsThatCanBeUsedThisEmojiAsReaction`は
/// 空でないときだけ出す（Node版は`undefined`にしてJSONから落とす）。`category`はNULLでも`null`で出す。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EmojiSimple {
    /// 別名。
    pub aliases: Vec<String>,
    /// 名前。
    pub name: String,
    /// カテゴリ。
    pub category: Option<String>,
    /// 画像のURL。`publicUrl || originalUrl`。
    pub url: String,
    /// ローカル限定。
    #[serde(rename = "localOnly", skip_serializing_if = "Option::is_none")]
    pub local_only: Option<bool>,
    /// センシティブ。
    #[serde(rename = "isSensitive", skip_serializing_if = "Option::is_none")]
    pub is_sensitive: Option<bool>,
    /// リアクションに使えるロール。
    #[serde(
        rename = "roleIdsThatCanBeUsedThisEmojiAsReaction",
        skip_serializing_if = "Option::is_none"
    )]
    pub role_ids_that_can_be_used_this_emoji_as_reaction: Option<Vec<String>>,
}

impl EmojiRow {
    /// `EmojiEntityService.packSimple`。
    pub fn pack_simple(self) -> EmojiSimple {
        // `emoji.publicUrl || emoji.originalUrl`。空文字はfalsyなので originalUrl に落ちる。
        let url = if self.public_url.is_empty() {
            self.original_url
        } else {
            self.public_url
        };
        let roles = self.role_ids_that_can_be_used_this_emoji_as_reaction;
        EmojiSimple {
            aliases: self.aliases,
            name: self.name,
            category: self.category,
            url,
            local_only: self.local_only.then_some(true),
            is_sensitive: self.is_sensitive.then_some(true),
            role_ids_that_can_be_used_this_emoji_as_reaction: (!roles.is_empty()).then_some(roles),
        }
    }
}

/// ローカルの絵文字を`category ASC, name ASC`で返す（`emojis.ts`の`find`と同じ条件・並び）。
///
/// TypeORMの`order: { category: 'ASC', name: 'ASC' }`はPostgreSQLの既定どおり NULL を最後に並べる。
/// 文字列の比較はDBの照合順序に任せる（Node版と同じDBを読むので並びも同じになる）。
pub async fn list_local(db: &PgPool) -> Result<Vec<EmojiRow>, sqlx::Error> {
    sqlx::query_as::<_, EmojiRow>(
        r#"SELECT "name", "category", "originalUrl", "publicUrl", "aliases", "localOnly", "isSensitive", "roleIdsThatCanBeUsedThisEmojiAsReaction"
FROM "emoji"
WHERE "host" IS NULL
ORDER BY "category" ASC, "name" ASC"#,
    )
    .fetch_all(db)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row() -> EmojiRow {
        EmojiRow {
            name: "blobcat".into(),
            category: Some("animals".into()),
            original_url: "https://files.example/blobcat.png".into(),
            public_url: "https://media.example/blobcat.webp".into(),
            aliases: vec!["cat".into()],
            local_only: false,
            is_sensitive: false,
            role_ids_that_can_be_used_this_emoji_as_reaction: vec![],
        }
    }

    #[test]
    fn omits_false_flags_and_empty_roles() {
        let v = serde_json::to_string(&row().pack_simple()).unwrap();
        assert_eq!(
            v,
            r#"{"aliases":["cat"],"name":"blobcat","category":"animals","url":"https://media.example/blobcat.webp"}"#
        );
    }

    #[test]
    fn keeps_true_flags_roles_and_null_category() {
        let mut r = row();
        r.category = None;
        r.local_only = true;
        r.is_sensitive = true;
        r.role_ids_that_can_be_used_this_emoji_as_reaction = vec!["r1".into(), "r2".into()];
        let v = serde_json::to_string(&r.pack_simple()).unwrap();
        assert_eq!(
            v,
            r#"{"aliases":["cat"],"name":"blobcat","category":null,"url":"https://media.example/blobcat.webp","localOnly":true,"isSensitive":true,"roleIdsThatCanBeUsedThisEmojiAsReaction":["r1","r2"]}"#
        );
    }

    #[test]
    fn empty_public_url_falls_back_to_original() {
        let mut r = row();
        r.public_url = String::new();
        assert_eq!(r.pack_simple().url, "https://files.example/blobcat.png");
    }
}
