// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_667.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, spacePadded } from '../util.ts';
import type { ModuleFactory } from './types.ts';

/** Reorders the patch bytes of CDFM and Composer 667 (interleaves modulator and carrier). */
export const reorderOPLPatch = (fm: Uint8Array): Uint8Array =>
	Uint8Array.of(fm[1], fm[6], fm[2], fm[7], fm[3], fm[8], fm[4], fm[9], fm[5], fm[10], fm[0], 0);

export function load667(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(772) || !file.magic('gf')) return null;
	const names = Array.from({ length: 64 }, () => file.str(8));
	const speed = file.u8(), numOrders = file.u8();
	const patOffsets = file.array(128, 'u16'); // Relative to end of instrument definitions
	if(speed < 1 || speed > 15 || numOrders > 128) return null;
	if(names.some(name => /[\0-\x1F]/.test(name))) return null;
	if(patOffsets.some((offset, i) => i > 0 && offset <= patOffsets[i - 1])) return null;
	if(!file.canRead(numOrders + 64 * 11)) return null;

	const snd = create(D.MOD_TYPE_S3M, 18), numChannels = snd.GetNumChannels();
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.Order.setDefaultTempoInt(150);
	snd.Order.setDefaultSpeed(speed);
	snd.Order.assignBytes(file.bytes(numOrders));
	if(snd.Order.orders.some(pat => pat >= 128)) return null;

	snd.setNumSamples(64);
	for(let i = 1; i <= 64; i++) {
		snd.Samples[i].SetAdlib(true, reorderOPLPatch(file.bytes(11)));
		snd.Samples[i].name = spacePadded(names[i - 1]);
	}

	const patternStart = file.position;
	const m = new ModCommand();
	let leftChn = false, rightChn = false;
	for(let pat = 0; pat < 128; pat++) {
		// 4674 bytes is the largest sensible pattern size (every cell is written to exactly once + jump at end of pattern)
		const patData = file.sub(patternStart + patOffsets[pat], 4674);
		if(!patData.length) break;
		const pattern = snd.insertPattern(pat, 32);
		let row = 0;
		while(patData.canRead(1)) {
			const b = patData.u8();
			if(b === 0xFF) {
				// End of row
				const skip = patData.u8();
				row += skip;
				if(row >= 32 || skip === 0) break;
			} else if(b === 0xFE) {
				const [chn, instr] = patData.exact(2);
				if(chn >= numChannels || instr > 63) return null;
				pattern.get(row, chn, m).instr = instr + 1;
				pattern.set(row, chn, m);
			} else if(b === 0xFD) {
				const [chn, vol] = patData.exact(2);
				if(chn >= numChannels || vol > 63) return null;
				pattern.get(row, chn, m).setVolume(D.VOLCMD_VOLUME, 63 - vol);
				pattern.set(row, chn, m);
			} else if(b === 0xFC || b === 0xFB) {
				const isJump = b === 0xFC;
				pattern.get(row, 0, m).setEffect(isJump ? D.CMD_POSITIONJUMP : D.CMD_PATTERNBREAK, isJump ? patData.u8() : 0);
				pattern.set(row, 0, m);
			} else if(b < numChannels) {
				const note = patData.u8();
				if(note >= 0x7C) return null;
				pattern.get(row, b, m).note = D.NOTE_MIN + 12 + (note & 0x0F) + (note >> 4) * 12;
				pattern.set(row, b, m);
				if(b & 1) rightChn = true;
				else leftChn = true;
			} else {
				return null;
			}
		}
	}
	if(leftChn && rightChn) snd.ChnSettings.forEach((chn, i) => (chn.nPan = i & 1 ? 256 : 0));

	snd.formatName = snd.trackerName = 'Composer 667';
	snd.formatType = '667';
	snd.charset = 'cp437';
	return snd;
}
