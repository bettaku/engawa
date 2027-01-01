// SPDX-License-Identifier: AGPL-3.0-only
// Misskey のプロセスに先に読み込ませ、時計を固定する
const NOW = Date.UTC(2027, 0, 1);
const RealDate = Date;
globalThis.Date = class Date extends RealDate {
	constructor(...args) { super(...(args.length > 0 ? args : [NOW])); }
	static now() { return NOW; }
};
