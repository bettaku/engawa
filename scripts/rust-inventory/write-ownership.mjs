/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 混在期間の書き込みの担当表（ADR-0011 §6 の規則を write-sites.csv の各行に当てる）。
// 使い方: `node scripts/rust-inventory/write-ownership.mjs`
// 入力: docs/rust-migration/inventory/write-sites.csv（generate.mjs の出力。手で編集しない）
// 出力: docs/rust-migration/write-ownership.csv
// 読み方と判断の基準: docs/rust-migration/write-ownership.md
//
// 割り当ては次の2種類で、出力の source 列で区別する。
// - 規則: RULES の正規表現（クラス名・メソッド名・エンドポイント名の接頭辞）で、操作の単位にまとめて当てたもの
// - 個別: ROWS のキー（method|table|op）で、行ごとに手で判断したもの。規則より優先する
// 規則は上から順に評価し、最初に当たったものを使う。どれにも当たらない行、どの行にも当たらない個別の判断があれば、異常終了する。

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const input = join(root, 'docs/rust-migration/inventory/write-sites.csv');
const output = join(root, 'docs/rust-migration/write-ownership.csv');

//#region 操作の単位
// rustPhase: Rust版が担当になるフェーズ（計画書 §7）。それより前は Node.js 版が担当する。
// フェーズ6（Rustを既定にする）の終わりには、すべての行が Rust 版の担当になる。
// basis: ADR-0011 §6 のどの規則に拠るか。
const UNITS = {
	'note-create': { name: 'ノートの作成', rustPhase: 4, basis: 'R1 R2 R3' },
	'note-delete': { name: 'ノートの削除', rustPhase: 4, basis: 'R1 R2' },
	'note-update': { name: 'ノートの編集', rustPhase: 4, basis: 'R1 R2' },
	'reaction': { name: 'リアクション', rustPhase: 4, basis: 'R1 R2 R3 R5' },
	'poll-vote': { name: '投票', rustPhase: 4, basis: 'R1 R2' },
	'follow': { name: 'フォロー・ブロック', rustPhase: 4, basis: 'R1 R2 R4' },
	'mute': { name: 'ミュート', rustPhase: 4, basis: 'R1 R2' },
	'note-aux': { name: 'ノートの付随操作（お気に入り・ピン留め・下書き・クリップ・プロモーション既読）', rustPhase: 4, basis: 'R1 R3 R4' },
	'user-content': { name: 'ユーザーの作成物（ページ・Play・ギャラリー・アンテナ・リスト・グループ・メモ）', rustPhase: 4, basis: 'R1 R3' },
	'profile': { name: 'プロフィール・設定', rustPhase: 4, basis: 'R1 R4' },
	'abuse-report': { name: '通報の作成', rustPhase: 4, basis: 'R1 R2' },
	'account-delete': { name: 'アカウントの削除（受付）', rustPhase: 4, basis: 'R1 R2' },
	'ap': { name: '連合の受信・リモートの解決', rustPhase: 5, basis: 'R1 R6' },
	'account-move': { name: 'アカウントの引っ越し', rustPhase: 5, basis: 'R1 R6' },
	'auth-issue': { name: '認証の発行（ログイン・登録・OAuth・MiAuth・2FA・パスワード）', rustPhase: 5, basis: 'R1 R2' },
	'chat': { name: 'チャット', rustPhase: 5, basis: 'R1 R3' },
	'drive': { name: 'ドライブ', rustPhase: 5, basis: 'R1 R3' },
	'admin': { name: '管理・モデレーション', rustPhase: 5, basis: 'R1 R4' },
	'external-delivery': { name: '外部への配送（Webhook・Web Push）', rustPhase: 5, basis: 'R1 R5' },
	'import': { name: 'インポート', rustPhase: 5, basis: 'R1 R7' },
	'periodic': { name: '定期処理・ジョブの管理', rustPhase: 5, basis: 'R7' },
	'cli': { name: '運用コマンド', rustPhase: 6, basis: 'R1' },
	// 未決（rustPhase は「この時点までに決める必要がある」フェーズ）
	'undecided-auth-side': { name: '未決: 認証・参照に伴う更新', rustPhase: 3, basis: 'R1', undecided: true },
	'undecided-lazy-init': { name: '未決: 初回アクセスで行を作る処理（lazyInit）', rustPhase: 2, basis: 'R6', undecided: true },
	'undecided-shared-helper': { name: '未決: 複数のフェーズの操作から呼ばれる共有の書き込み', rustPhase: 4, basis: 'R4', undecided: true },
	'undecided-outbox': { name: '未決: note_outbox への登録', rustPhase: 4, basis: 'R3', undecided: true },
	'undecided-account-delete-job': { name: '未決: アカウント削除ジョブ', rustPhase: 4, basis: 'R2 R7', undecided: true },
};
//#endregion

//#region 規則（クラス・メソッド・エンドポイントの接頭辞）
// 上から順に評価し、最初に当たったものを使う。
const RULES = [
	// フェーズ4: 業務書き込み
	['note-create', /^NoteCreateService\./],
	['note-delete', /^NoteDeleteService\./],
	['note-update', /^(NoteUpdateService|NoteHistorySerivce)\./],
	['reaction', /^(ReactionService|ReactionsBufferingService)\./],
	['poll-vote', /^(PollService\.vote|EP:notes\/polls\/vote\.)/],
	['follow', /^(UserFollowingService|UserBlockingService)\.|^EP:following\//],
	['mute', /^(UserMutingService|UserRenoteMutingService)\.|^EP:notes\/thread-muting\//],
	['note-aux', /^(NotePiningService|NoteDraftService|ClipService)\.|^EP:(notes\/favorites|clips|promo\/read)\b/],
	['user-content', /^(PageService|UserListService)\.|^EP:((pages|flash|gallery|antennas|users\/lists|users\/groups)\/|users\/update-memo\.)/],
	['profile', /^(AchievementService|RegistryApiService)\.|^AnnouncementService\.read$|^EP:(i\/update\.|i\/update-auto-delete-settings|sw\/|i\/webhooks\/)/],
	['abuse-report', /^AbuseReportService\.report$/],
	['account-delete', /^DeleteAccountService\./],
	// フェーズ5: 連合・残機能・キュー管理
	['chat', /^ChatService\.|^ApInboxService\.(acceptInvite|invite|rejectInvite|remove|undoInvite)$/],
	['ap', /^(ApInboxService|ApPersonService|ApNoteService|ApQuestionService|RemoteUserResolveService)\.|^AvatarDecorationService\.remoteUserUpdate$|^FederatedInstanceService\.(update|flushRequestReceived)$|^RelayService\.relay(Accepted|Rejected)$/],
	['account-move', /^(AccountMoveService\.|AntennaService\.onMoveAccount$)/],
	['auth-issue', /^(SigninApiService|SigninService|SigninWithPasskeyApiService|SignupApiService|WebAuthnService|UserAuthService)\.|^ApiServerService\.createServer$|^EP:(i\/2fa\/|auth\/|miauth\/|app\/create|i\/regenerate-token|i\/revoke-token|i\/change-password|reset-password|request-reset-password|verify-email|i\/update-email|invite\/)/],
	['drive', /^(DriveService|ApImageService)\.|^EP:drive\//],
	['admin', /^(CustomEmojiService|RoleService|AnnouncementService|AbuseReportService|AbuseReportNotificationService|AvatarDecorationService|UserSuspendService|SystemWebhookService|RelayService)\.|^MetaService\.update$|^SystemAccountService\.updateCorrespondingUserProfile$|^EP:admin\//],
	['external-delivery', /^(UserWebhookDeliverProcessorService|SystemWebhookDeliverProcessorService|PushNotificationService)\./],
	['import', /^Import\w+ProcessorService\./],
	['periodic', /^(AggregateRetentionProcessorService|CleanProcessorService|Chart|PostScheduledNoteProcessorService)\.|^NoteOutboxService\.(process|run|reportCreatedStepsToDeletion)$/],
	// フェーズ6
	['cli', /^CounterConsistencyService\./],
];
//#endregion

//#region 個別の判断（method|table|op。規則より優先）
const ROWS = {
	// 認証・参照に伴う更新。フェーズ3で認証付きのリクエストを Rust 版が受けると、どちらが書くかを決める必要がある（計画書 §7 フェーズ3の完了条件）
	'AuthenticateService.authenticate|access_token|update': ['undecided-auth-side', 'トークンの lastUsedAt。Rust 版が認証したリクエストでも更新するか、Node.js 版へ内部RPCで渡すか、更新をまとめて間引くかが未決'],
	'ApiCallService.logIp|user_ip|insert': ['undecided-auth-side', 'IP履歴の記録（enableIpLogging）。Rust 版が受けたAPI呼び出しで記録するかが未決。記録しないと履歴が欠ける'],
	'UserService.updateLastActiveDate|user|update': ['undecided-auth-side', 'lastActiveDate と冬眠の解除。HTTPとStreamingの両方から呼ばれ、Streaming はフェーズ3で移る。冬眠の解除は following も書くので、両実装が書くと競合する'],
	'UserService.updateLastActiveDate|following|update': ['undecided-auth-side', '冬眠の解除で isFollowerHibernated を戻す。updateLastActiveDate と同じ判断に従う'],
	'EP:i.constructor|user_profile|update': ['undecided-auth-side', '参照API `i` が loggedInDates を追記する。`i` の読み取りはフェーズ3の対象なので、この書き込みの担当を同時に決める必要がある'],
	'EP:antennas/notes.constructor|antenna|update': ['undecided-auth-side', '参照API `antennas/notes` が isActive・lastUsedAt を書き、antennaUpdated を発行する。読み取りをフェーズ3で移すなら、書き込みと内部イベントの担当が要る'],
	// lazyInit
	'MetaService.fetch|meta|upsert': ['undecided-lazy-init', 'meta の行がなければ作る。Rust 版の参照（フェーズ2以降）が meta を読むとき、行がない場合に作るのか、Node.js 版の起動で必ず作られている前提にするのかが未決'],
	'SystemAccountService.createCorrespondingUser|system_account|insert': ['undecided-lazy-init', 'システムアカウントを初回アクセスで作る。Rust 版が参照で触れたときに作るか、Node.js 版の起動時に作り終えている前提にするかが未決'],
	'SystemAccountService.createCorrespondingUser|used_username|insert': ['undecided-lazy-init', 'createCorrespondingUser と同じ判断に従う'],
	'SystemAccountService.createCorrespondingUser|user|insert': ['undecided-lazy-init', 'createCorrespondingUser と同じ判断に従う'],
	'SystemAccountService.createCorrespondingUser|user_keypair|insert': ['undecided-lazy-init', 'createCorrespondingUser と同じ判断に従う。鍵の生成を Rust 版で行うなら鍵の形式の互換も要る'],
	'SystemAccountService.createCorrespondingUser|user_profile|insert': ['undecided-lazy-init', 'createCorrespondingUser と同じ判断に従う'],
	// 共有の書き込み（呼び出し元の操作が複数のフェーズにまたがる）
	'ModerationLogService.log|moderation_log|insert': ['undecided-shared-helper', 'API 62・ジョブ 17 から呼ばれる。フェーズ4の操作（ノートの削除など）とフェーズ5の管理操作の両方が書く。呼び出し元ごとに担当を分ける（R4）か、一方に寄せて内部RPCで渡すかが未決'],
	'HashtagService.updateHashtag|hashtag|update': ['undecided-shared-helper', 'ノートの作成・削除（フェーズ4）、i/update（フェーズ4）、リモートのユーザーの更新（フェーズ5、apResolve）から呼ばれる。集計値の更新なので、両実装が書くと数え方の差が出る'],
	'HashtagService.updateHashtag|hashtag|insert': ['undecided-shared-helper', 'updateHashtag の update と同じ判断に従う'],
	'FederatedInstanceService.fetchOrRegister|instance|insertOne': ['undecided-shared-helper', 'リモートのホストを初めて見たときに instance を作る。API 12・ジョブ 14・CLI から届き、フェーズ4のノート操作とフェーズ5の連合の両方が呼ぶ。一意制約での衝突を前提に両実装が書くか、一方に寄せるかが未決'],
	// note_outbox
	'NoteOutboxService.insert|note_outbox|insert': ['undecided-outbox', 'ノート操作を Rust 版が持つとき、note_outbox に書くのか、ADR-0011 の汎用 outbox（operation_outbox）に書くのかが、ADR-0011 要判断 #1 の決定待ち'],
	'NoteOutboxService.cancelUnstarted|note_outbox|delete': ['undecided-outbox', 'insert と同じく ADR-0011 要判断 #1 の決定待ち'],
	// アカウント削除ジョブ
	'DeleteAccountProcessorService.process|user|delete': ['undecided-account-delete-job', 'db/deleteAccount ジョブの最後の user 行の削除。ジョブはノート（フェーズ4）・ドライブ（フェーズ5）・メール送信をまたぐので、ジョブの担当をフェーズ4で移すかフェーズ5まで Node.js 版に残すかが未決'],
};
//#endregion

//#region csv
function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === '"') {
				if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
			} else field += c;
		} else if (c === '"') quoted = true;
		else if (c === ',') { row.push(field); field = ''; }
		else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
		else if (c !== '\r') field += c;
	}
	if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
	const [header, ...body] = rows;
	return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

const esc = (v) => {
	const s = v == null ? '' : String(v);
	return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
//#endregion

const sites = parseCsv(readFileSync(input, 'utf8'));
const usedRows = new Set();
const errors = [];

const owner = (unit, phase) => {
	if (phase >= 6) return 'Rust';
	if (unit.undecided) return phase < unit.rustPhase ? 'Node.js' : '未決';
	return phase < unit.rustPhase ? 'Node.js' : 'Rust';
};

const out = sites.map((s) => {
	const key = `${s.method}|${s.table}|${s.op}`;
	let unitId;
	let source;
	let reason = '';
	if (ROWS[key]) {
		[unitId, reason] = ROWS[key];
		source = `個別:${key}`;
		usedRows.add(key);
	} else {
		const hits = RULES.filter(([, re]) => re.test(s.method));
		if (hits.length === 0) {
			errors.push(`規則に当たらない: ${key} (${s.file}:${s.line})`);
			return null;
		}
		unitId = hits[0][0];
		source = `規則:${unitId}`;
	}
	const unit = UNITS[unitId];
	if (!unit) {
		errors.push(`未定義の単位: ${unitId}`);
		return null;
	}

	// フェーズ4で Rust 版が担当する行のうち、フェーズ5まで Node.js 版に残る入口（ジョブ・サーバー直下のルート・CLI）から届くものは、内部RPCで担当側に渡す（R2）。
	let delegation = '';
	if (!unit.undecided && unit.rustPhase === 4) {
		const from = [];
		if (Number(s.jobCount) > 0) from.push(`ジョブ(${s.jobs})`);
		if (Number(s.serverCount) > 0) from.push(`ルート(${s.serverClasses})`);
		if (Number(s.cliCount) > 0) from.push(`CLI(${s.cliCommands})`);
		if (from.length > 0) delegation = `フェーズ4〜5: ${from.join('、')}から内部RPCでRust版へ`;
	}

	return {
		table: s.table,
		op: s.op,
		via: s.via,
		method: s.method,
		file: s.file,
		line: s.line,
		apiCount: s.apiCount,
		jobCount: s.jobCount,
		streamCount: s.streamCount,
		serverCount: s.serverCount,
		cliCount: s.cliCount,
		unit: unitId,
		unitName: unit.name,
		status: unit.undecided ? '未決' : '決定案',
		rustPhase: unit.undecided ? '' : unit.rustPhase,
		decideBy: unit.undecided ? `フェーズ${unit.rustPhase}` : '',
		owner_phase0_1: owner(unit, 1),
		owner_phase2: owner(unit, 2),
		owner_phase3: owner(unit, 3),
		owner_phase4: owner(unit, 4),
		owner_phase5: owner(unit, 5),
		owner_phase6: owner(unit, 6),
		basis: unit.basis,
		source,
		delegation,
		reason,
	};
});

for (const key of Object.keys(ROWS)) {
	if (!usedRows.has(key)) errors.push(`個別の判断が write-sites.csv のどの行にも当たらない: ${key}`);
}
if (errors.length > 0) {
	for (const e of errors) console.error(e);
	process.exit(1);
}
if (out.length !== sites.length) {
	console.error(`行数が一致しない: write-sites.csv ${sites.length}、出力 ${out.length}`);
	process.exit(1);
}

const header = Object.keys(out[0]);
writeFileSync(output, [header, ...out.map(r => header.map(h => r[h]))].map(r => r.map(esc).join(',')).join('\n') + '\n');

// 集計
const count = (f) => {
	const m = new Map();
	for (const r of out) m.set(f(r), (m.get(f(r)) ?? 0) + 1);
	return [...m].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
};
console.log(`write-ownership.csv: ${out.length} rows (write-sites.csv: ${sites.length} rows)`);
console.log('status:', Object.fromEntries(count(r => r.status)));
console.log('source:', Object.fromEntries(count(r => r.source.split(':')[0])));
console.log('rustPhase:', Object.fromEntries(count(r => r.rustPhase || `未決(${r.decideBy}までに)`)));
console.log('unit:');
for (const [u, n] of count(r => r.unit)) console.log(`  ${u}\t${n}\t${UNITS[u].name}\t${new Set(out.filter(r => r.unit === u).map(r => r.table)).size} tables`);
console.log('delegation rows:', out.filter(r => r.delegation).length);
