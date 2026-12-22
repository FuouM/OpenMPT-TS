// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ptm.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, hex, nullTerminated } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_TYPE_MASK = 0x03, SMP_PCM = 0x01, SMP_LOOP = 0x04, SMP_PINGPONG = 0x08, SMP_16BIT = 0x10;

/** Effects from 0x10 on */
const EFFECTS: readonly number[] = [
	D.CMD_GLOBALVOLUME, D.CMD_RETRIG, D.CMD_FINEVIBRATO, D.CMD_NOTESLIDEUP, D.CMD_NOTESLIDEDOWN, D.CMD_NOTESLIDEUPRETRIG,
	D.CMD_NOTESLIDEDOWNRETRIG, D.CMD_REVERSEOFFSET,
];

export function loadPTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(608)) return null;
	const name = file.str(28), dosEOF = file.u8(), versionLo = file.u8(), versionHi = file.u8();
	file.skip(1);
	const numOrders = file.u16(), numSamples = file.u16(), numPatterns = file.u16(), numChannels = file.u16(), flags = file.u16();
	file.skip(2);
	const magic = file.str(4);
	file.skip(16);
	const chnPan = file.bytes(32), orders = file.bytes(256), patOffsets = file.array(128, 'u16');
	if(magic !== 'PTMF' || dosEOF !== 26 || versionHi > 2 || flags !== 0 || !numChannels || numChannels > 32 || !numOrders || numOrders > 256
		|| !numSamples || numSamples > 255 || !numPatterns || numPatterns > 128 || !file.canRead(numSamples * 80)) return null;

	const snd = create(D.MOD_TYPE_PTM, numChannels);
	snd.m_songName = nullTerminated(name);
	snd.formatName = 'PolyTracker';
	snd.formatType = 'ptm';
	snd.trackerName = `PolyTracker ${versionHi}.${hex(versionLo, 2)}`;
	snd.charset = 'cp437';
	snd.SetMixLevels(D.MixLevels.CompatibleFT2);
	snd.m_SongFlags = D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS;
	snd.Order.assignBytes(orders.subarray(0, numOrders), 0xFF, 0xFE);
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = ((chnPan[i] & 0x0F) << 4) + 4));

	const sampleHeaders = file.chunk(numSamples * 80);
	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const h = sampleHeaders.chunk(80), smp = snd.Samples[i];
		const smpFlags = h.u8();
		smp.filename = nullTerminated(h.str(12));
		smp.nVolume = Math.min(h.u8(), 64) * 4;
		smp.nC5Speed = h.u16() * 2;
		h.skip(2);
		const dataOffset = h.u32(), length = h.u32(), loopStart = h.u32();
		let loopEnd = h.u32();
		h.skip(14);
		smp.name = nullTerminated(h.str(28));
		if((smpFlags & SMP_TYPE_MASK) !== SMP_PCM) continue;
		if(loopEnd > loopStart) loopEnd--;
		// 16-bit samples also use byte units
		const shift = smpFlags & SMP_16BIT ? 1 : 0;
		smp.nLength = length >>> shift;
		smp.nLoopStart = loopStart >>> shift;
		smp.nLoopEnd = loopEnd >>> shift;
		smp.setFlag(D.CHN_LOOP, (smpFlags & SMP_LOOP) !== 0);
		smp.setFlag(D.CHN_PINGPONGLOOP, (smpFlags & SMP_PINGPONG) !== 0);
		if(smp.nLength && file.seek(dataOffset)) readSample(smp, file, { bits: shift ? 16 : 8, stereo: false, encoding: shift ? 'delta8to16' : 'delta' });
	}

	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		if(patOffsets[pat] === 0 || !file.seek(patOffsets[pat] << 4)) continue;
		for(let row = 0; row < 64 && file.canRead(1);) {
			const b = file.u8();
			if(b === 0) {
				row++;
				continue;
			}
			const chn = b & 0x1F;
			if(chn < numChannels) pattern.get(row, chn, m);
			else m.clear();
			if(b & 0x20) {
				[m.note, m.instr] = file.exact(2);
				if(m.note === 254) m.note = D.NOTE_NOTECUT;
				else if(m.note > 120) m.note = D.NOTE_NONE;
			}
			if(b & 0x40) {
				const [command, param] = file.exact(2);
				// Beware: Effect letters are as in MOD, but portamento and volume slides behave like in S3M (i.e. fine slides share the same effect letters)
				if(command < 0x10) convertModCommand(m, command, param);
				else m.setEffect(EFFECTS[command - 0x10] ?? D.CMD_NONE, param);
				// Don't be surprised about the strange formula, this is directly translated from original disassembly...
				if(m.command === D.CMD_PANNING8) m.setEffect(D.CMD_S3MCMDEX, 0x80 | ((Math.max(m.param >> 3, 1) - 1) & 0x0F));
				else if(m.command === D.CMD_GLOBALVOLUME) m.param = Math.min(m.param, 0x40) * 2;
			}
			if(b & 0x80) m.setVolume(D.VOLCMD_VOLUME, file.u8());
			if(chn < numChannels) pattern.set(row, chn, m);
		}
	}
	return snd;
}
