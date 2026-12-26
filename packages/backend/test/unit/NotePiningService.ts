/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';
import { NotePiningService } from '@/core/NotePiningService.js';

describe('NotePiningService', () => {
	test('removePinnedは、ピン留めの削除が終わるまで待つ', async () => {
		let finishDelete = () => {};
		const deleting = new Promise<void>(resolve => { finishDelete = resolve; });
		const service = Object.assign(Object.create(NotePiningService.prototype), {
			notesRepository: { findOneBy: async () => ({ id: 'note', localOnly: true, visibility: 'public' }) },
			userNotePiningsRepository: { delete: () => deleting },
			userEntityService: { isLocalUser: () => true },
		}) as NotePiningService;

		const settled = vi.fn();
		const removing = service.removePinned({ id: 'user', host: null }, 'note').then(settled);
		await setImmediate();
		expect(settled).not.toHaveBeenCalled();

		finishDelete();
		await removing;
		expect(settled).toHaveBeenCalledOnce();
	});
});
