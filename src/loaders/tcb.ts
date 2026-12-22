// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_tcb.cpp.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, spacePadded } from '../util.ts';
import { setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

export function loadTCB(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(144)) return null;
	// "AN COOL!" is used by early beta versions. Not even TCB Tracker 1.0 can read these files.
	const magic = file.str(8), newFormat = magic === 'AN COOL.';
	if(!newFormat && magic !== 'AN COOL!') return null;
	const numPatterns = file.u32be(), tempo = file.u8(), unused1 = file.u8(), orders = file.bytes(128), numOrders = file.u8(), unused2 = file.u8();
	if(tempo > 15 || unused1 || numOrders > 127 || unused2 || numPatterns > 128 || orders.some(o => o >= 128)) return null;
	// Instrument names, Amiga flag, special values and patterns
	if(!file.canRead(16 * 8 + (newFormat ? 2 + 32 : 0) + numPatterns * 512)) return null;
	const amigaFreqs = newFormat ? file.u16be() : 0;
	if(amigaFreqs > 1) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	setupMODPanning(snd);
	snd.Order.setDefaultSpeed(16 - tempo);
	snd.Order.assignBytes(orders.subarray(0, Math.max(1, numOrders)));
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.m_playBehaviour[D.kApplyUpperPeriodLimit] = 1;
	const names = Array.from({ length: 16 }, () => file.str(8));
	const specialValues = newFormat ? file.array(16, 'i16be') : new Array<number>(16).fill(0);
	snd.m_nMinPeriod = (amigaFreqs ? 113 : 92) * 4;
	snd.m_nMaxPeriod = (amigaFreqs ? 856 : 694) * 4;

	const noteOffset = amigaFreqs ? 0 : 3;
	for(let pat = 0; pat < numPatterns; pat++) {
		let valid = true;
		snd.insertPattern(pat, 64).forEach(m => {
			const note = file.u8(), instrEffect = file.u8(), effect = instrEffect & 0x0F;
			if(note >= 0x10 && note <= 0x3B) {
				m.note = D.NOTE_MIDDLEC - 24 + (note >> 4) * 12 + (note & 0x0F) + noteOffset;
				m.instr = (instrEffect >> 4) + 1;
			} else if(note) {
				valid = false;
			}
			if(effect === 0x0B || effect === 0x0C) { // Interrupt sample / Continue sample after interrupt
				m.setVolume(D.VOLCMD_PLAYCONTROL, (specialValues[0x0B] === 2 ? 5 : 0) + effect - 0x0B);
			} else if(effect === 0x0D) { // End Pattern
				m.setEffect(D.CMD_PATTERNBREAK, 0);
			} else if(effect > 0 && effect < 0x0E && specialValues[effect]) { // Pitch Bend
				const value = specialValues[effect];
				m.setEffect(value > 0 ? D.CMD_PORTAMENTODOWN : D.CMD_PORTAMENTOUP, Math.min((Math.abs(value) + 16) >> 5, 255));
			}
		});
		if(!valid) return null;
	}

	const sampleStart = file.position;
	file.skip(4); // Size of remaining data
	const headers1 = file.chunk(16 * 4), headers2 = file.chunk(16 * 8);
	snd.setNumSamples(16);
	for(let i = 1; i <= 16; i++) {
		const smp = snd.Samples[i];
		smp.nVolume = Math.min(headers1.u8(), 127) * 2;
		headers1.skip(1); // Empty value according to docs
		smp.nLoopStart = headers1.u16be(); // Counted from the end of the sample
		const offset = headers2.u32be();
		smp.nLength = headers2.u32be();
		if(smp.nLoopStart && smp.nLoopStart < smp.nLength) {
			smp.nLoopEnd = smp.nLength;
			smp.nLoopStart = smp.nLength - smp.nLoopStart;
			smp.setFlag(D.CHN_LOOP);
		}
		if(!amigaFreqs) smp.nFineTune = 5 * 16;
		if(smp.nLength > 1 && file.seek(sampleStart + offset)) readSample(smp, file, { bits: 8, stereo: false, encoding: 'unsigned' });
		smp.name = spacePadded(names[i - 1]);
	}

	snd.formatName = newFormat ? 'TCB Tracker' : 'TCB Tracker (Beta Format)';
	// The official file extension is MOD, but all major archives use TCB instead.
	snd.formatType = 'tcb';
	snd.trackerName = newFormat ? 'TCB Tracker 1.0 - 2.0' : 'TCB Tracker Beta';
	snd.charset = 'atari_st';
	return snd;
}
