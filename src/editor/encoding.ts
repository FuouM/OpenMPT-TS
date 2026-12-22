// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Character sets of the texts in saved modules.

import { type Charset, decodeText, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';

/** Character set that is assumed when a file written by this program is loaded. Older programs have used others for the same formats. */
export const savedCharset = (type: number): Charset => (type === D.MOD_TYPE_MOD ? 'amiga_no_c1' : 'windows-1252');

/** Runs `fn` while all texts of the module have another character set. */
export function withCharset<T>(snd: SoundFile, charset: Charset, fn: () => T): T {
	const { charset: old } = snd, undo: (() => void)[] = [];
	if(old === charset) return fn();
	const recode = <K extends string>(owner: Record<K, string> | null | undefined, ...keys: K[]): void => {
		for(const key of keys) {
			const text = owner?.[key];
			if(!owner || !text || !/[\x80-\xFF]/.test(text)) continue;
			undo.push(() => { owner[key] = text; });
			owner[key] = text.replace(/[\x80-\xFF]+/g, part => encodeText(decodeText(part, old as Charset), charset));
		}
	};
	try {
		recode(snd, 'm_songName', 'm_songMessage');
		for(const chn of snd.ChnSettings) recode(chn, 'szName');
		for(const smp of snd.Samples) recode(smp, 'name', 'filename');
		for(const ins of snd.Instruments) recode(ins, 'name', 'filename');
		for(const pat of snd.Patterns) recode(pat, 'name');
		for(const plug of snd.m_MixPlugins) recode(plug, 'name');
		return fn();
	} finally {
		for(const restore of undo) restore();
	}
}
