// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_sfx.cpp.

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import type { ModSample } from '../sample.ts';
import { ProTrackerPeriodTable } from '../tables.ts';
import { FileReader, saturateRoundUint32, spacePadded } from '../util.ts';
import { decodeMODPatternEntry, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 20, SAMPLE_HEADER_SIZE = 30;

/** Reads the header at the given position and returns the speed, or 0 if it is not valid. */
function readSpeed(file: FileReader, position: number, magic: string): number {
	if(!file.seek(position) || !file.canRead(HEADER_SIZE) || !file.magic(magic)) return 0;
	const speed = file.u16be();
	return speed >= 178 ? speed : 0;
}

/** Applies a sample header to the sample and returns the name. */
function readSampleHeader(file: FileReader, smp: ModSample, length: number): string {
	const h = file.struct(SAMPLE_HEADER_SIZE);
	const name = h.str(22);
	// For unlooped samples, this is quite frequently 2 bytes shorter than the sample data length (and the last two samples would cause a click to be heard)
	const oneshotLength = h.u16be();
	const finetune = h.u8(), volume = h.u8(), loopStart = h.u16be(), loopLength = h.u16be();
	smp.nLength = loopLength > 1 ? length : oneshotLength * 2;
	smp.nFineTune = MOD2XMFineTune(finetune);
	smp.nVolume = 4 * Math.min(volume, 64);
	if(smp.nLength) {
		smp.nLoopStart = Math.min(loopStart, smp.nLength - 1);
		smp.nLoopEnd = Math.min(loopStart + loopLength * 2, smp.nLength);
		if(smp.nLoopStart > smp.nLoopEnd || smp.nLoopEnd < 4 || smp.nLoopEnd - smp.nLoopStart < 4) smp.nLoopStart = smp.nLoopEnd = 0;
		if(smp.nLoopEnd > smp.nLoopStart) smp.setFlag(D.CHN_LOOP);
	}
	return name;
}

function clampSlideParam(value: number, lowNote: number, highNote: number): number {
	const first = 24 + D.NOTE_MIN, end = ProTrackerPeriodTable.length + first;
	if(lowNote >= highNote || lowNote < first || highNote < first || lowNote >= end || highNote >= end) return 0;
	// with a fixed speed of 6 ticks/row, and excluding the first row,
	// 1xx/2xx param has a max value of (low-high)/5 to avoid sliding too far
	return Math.min(value, Math.trunc((ProTrackerPeriodTable[lowNote - first] - ProTrackerPeriodTable[highNote - first]) / 5) & 0xFF);
}

/** SoundFX 1.x and 2.0 / MultiMedia Sound */
export function loadSFX(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	let numSamples = 15;
	let speed = readSpeed(file, 0x3C, 'SONG');
	if(!speed) {
		numSamples = 31;
		speed = readSpeed(file, 0x7C, 'SO31');
	}
	if(!speed) return null;
	file.seek(0);
	const lengths = file.array(numSamples, 'u32be');
	if(lengths.some(l => l > 131072)) return null;
	file.skip(HEADER_SIZE);

	const snd = create(D.MOD_TYPE_SFX, 4);
	snd.setNumSamples(numSamples);
	snd.Order.setDefaultTempo(saturateRoundUint32(((14565.0 * 122.0) / speed) * D.TEMPO_FRACT));
	snd.Order.setDefaultSpeed(6);
	snd.m_nMinPeriod = 14 * 4;
	snd.m_nMaxPeriod = 3424 * 4;
	snd.m_nSamplePreAmp = 64;
	setupMODPanning(snd);

	let invalidChars = 0;
	for(let i = 1; i <= numSamples; i++) {
		// Get rid of weird characters in sample names.
		const name = readSampleHeader(file, snd.Samples[i], lengths[i - 1]).replace(/[\x01-\x1F]/g, () => {
			invalidChars++;
			return ' ';
		});
		if(invalidChars >= 128) return null;
		snd.Samples[i].name = spacePadded(name);
	}

	// Broken conversions of the "Operation Stealth" soundtrack (BOND23 / BOND32)
	// There is a converter that shifts all note values except FFFD (empty note) to the left by 1 bit,
	// but it should not do that for FFFE (STP) notes - as a consequence, they turn into pattern breaks (FFFC).
	const fixPatternBreaks = snd.Samples[1].name === 'BASSE2.AMI' || snd.Samples[1].name === 'PRA1.AMI';

	if(!file.canRead(130)) return null;
	const numOrders = file.u8(), restartPos = file.u8();
	if(numOrders > 128) return null;
	const orders = file.bytes(128).subarray(0, numOrders);
	snd.Order.assignBytes(orders);
	snd.Order.restartPos = restartPos < numOrders ? restartPos : 0;
	const numPatterns = Math.max(-1, ...orders) + 1;
	// SFX v2 / MMS modules have 4 extra bytes here for some reason
	if(numSamples === 31) file.skip(4);

	const lastNote = new Uint8Array(4), slideTo = new Uint8Array(4), slideRate = new Uint8Array(4);
	let version = 0;
	const m = new ModCommand();

	const readEntry = (chn: number): void => {
		const data = file.exact(4);
		m.clear();
		if(data[0] === 0xFF) {
			lastNote[chn] = slideRate[chn] = 0;
			if(fixPatternBreaks && data[1] === 0xFC) data[1] = 0xFE;
			switch(data[1]) {
			case 0xFE: // STP (note cut)
				m.command = D.CMD_VOLUME;
				return;
			case 0xFD: // PIC (null)
				return;
			case 0xFC: // BRK (pattern break)
				m.command = D.CMD_PATTERNBREAK;
				version = 9;
				return;
			}
		}

		decodeMODPatternEntry(data, m);
		if(m.note !== D.NOTE_NONE) {
			lastNote[chn] = m.note;
			slideRate[chn] = 0;
			if(m.note < D.NOTE_MIDDLEC - 12) version = Math.max(version, 8);
		}

		const command = data[2] & 0x0F, param = data[3];
		if(command || param) {
			m.param = param;
			const volume = (snd.Samples[m.instr]?.nVolume ?? 256) >> 2;
			switch(command) {
			case 0x1: // Arpeggio
				m.command = D.CMD_ARPEGGIO;
				break;
			case 0x2: // Portamento (like Ultimate Soundtracker)
				if(param & 0xF0) m.setEffect(D.CMD_PORTAMENTODOWN, param >> 4);
				else if(param & 0x0F) m.setEffect(D.CMD_PORTAMENTOUP, param & 0x0F);
				break;
			case 0x3: // Enable LED filter
			case 0x4: // Disable LED filter
				// Give precedence to 7xy/8xy slides
				if(!slideRate[chn]) m.setEffect(D.CMD_MODCMDEX, command - 3);
				break;
			case 0x5: // Increase volume
			case 0x6: // Decrease volume
				if(!m.instr) break;
				m.setEffect(D.CMD_VOLUME, command === 0x5 ? Math.min(0x3F, (volume + param) & 0xFF) : Math.max(0, volume - param));
				// Give precedence to 7xy/8xy slides (and move this to the volume column)
				if(slideRate[chn]) {
					m.setVolume(D.VOLCMD_VOLUME, m.param);
					m.command = D.CMD_NONE;
				}
				break;
			case 0x7: // 7xy: Slide down x semitones at speed y
				slideTo[chn] = lastNote[chn] - (param >> 4);
				slideRate[chn] = param & 0x0F;
				m.setEffect(D.CMD_PORTAMENTODOWN, clampSlideParam(slideRate[chn], slideTo[chn], lastNote[chn]));
				break;
			case 0x8: // 8xy: Slide up x semitones at speed y
				slideTo[chn] = lastNote[chn] + (param >> 4);
				slideRate[chn] = param & 0x0F;
				m.setEffect(D.CMD_PORTAMENTOUP, clampSlideParam(slideRate[chn], lastNote[chn], slideTo[chn]));
				break;
			case 0x9: // 9xy: Auto slide
				version = Math.max(version, 8);
				break;
			}
		}

		// Continue 7xy/8xy slides if needed
		if(m.command === D.CMD_NONE && slideRate[chn]) {
			if(slideTo[chn]) {
				m.note = lastNote[chn] = slideTo[chn];
				m.param = slideRate[chn];
				slideTo[chn] = 0;
			}
			m.command = D.CMD_TONEPORTAMENTO;
		}
	};
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		for(let row = 0; row < 64; row++) {
			for(let chn = 0; chn < 4; chn++) {
				readEntry(chn);
				pattern.set(row, chn, m);
			}
		}
	}

	for(let i = 1; i <= numSamples; i++) {
		if(lengths[i - 1]) readSample(snd.Samples[i], file.chunk(lengths[i - 1]), { bits: 8, stereo: false, encoding: 'signed' });
	}

	snd.formatName = numSamples === 15 ? `SoundFX 1.${version}` : 'SoundFX 2.0 / MultiMedia Sound';
	snd.formatType = numSamples === 15 ? 'sfx' : 'sfx2';
	snd.charset = 'amiga_no_c1';
	return snd;
}
