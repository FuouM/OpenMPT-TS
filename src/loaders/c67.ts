// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_c67.cpp (CDFM Composer).
// C67 is the composer format; 670 files can be converted back to C67 using the converter that comes with CDFM.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { reorderOPLPatch } from './667.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

/**
 * CDFM uses a linear volume scale for FM instruments. ScreamTracker, on the other hand, directly uses the OPL chip's logarithmic volume scale.
 * Neither FM nor PCM instruments can be fully muted in CDFM.
 */
const FM_VOLUME = [
	0x08, 0x10, 0x18, 0x20, 0x28, 0x2C, 0x30, 0x34,
	0x36, 0x38, 0x3A, 0x3C, 0x3D, 0x3E, 0x3F, 0x40,
];
const translateVolume = (m: ModCommand, volume: number, isFM: boolean): void =>
	m.setVolume(D.VOLCMD_VOLUME, isFM ? FM_VOLUME[volume & 0x0F] : 4 + (volume & 0x0F) * 4);

export function loadC67(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(1954)) return null;
	const speed = file.u8(), restartPos = file.u8();
	if(speed < 1 || speed > 15) return null;
	const names = Array.from({ length: 32 }, () => file.str(13));
	const samples = Array.from({ length: 32 }, () => ({ unknown: file.u32(), length: file.u32(), loopStart: file.u32(), loopEnd: file.u32() }));
	const fmNames = Array.from({ length: 32 }, () => file.str(13));
	const fmInstr = Array.from({ length: 32 }, () => file.bytes(11));
	const orders = file.bytes(256);
	if(orders.some(ord => ord >= 128 && ord !== 0xFF)) return null;
	for(let i = 0; i < 32; i++) {
		const { unknown, length, loopStart, loopEnd } = samples[i], fm = fmInstr[i];
		if(names[i][12] !== '\0' || unknown !== 0 || length > 0xFFFFF || fmNames[i][12] !== '\0') return null;
		if((fm[0] & 0xF0) || (fm[5] & 0xFC) || (fm[10] & 0xFC)) return null; // No OPL3
		if(length !== 0 && loopEnd < 0xFFFFF && (loopEnd > length || loopStart > loopEnd)) return null;
	}
	if(!samples.some(s => s.length !== 0) && !fmInstr.some(fm => fm.some(b => b !== 0))) return null;
	if(!file.canRead(1024)) return null;
	const patOffsets = file.array(128, 'u32'), patLengths = file.array(128, 'u32');
	for(let pat = 0; pat < 128; pat++) {
		if(patOffsets[pat] > 0xFFFFFF
			|| patLengths[pat] < 3      // Smallest well-formed pattern consists of command 0x40 followed by command 0x60
			|| patLengths[pat] > 0x1000 // Any well-formed pattern is smaller than this
			|| data.length < 2978 + patOffsets[pat] + patLengths[pat]) return null;
	}

	const snd = create(D.MOD_TYPE_S3M, 4 + 9);
	snd.formatName = 'CDFM';
	snd.formatType = 'c67';
	snd.trackerName = 'Composer 670';
	snd.charset = 'cp437';

	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(143);
	snd.Order.restartPos = restartPos;
	snd.m_playBehaviour[D.kOPLBeatingOscillators] = 1;
	snd.m_SongFlags |= D.SONG_IMPORTED;

	// Pan PCM channels only
	for(let chn = 0; chn < 4; chn++) snd.ChnSettings[chn].nPan = chn & 1 ? 192 : 64;

	snd.setNumSamples(64);
	for(let i = 0; i < 32; i++) {
		const smp = snd.Samples[i + 1], { length, loopStart, loopEnd } = samples[i];
		smp.name = nullTerminated(names[i]);
		smp.nLength = length;
		if(loopEnd <= length) {
			smp.nLoopStart = loopStart;
			smp.nLoopEnd = loopEnd;
			smp.uFlags = D.CHN_LOOP;
		}
		smp.nC5Speed = 8287;

		const fmSmp = snd.Samples[i + 33];
		fmSmp.name = nullTerminated(fmNames[i]);
		fmSmp.SetAdlib(true, reorderOPLPatch(fmInstr[i]));
	}

	snd.Order.assignBytes(orders, 0xFF);
	const m = new ModCommand();
	for(let pat = 0; pat < 128; pat++) {
		file.seek(2978 + patOffsets[pat]);
		const patChunk = file.chunk(patLengths[pat]);
		const pattern = snd.insertPattern(pat, 64);
		let row = 0;
		while(row < 64 && patChunk.canRead(1)) {
			const cmd = patChunk.u8();
			if(cmd <= 0x0C) {
				// Note, instrument, volume
				const [note, instrVol] = patChunk.exact(2);
				const isFM = cmd >= 4;
				pattern.get(row, cmd, m);
				m.note = D.NOTE_MIN + (isFM ? 12 : 36) + (note & 0x0F) + ((note >> 4) & 0x07) * 12;
				m.instr = (isFM ? 33 : 1) + (instrVol >> 4) + ((note & 0x80) >> 3);
				translateVolume(m, instrVol, isFM);
				pattern.set(row, cmd, m);
			} else if(cmd >= 0x20 && cmd <= 0x2C) {
				translateVolume(pattern.get(row, cmd - 0x20, m), patChunk.u8(), cmd >= 0x24);
				pattern.set(row, cmd - 0x20, m);
			} else if(cmd === 0x40) {
				// Delay (row done)
				row += patChunk.u8();
			} else if(cmd === 0x60) {
				// End of pattern
				if(row > 0) {
					pattern.get(row - 1, 0, m).command = D.CMD_PATTERNBREAK;
					pattern.set(row - 1, 0, m);
				}
				break;
			} else {
				return null;
			}
		}
	}
	for(let i = 1; i <= 32; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'unsigned' });
	return snd;
}
