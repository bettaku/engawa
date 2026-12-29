/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import UploadFromUrl from '@/server/api/endpoints/drive/files/upload-from-url.js';
import { StatusError } from '@/misc/status-error.js';
import type { MiLocalUser } from '@/models/User.js';

const url = 'https://example.com/192.jpg';
const user = { id: 'user1' } as MiLocalUser;

function fixture() {
	const uploadFromUrl = vi.fn().mockResolvedValue({ id: 'file1' });
	const pack = vi.fn().mockResolvedValue({ id: 'file1', name: '192.jpg' });
	const publishMainStream = vi.fn();
	const error = vi.fn();
	const endpoint = new UploadFromUrl(
		{ pack } as never,
		{ uploadFromUrl } as never,
		{ publishMainStream } as never,
		{ logger: { error } } as never,
	);
	const exec = () => endpoint.exec({ url, marker: 'marker1' }, user, null, null);
	return { uploadFromUrl, pack, publishMainStream, error, exec };
}

describe('drive/files/upload-from-url', () => {
	const onUnhandledRejection = vi.fn();

	beforeEach(() => {
		onUnhandledRejection.mockReset();
		process.on('unhandledRejection', onUnhandledRejection);
	});

	afterEach(() => {
		process.off('unhandledRejection', onUnhandledRejection);
	});

	/** unhandledRejectionはマイクロタスクを処理し終えてから届くので、次のマクロタスクまで待つ */
	const settle = () => new Promise(resolve => setTimeout(resolve, 10));

	test('完了をストリームで知らせる', async () => {
		const f = fixture();
		await f.exec();
		await settle();

		expect(f.publishMainStream).toHaveBeenCalledExactlyOnceWith('user1', 'urlUploadFinished', {
			marker: 'marker1',
			file: { id: 'file1', name: '192.jpg' },
		});
		expect(f.error).not.toHaveBeenCalled();
	});

	test.each(['uploadFromUrl', 'pack'] as const)('%s の失敗をログに残し、処理されないPromiseの失敗にしない', async (failing) => {
		const f = fixture();
		const err = new StatusError('503 Backend.max_conn reached', 503, 'Backend.max_conn reached');
		f[failing].mockRejectedValue(err);

		await expect(f.exec()).resolves.toBeUndefined();
		await settle();

		expect(onUnhandledRejection).not.toHaveBeenCalled();
		expect(f.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('503 Backend.max_conn reached'), { url, userId: 'user1', e: err });
		expect(f.publishMainStream).not.toHaveBeenCalled();
	});
});
