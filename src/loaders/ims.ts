// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ims.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { convertModCommand, convertMODSample, countInvalidChars, invalidByteScore, parseMODSampleHeader } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 1084, PATTERN_SIZE = 64 * 4 * 3;

export function loadIMS(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE)) return null;
	const songName = file.str(20);
	if(countInvalidChars(songName)) return null;
	const headers = Array.from({ length: 31 }, () => parseMODSampleHeader(file.bytes(30)));
	if(headers.some(h => h.length > 0x8000 || h.finetune || invalidByteScore(h)) || !headers.some(h => h.length)) return null;
	const numOrders = file.u8(), restartPos = file.u8(), orderList = file.bytes(128);
	if(!numOrders || numOrders > 128 || restartPos > numOrders) return null;
	const sampleDataOffset = file.u32be();
	const numPatterns = (sampleDataOffset - HEADER_SIZE) / PATTERN_SIZE;
	if(numPatterns <= 0 || !Number.isInteger(numPatterns) || numPatterns > 128) return null;
	if(orderList.some(pat => pat >= numPatterns) || file.length < sampleDataOffset) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	snd.m_SongFlags |= D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 1712 * 4;
	snd.m_songName = nullTerminated(songName);
	snd.Order.assignBytes(orderList.subarray(0, numOrders));
	snd.Order.restartPos = restartPos;
	snd.setNumSamples(31);
	headers.forEach((h, i) => {
		convertMODSample(h, snd.Samples[i + 1], true);
		snd.Samples[i + 1].name = nullTerminated(h.name);
	});

	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		for(let i = 0; i < 256; i++) {
			const d = file.bytes(3), note = d[0] & 0x3F;
			if(note >= 48 && note !== 63) return null;
			m.note = note < 48 ? D.NOTE_MIDDLEC - 24 + note : D.NOTE_NONE;
			m.instr = ((d[0] & 0xC0) >> 2) | (d[1] >> 4);
			if(m.instr > 31) return null;
			convertModCommand(m, d[1] & 0x0F, d[2]);
			pattern.set(i >> 2, i & 3, m);
		}
	}
	for(let i = 1; i <= 31; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'signed' });

	snd.formatName = 'Images Music System';
	snd.formatType = 'ims';
	snd.charset = 'amiga_no_c1';
	return snd;
}
