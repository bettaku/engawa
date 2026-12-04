/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { errors } from '@elastic/elasticsearch';
import { In } from 'typeorm';
import type { FollowingsRepository, MiNote, MiUser, NoteReactionsRepository, NotesRepository, UsersRepository, UserProfilesRepository } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { loadConfig } from '@/config.js';
import { IdService } from '@/core/IdService.js';
import { CoreModule } from '@/core/CoreModule.js';
import { GlobalModule } from '@/GlobalModule.js';
import { SearchService } from '@/core/SearchService.js';
import { QueueService } from '@/core/QueueService.js';
import { AppLockService } from '@/core/AppLockService.js';
import { CacheService } from '@/core/CacheService.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';

function responseError(statusCode: number) {
	return new errors.ResponseError({
		body: {},
		statusCode,
		headers: {},
		warnings: null,
		meta: {} as never,
	});
}

/**
 * Elasticsearchの外部バージョン（`version_type=external`）の振る舞いを再現する。
 * - 書き込みのバージョンが現在のバージョン以下なら409で拒否する
 * - 削除はtombstoneとしてバージョンを残す
 */
class FakeElasticsearch {
	public docs = new Map<string, { version: number; document: Record<string, unknown> | null }>();

	public indices = {
		exists: async () => true,
		create: async () => ({}),
		delete: async () => {
			this.docs.clear();
			return {};
		},
	};

	public async index({ id, version, version_type, document }: { id: string; version: number; version_type: string; document: Record<string, unknown> }) {
		expect(version_type).toBe('external');
		const current = this.docs.get(id);
		if (current && version <= current.version) throw responseError(409);
		this.docs.set(id, { version, document });
		return {};
	}

	public async delete({ id, version, version_type }: { id: string; version: number; version_type: string }) {
		expect(version_type).toBe('external');
		const current = this.docs.get(id);
		if (current && version <= current.version) throw responseError(409);
		this.docs.set(id, { version, document: null });
		if (current?.document == null) throw responseError(404);
		return {};
	}

	public async bulk({ operations }: { operations: Record<string, any>[] }) {
		const items = [];
		for (let i = 0; i < operations.length; i += 2) {
			const { _id, version, version_type } = operations[i].index;
			try {
				await this.index({ id: _id, version, version_type, document: operations[i + 1] });
				items.push({ index: { _id, status: 201 } });
			} catch {
				items.push({ index: { _id, status: 409, error: { type: 'version_conflict_engine_exception' } } });
			}
		}
		return { errors: items.some(x => x.index.status !== 201), items };
	}

	public indexed(id: string) {
		return this.docs.get(id)?.document ?? null;
	}

	/** 最後に受け取った検索クエリ */
	public lastQuery: Record<string, any> | null = null;

	/** 検索で使うクエリDSLの一部（bool/term/terms/ids/range/exists/wildcard）を評価する */
	public async search({ query, size }: { query: Record<string, any>; size: number }) {
		this.lastQuery = query;
		const hits = [...this.docs.entries()]
			.filter(([id, { document }]) => document != null && this.match(query, id, document))
			.sort(([, a], [, b]) => (b.document?.createdAt as number) - (a.document?.createdAt as number))
			.slice(0, size)
			.map(([id]) => ({ _id: id }));
		return { hits: { hits } };
	}

	private match(query: Record<string, any>, id: string, doc: Record<string, any>): boolean {
		const [[type, body]] = Object.entries(query);
		switch (type) {
			case 'bool': {
				const must = (body.must ?? []).every((q: any) => this.match(q, id, doc));
				const mustNot = (body.must_not ?? []).some((q: any) => this.match(q, id, doc));
				const shouldCount = (body.should ?? []).filter((q: any) => this.match(q, id, doc)).length;
				const minShould = body.minimum_should_match ?? 0;
				return must && !mustNot && shouldCount >= minShould;
			}
			case 'term': {
				const [[field, value]] = Object.entries(body);
				if (value === undefined) throw new Error(`term ${field} is undefined`);
				return ([] as unknown[]).concat(doc[field]).includes(value);
			}
			case 'terms': {
				const [[field, values]] = Object.entries(body) as [string, unknown[]][];
				if (values.some(v => v === undefined)) throw new Error(`terms ${field} has undefined`);
				return ([] as unknown[]).concat(doc[field]).some(v => values.includes(v));
			}
			case 'ids': return body.values.includes(id);
			case 'exists': return doc[body.field] != null && !(Array.isArray(doc[body.field]) && doc[body.field].length === 0);
			case 'range': {
				const [[field, cond]] = Object.entries(body) as [string, Record<string, number>][];
				const v = doc[field];
				return (cond.lt == null || v < cond.lt) && (cond.gt == null || v > cond.gt);
			}
			case 'wildcard': {
				const [[field, pattern]] = Object.entries(body) as [string, string][];
				const re = new RegExp(`^${pattern.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
				return typeof doc[field] === 'string' && re.test(doc[field]);
			}
			case 'simple_query_string': return false;
			default: throw new Error(`unsupported query: ${type}`);
		}
	}
}

describe('SearchService (Elasticsearch)', () => {
	let app: TestingModule;
	let service: SearchService;
	let idService: IdService;
	let notesRepository: NotesRepository;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let followingsRepository: FollowingsRepository;
	let noteReactionsRepository: NoteReactionsRepository;
	let es: FakeElasticsearch;

	let alice: MiUser;
	let notIndexable: MiUser;
	let remote: MiUser;

	async function createUser(data: Partial<MiUser> = {}) {
		const id = idService.gen();
		const un = data.username ?? secureRndstr(16);
		await usersRepository.insert({
			id,
			username: un,
			usernameLower: un.toLowerCase(),
			...data,
		});
		await userProfilesRepository.insert({ userId: id });
		return await usersRepository.findOneByOrFail({ id });
	}

	async function createNote(data: Partial<MiNote>, user: MiUser): Promise<MiNote> {
		const id = idService.gen();
		await notesRepository.insert({
			id,
			text: `note_${id}`,
			userId: user.id,
			userHost: user.host,
			visibility: 'public',
			...data,
		});
		return await notesRepository.findOneByOrFail({ id });
	}

	/** DBを読んだ直後で止める。返り値の`resume`を呼ぶと書き込みに進む */
	function pauseAfterRead() {
		void (service as any).readNoteForIndex;
		const original = (service as any).readNoteForIndex;
		let resume!: () => void;
		const resumed = new Promise<void>(r => resume = r);
		let read!: () => void;
		const readDone = new Promise<void>(r => read = r);
		vi.spyOn(service as any, 'readNoteForIndex').mockImplementationOnce(async (...args: unknown[]) => {
			const result = await original(...args);
			read();
			await resumed;
			return result;
		});
		return { readDone, resume };
	}

	beforeAll(async () => {
		const config = loadConfig();
		es = new FakeElasticsearch();

		app = await Test
			.createTestingModule({
				imports: [
					GlobalModule,
					CoreModule,
				],
			})
			.overrideProvider(DI.config)
			.useValue({
				...config,
				fulltextSearch: { provider: 'elasticsearch' },
				elasticsearch: { host: 'localhost', port: 9200, user: '', pass: '', index: 'test', scope: 'local' },
			})
			.overrideProvider(DI.elasticsearch)
			.useValue(es)
			.compile();

		service = app.get(SearchService);
		idService = app.get(IdService);
		notesRepository = app.get(DI.notesRepository);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
		followingsRepository = app.get(DI.followingsRepository);
		noteReactionsRepository = app.get(DI.noteReactionsRepository);

		alice = await createUser({ host: null, isIndexable: true });
		notIndexable = await createUser({ host: null, isIndexable: false });
		remote = await createUser({ host: 'remote.example.com', isIndexable: true });

		app.enableShutdownHooks();
	});

	afterEach(async () => {
		await notesRepository.createQueryBuilder().delete().execute();
		es.docs.clear();
	});

	afterAll(async () => {
		await usersRepository.delete({ id: alice.id });
		await usersRepository.delete({ id: notIndexable.id });
		await usersRepository.delete({ id: remote.id });
		await app.close();
	});

	test('索引の対象のノートを登録する', async () => {
		const note = await createNote({ text: 'hello', cw: 'cw' }, alice);
		await service.syncNoteIndex(note.id);

		expect(es.indexed(note.id)).toMatchObject({ text: 'hello', cw: 'cw', userId: alice.id, visibility: 'public', isBot: false });
	});

	test('索引の対象外のノートは登録しない', async () => {
		const followers = await createNote({ visibility: 'followers' }, alice);
		const noText = await createNote({ text: null }, alice);
		const ofNotIndexable = await createNote({}, notIndexable);
		const ofRemote = await createNote({}, remote);

		for (const note of [followers, noText, ofNotIndexable, ofRemote]) {
			await service.syncNoteIndex(note.id);
			expect(es.indexed(note.id)).toBeNull();
		}
	});

	test('空本文への編集で索引から削除する', async () => {
		const note = await createNote({}, alice);
		await service.syncNoteIndex(note.id);
		expect(es.indexed(note.id)).not.toBeNull();

		await notesRepository.update(note.id, { text: null, updatedAt: new Date() });
		await service.syncNoteIndex(note.id);

		expect(es.indexed(note.id)).toBeNull();
	});

	test('非公開化で索引から削除する', async () => {
		const note = await createNote({}, alice);
		await service.syncNoteIndex(note.id);

		await notesRepository.update(note.id, { visibility: 'followers', updatedAt: new Date() });
		await service.syncNoteIndex(note.id);

		expect(es.indexed(note.id)).toBeNull();
	});

	test('ユーザーの検索の許可を取り消すと、updatedAtが変わらなくても索引から削除する', async () => {
		const user = await createUser({ host: null, isIndexable: true });
		try {
			const note = await createNote({}, user);
			await service.syncNoteIndex(note.id);

			await usersRepository.update(user.id, { isIndexable: false });
			await service.syncNoteIndex(note.id);

			expect(es.indexed(note.id)).toBeNull();
		} finally {
			await usersRepository.delete({ id: user.id });
		}
	});

	test('削除したノートを索引から削除する', async () => {
		const note = await createNote({}, alice);
		await service.syncNoteIndex(note.id);

		await notesRepository.delete(note.id);
		await service.syncNoteIndex(note.id);

		expect(es.indexed(note.id)).toBeNull();
	});

	test('索引に入っていないノートの削除は成功する', async () => {
		await expect(service.syncNoteIndex(idService.gen())).resolves.toBeUndefined();
	});

	test('同時の編集では、最後に読んだ状態が残る', async () => {
		const note = await createNote({ text: 'v1' }, alice);
		await service.syncNoteIndex(note.id);

		await notesRepository.update(note.id, { text: 'v2', updatedAt: new Date() });
		const first = service.syncNoteIndex(note.id);
		await notesRepository.update(note.id, { text: 'v3', updatedAt: new Date() });
		const second = service.syncNoteIndex(note.id);
		await Promise.all([first, second]);

		expect(es.indexed(note.id)).toMatchObject({ text: 'v3' });
	});

	test('古い編集のジョブが削除のジョブより後に実行されても、削除済みのノートは復活しない', async () => {
		const note = await createNote({}, alice);
		await service.syncNoteIndex(note.id);

		await notesRepository.delete(note.id);
		await service.syncNoteIndex(note.id); // 削除のジョブ
		await service.syncNoteIndex(note.id); // 遅れて実行された編集のジョブ

		expect(es.indexed(note.id)).toBeNull();
	});

	test('DBを読んだ後にロックの期限が切れ、その間に削除のジョブが完了しても、古いジョブの書き込みは拒否される', async () => {
		const note = await createNote({ text: 'old' }, alice);

		// ロックの期限切れを再現するため、ロックを取らない
		const appLockService = app.get(AppLockService);
		void appLockService.getSearchIndexLock;
		vi.spyOn(appLockService, 'getSearchIndexLock').mockResolvedValue(() => {});

		const { readDone, resume } = pauseAfterRead();
		const stale = service.syncNoteIndex(note.id);
		await readDone;

		await notesRepository.delete(note.id);
		await service.syncNoteIndex(note.id);
		expect(es.indexed(note.id)).toBeNull();

		resume();
		await stale;

		expect(es.indexed(note.id)).toBeNull();
	});

	test('DBを読んだ後にロックの期限が切れ、その間に編集のジョブが完了しても、古い本文で上書きされない', async () => {
		const note = await createNote({ text: 'old' }, alice);

		const appLockService = app.get(AppLockService);
		void appLockService.getSearchIndexLock;
		vi.spyOn(appLockService, 'getSearchIndexLock').mockResolvedValue(() => {});

		const { readDone, resume } = pauseAfterRead();
		const stale = service.syncNoteIndex(note.id);
		await readDone;

		await notesRepository.update(note.id, { text: 'new', updatedAt: new Date() });
		await service.syncNoteIndex(note.id);

		resume();
		await stale;

		expect(es.indexed(note.id)).toMatchObject({ text: 'new' });
	});

	test('ロックで同じノートの処理を直列にする', async () => {
		const note = await createNote({ text: 'old' }, alice);

		const { readDone, resume } = pauseAfterRead();
		const first = service.syncNoteIndex(note.id);
		await readDone;

		await notesRepository.update(note.id, { text: 'new', updatedAt: new Date() });
		const second = service.syncNoteIndex(note.id);
		// 先のジョブがロックを持っている間は、後のジョブは書き込まない
		await new Promise(r => setTimeout(r, 300));
		expect(es.indexed(note.id)).toBeNull();

		resume();
		await Promise.all([first, second]);

		expect(es.indexed(note.id)).toMatchObject({ text: 'new' });
	});

	test('requestSyncNoteIndexはノートIDだけを持つジョブを登録する', async () => {
		const queueService = app.get(QueueService);
		void queueService.createSyncNoteIndexJob;
		const createJob = vi.spyOn(queueService, 'createSyncNoteIndexJob').mockResolvedValue(undefined as never);

		await service.requestSyncNoteIndex('note-id');

		expect(createJob).toHaveBeenCalledWith('note-id');
	});

	test('fullIndexNoteは索引の対象のノートだけを登録し、新しい状態を古い状態で上書きしない', async () => {
		const target = await createNote({ text: 'target' }, alice);
		const followers = await createNote({ visibility: 'followers' }, alice);
		const ofNotIndexable = await createNote({}, notIndexable);

		await service.fullIndexNote();

		expect(es.indexed(target.id)).toMatchObject({ text: 'target' });
		expect(es.indexed(followers.id)).toBeNull();
		expect(es.indexed(ofNotIndexable.id)).toBeNull();

		// 再索引の後に編集されたノートは、編集後の内容が残る
		await notesRepository.update(target.id, { text: 'edited', updatedAt: new Date() });
		await service.syncNoteIndex(target.id);
		expect(es.indexed(target.id)).toMatchObject({ text: 'edited' });
	});

	describe('searchableBy', () => {
		// author をフォローしている follower、author がフォローしている followee（author をフォローしていない）、
		// reacted のノートにリアクションした reactor、どれでもない stranger
		let author: MiUser;
		let follower: MiUser;
		let followee: MiUser;
		let reactor: MiUser;
		let stranger: MiUser;
		let notes: Record<'public' | 'followers' | 'reacted' | 'limited', MiNote>;
		const keyword = 'searchablebykeyword';

		async function follow(from: MiUser, to: MiUser) {
			await followingsRepository.insert({
				id: idService.gen(),
				followerId: from.id,
				followeeId: to.id,
				followerHost: from.host,
				followeeHost: to.host,
			});
			await app.get(CacheService).userFollowingsCache.delete(from.id);
		}

		async function search(me: MiUser | null) {
			const found = await service.searchNote(keyword, me, {}, { limit: 100 });
			return new Set(found.map(n => n.id));
		}

		function searchableOf(ids: Set<string>) {
			return Object.entries(notes).filter(([, n]) => ids.has(n.id)).map(([k]) => k).sort();
		}

		beforeAll(async () => {
			author = await createUser({ host: null, isIndexable: true });
			follower = await createUser({ host: null, isIndexable: true });
			followee = await createUser({ host: null, isIndexable: true });
			reactor = await createUser({ host: null, isIndexable: true });
			stranger = await createUser({ host: null, isIndexable: true });
			await follow(follower, author);
			await follow(author, followee);
		});

		beforeEach(async () => {
			notes = {
				public: await createNote({ text: `${keyword} public`, searchableBy: 'public' }, author),
				followers: await createNote({ text: `${keyword} followers`, searchableBy: 'followers' }, author),
				reacted: await createNote({ text: `${keyword} reacted`, searchableBy: 'reacted' }, author),
				limited: await createNote({ text: `${keyword} limited`, searchableBy: 'limited' }, author),
			};
			await noteReactionsRepository.insert({ id: idService.gen(), userId: reactor.id, noteId: notes.reacted.id, reaction: '👍' });
			for (const note of Object.values(notes)) await service.syncNoteIndex(note.id);
		});

		afterEach(async () => {
			await noteReactionsRepository.createQueryBuilder().delete().execute();
		});

		afterAll(async () => {
			await usersRepository.delete({ id: In([author.id, follower.id, followee.id, reactor.id, stranger.id]) });
		});

		test('投稿者は自分のノートをすべて検索できる（reacted も含む）', async () => {
			expect(searchableOf(await search(author))).toEqual(['followers', 'limited', 'public', 'reacted']);
		});

		test('投稿者をフォローしている人は followers を検索できる', async () => {
			expect(searchableOf(await search(follower))).toEqual(['followers', 'public']);
		});

		test('投稿者がフォローしているだけの人は followers を検索できない', async () => {
			expect(searchableOf(await search(followee))).toEqual(['public']);
		});

		test('リアクションした人は reacted を検索できる', async () => {
			expect(searchableOf(await search(reactor))).toEqual(['public', 'reacted']);
		});

		test('関係のない人は public だけを検索できる', async () => {
			expect(searchableOf(await search(stranger))).toEqual(['public']);
		});

		test('ログインしていなければ public だけを検索でき、undefined の条件を作らない', async () => {
			// FakeElasticsearch は term/terms に undefined があると例外を投げる
			expect(searchableOf(await search(null))).toEqual(['public']);
			expect(es.lastQuery?.bool.must).toContainEqual({ term: { searchableBy: 'public' } });
		});

		test('索引の searchableBy が古くても、DBの値で判定し直す', async () => {
			await notesRepository.update(notes.public.id, { searchableBy: 'limited' });
			expect(searchableOf(await search(stranger))).toEqual([]);
		});

		test('フォローが多くても打ち切らず、terms を分割して渡す', async () => {
			const cacheService = app.get(CacheService);
			const many = Object.fromEntries(Array.from({ length: 25000 }, (_, i) => [`dummy${i}`, { withReplies: false }]));
			void cacheService.userFollowingsCache.fetch;
			const spy = vi.spyOn(cacheService.userFollowingsCache, 'fetch').mockResolvedValueOnce({ ...many, [author.id]: { withReplies: false } });

			try {
				expect(searchableOf(await search(stranger))).toEqual(['followers', 'public']);
				const terms = JSON.stringify(es.lastQuery).match(/"terms":\{"userId":\[[^\]]*\]/g) ?? [];
				expect(terms.length).toBe(3);
			} finally {
				spy.mockRestore();
			}
		});
	});
});

describe('SearchService (SQL)', () => {
	let app: TestingModule;
	let service: SearchService;
	let idService: IdService;
	let notesRepository: NotesRepository;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let followingsRepository: FollowingsRepository;
	let noteReactionsRepository: NoteReactionsRepository;

	let author: MiUser;
	let searcher: MiUser;
	let reactor: MiUser;

	async function createUser() {
		const id = idService.gen();
		const un = secureRndstr(16);
		await usersRepository.insert({ id, username: un, usernameLower: un.toLowerCase(), host: null, isIndexable: true });
		await userProfilesRepository.insert({ userId: id });
		return await usersRepository.findOneByOrFail({ id });
	}

	async function createNote(data: Partial<MiNote>, user: MiUser): Promise<MiNote> {
		const id = idService.gen();
		await notesRepository.insert({
			id,
			text: `searchable_${id}`,
			userId: user.id,
			userHost: user.host,
			visibility: 'public',
			...data,
		});
		return await notesRepository.findOneByOrFail({ id });
	}

	async function follow(follower: MiUser, followee: MiUser) {
		await followingsRepository.insert({
			id: idService.gen(),
			followerId: follower.id,
			followeeId: followee.id,
			followerHost: null,
			followeeHost: null,
		});
	}

	async function react(user: MiUser, note: MiNote) {
		await noteReactionsRepository.insert({ id: idService.gen(), userId: user.id, noteId: note.id, reaction: '👍' });
	}

	async function search(note: MiNote, me: MiUser | null) {
		const notes = await service.searchNote(note.text ?? '', me, {}, { limit: 10 });
		return notes.map(n => n.id);
	}

	beforeAll(async () => {
		app = await Test
			.createTestingModule({
				imports: [
					GlobalModule,
					CoreModule,
				],
			})
			.compile();

		service = app.get(SearchService);
		idService = app.get(IdService);
		notesRepository = app.get(DI.notesRepository);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
		followingsRepository = app.get(DI.followingsRepository);
		noteReactionsRepository = app.get(DI.noteReactionsRepository);

		author = await createUser();
		searcher = await createUser();
		reactor = await createUser();

		app.enableShutdownHooks();
	});

	afterEach(async () => {
		await noteReactionsRepository.createQueryBuilder().delete().execute();
		await followingsRepository.createQueryBuilder().delete().execute();
		await notesRepository.createQueryBuilder().delete().execute();
	});

	afterAll(async () => {
		await usersRepository.delete({ id: author.id });
		await usersRepository.delete({ id: searcher.id });
		await usersRepository.delete({ id: reactor.id });
		await app.close();
	});

	describe('searchableBy: reacted', () => {
		test('投稿者が別のノートにリアクションしていても、リアクションしていない人は検索できない', async () => {
			const note = await createNote({ searchableBy: 'reacted' }, author);
			const other = await createNote({}, reactor);
			await react(author, other);
			// 他の人が他のノートにリアクションしていても関係ない
			await react(searcher, other);

			expect(await search(note, searcher)).not.toContain(note.id);
		});

		test('そのノートにリアクションした人は検索できる', async () => {
			const note = await createNote({ searchableBy: 'reacted' }, author);
			await react(reactor, note);

			expect(await search(note, reactor)).toContain(note.id);
			expect(await search(note, searcher)).not.toContain(note.id);
		});

		test('投稿者本人は検索でき、未ログインでは検索できない', async () => {
			const note = await createNote({ searchableBy: 'reacted' }, author);

			expect(await search(note, author)).toContain(note.id);
			expect(await search(note, null)).not.toContain(note.id);
		});
	});

	describe('searchableBy: followers', () => {
		test('投稿者をフォローしている人は検索できる', async () => {
			const note = await createNote({ searchableBy: 'followers' }, author);
			await follow(searcher, author);

			expect(await search(note, searcher)).toContain(note.id);
		});

		test('投稿者にフォローされているだけの人は検索できない', async () => {
			const note = await createNote({ searchableBy: 'followers' }, author);
			await follow(author, searcher);

			expect(await search(note, searcher)).not.toContain(note.id);
		});
	});

	test('searchableBy: limited は投稿者本人だけが検索できる', async () => {
		const note = await createNote({ searchableBy: 'limited' }, author);
		await follow(searcher, author);
		await react(searcher, note);

		expect(await search(note, author)).toContain(note.id);
		expect(await search(note, searcher)).not.toContain(note.id);
	});

	test('外部の検索索引を使わない構成では、ジョブを登録しない', async () => {
		const queueService = app.get(QueueService);
		void queueService.createSyncNoteIndexJob;
		const createJob = vi.spyOn(queueService, 'createSyncNoteIndexJob');

		await service.requestSyncNoteIndex('note-id');
		await service.syncNoteIndex('note-id');

		expect(createJob).not.toHaveBeenCalled();
	});
});
