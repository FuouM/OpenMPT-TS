// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_unic.cpp.

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, spacePadded, toInt16 } from '../util.ts';
import { convertModCommand, convertMODSample, countInvalidChars, type MODSampleHeader, parseMODSampleHeader, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const PATTERNS_OFFSET = 1084, PATTERN_SIZE = 64 * 4 * 3;

/** Unlike in ProTracker, the finetune is a 16-bit number at the end of the name. */
const getFinetune = (h: MODSampleHeader): number => toInt16((h.name.charCodeAt(20) << 8) | h.name.charCodeAt(21));

function validateSampleHeader(h: MODSampleHeader): boolean {
	const finetune = getFinetune(h);
	if(countInvalidChars(h.name.slice(0, 20))) return false;
	if(finetune < -42 || finetune > 8) return false; // African Dreams.unic has finetune = -42
	if(h.finetune !== 0 || h.volume > 64) return false;
	if(h.length >= 0x8000 || h.loopStart >= 0x8000 || h.loopLength >= 0x8000) return false;
	if(!h.length && (h.loopStart > 0 || h.loopLength > 1 || finetune !== 0)) return false;
	return !h.length || h.length >= h.loopStart + h.loopLength;
}

const getInstrument = (d: Uint8Array): number => ((d[0] >> 2) & 0x30) | (d[1] >> 4);

function validatePatternEntry(d: Uint8Array, lastSample: number): boolean {
	const command = d[1] & 0x0F, param = d[2];
	if(d[0] > 0x74 || (d[0] & 0x3F) > 0x24) return false;
	// Mastercoma.unic has volume values > 64
	if((command === 0x0C && param > 80) || (command === 0x0B && param > 0x7F) || (command === 0x0D && param > 0x40)) return false;
	return getInstrument(d) <= lastSample;
}

export function loadUNIC(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(PATTERNS_OFFSET + PATTERN_SIZE)) return null;
	file.seek(1080);
	if(!['M.K.', 'UNIC', '\0\0\0\0'].includes(file.str(4))) return null;
	file.seek(0);
	const title = file.str(20);
	if(countInvalidChars(title)) return null;

	const headers: MODSampleHeader[] = [];
	let totalSampleSize = 0, lastSample = 0;
	for(let i = 1; i <= 31; i++) {
		const h = parseMODSampleHeader(file.bytes(30));
		if(!validateSampleHeader(h)) return null;
		totalSampleSize += h.length * 2;
		if(h.length) lastSample = i;
		headers.push(h);
	}
	if(totalSampleSize < 256) return null;

	const numOrders = file.u8();
	file.skip(1);
	const orderList = file.bytes(128);
	if(!numOrders || numOrders >= 128) return null;
	if(orderList.some((pat, i) => pat >= 128 || (i > numOrders + 1 && pat !== 0))) return null;
	const numPatterns = Math.max(...orderList) + 1;

	// Validate patterns first to avoid doing unnecessary work if this is a real ProTracker M.K. file
	file.seek(PATTERNS_OFFSET);
	if(!file.canRead(numPatterns * PATTERN_SIZE)) return null;
	let numNotes = 0, allInstrs = 0;
	for(let i = 0; i < numPatterns * 64 * 4; i++) {
		const d = file.bytes(3);
		if(!validatePatternEntry(d, lastSample)) return null;
		if(d[0] & 0x3F) numNotes++;
		allInstrs |= getInstrument(d);
	}
	if((numNotes & 0xFFFF) < 16 || !allInstrs || !file.canRead(totalSampleSize)) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	file.seek(PATTERNS_OFFSET);
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		for(let i = 0; i < 256; i++) {
			const d = file.bytes(3), note = d[0] & 0x3F;
			m.note = note ? D.NOTE_MIDDLEC - 13 + note : D.NOTE_NONE;
			m.instr = getInstrument(d);
			convertModCommand(m, d[1] & 0x0F, d[2]);
			pattern.set(i >> 2, i & 3, m);
		}
	}

	snd.setNumSamples(31);
	for(let i = 1; i <= 31; i++) {
		const h = headers[i - 1], smp = snd.Samples[i];
		convertMODSample(h, smp, true);
		smp.nFineTune = MOD2XMFineTune(-getFinetune(h));
		// Metal Jumpover.unic (and various other files) has incorrect loop starts expressed as DWORDs
		// But for the flute sample African Dreams.unic this fix doesn't seem to be quite right
		const sum = smp.nLoopStart + smp.nLoopEnd;
		if(smp.uFlags & D.CHN_LOOP && smp.nLoopStart > 0 && sum >= smp.nLength - 2 && sum <= smp.nLength) {
			smp.nLoopEnd = sum;
			smp.nLoopStart *= 2;
		}
		smp.name = spacePadded(h.name.slice(0, 20));
		readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
	}

	setupMODPanning(snd);
	snd.Order.assignBytes(orderList.subarray(0, numOrders));
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 856 * 4;
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_PT_MODE | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	snd.m_playBehaviour[D.kMODOneShotLoops] = 0;
	snd.m_playBehaviour[D.kMODIgnorePanning] = snd.m_playBehaviour[D.kMODSampleSwap] = 1;
	snd.m_songName = spacePadded(title);
	snd.formatName = 'UNIC Tracker';
	snd.formatType = 'unic';
	snd.charset = 'amiga_no_c1';
	return snd;
}
