// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_stm.cpp: STM (Scream Tracker 2) and STX (Scream Tracker Music Interface Kit - a mixture of STM and S3M).

import * as D from '../defs.ts';
import { ConvertST2Tempo } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import type { ModSequence } from '../sequence.ts';
import { clamp, FileReader, idiv, nullTerminated } from '../util.ts';
import { convertS3MSample, readS3MSampleHeader, s3mSampleFormat } from './s3m.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

/**
 * Tracker string can be anything really (ST2 and ST3 won't check it), but we do not want to generate too many false positives here,
 * as STM already has very few magic bytes anyway. Magic bytes that have been found in the wild are !Scream!, BMOD2STM, WUZAMOD! and SWavePro.
 */
const isValidTrackerName = (name: string): boolean => /^[\x20-\x7E]*$/.test(name);
/** 0x58 may be a placeholder value in earlier ST2 versions. */
const isValidGlobalVolume = (volume: number): boolean => volume <= 64 || volume === 0x58;

function validateOrderList(order: ModSequence): boolean {
	// 99 is regular, sometimes a single 255 entry can be found too
	order.replace(99, D.PATTERNINDEX_INVALID);
	order.replace(255, D.PATTERNINDEX_INVALID);
	return order.orders.every(pat => pat <= 63 || pat === D.PATTERNINDEX_INVALID);
}

/** ST2 versions before 2.21 use a decimal tempo. */
const convertOldTempo = (tempo: number): number => ((idiv(tempo, 10) << 4) + (tempo % 10)) & 0xFF;

const EFFECTS: readonly number[] = [
	D.CMD_NONE, D.CMD_SPEED, D.CMD_POSITIONJUMP, D.CMD_PATTERNBREAK,             // .ABC
	D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTODOWN, D.CMD_PORTAMENTOUP, D.CMD_TONEPORTAMENTO, // DEFG
	D.CMD_VIBRATO, D.CMD_TREMOR, D.CMD_ARPEGGIO, D.CMD_NONE,                     // HIJK
	D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE,                              // LMNO
	// KLMNO can be entered in the editor but don't do anything
];

/** Position jump that takes effect at the end of the current pattern. */
interface PendingBreak {
	pos: number;
	/** Candidate row for inserting the pattern break */
	row: number;
}

function convertCommand(m: ModCommand, command: number, param: number, row: number, verMinor: number, pending: PendingBreak): void {
	m.setEffect(EFFECTS[command & 0x0F], param);
	switch(m.command) {
	case D.CMD_VOLUMESLIDE:
		// Lower nibble always has precedence, and there are no fine slides.
		m.param &= param & 0x0F ? 0x0F : 0xF0;
		break;
	case D.CMD_PATTERNBREAK:
		m.param = ((param & 0xF0) * 10 + (param & 0x0F)) & 0xFF;
		if(pending.pos !== D.ORDERINDEX_INVALID && m.param === 0) {
			// Merge Bxx + C00 into just Bxx
			m.setEffect(D.CMD_POSITIONJUMP, pending.pos);
			pending.pos = D.ORDERINDEX_INVALID;
		}
		pending.row = Math.min(pending.row, row);
		break;
	case D.CMD_POSITIONJUMP:
		// This effect is also very weird.
		// Bxx doesn't appear to cause an immediate break -- it merely sets the next order for when the pattern ends
		// (either by playing it all the way through, or via Cxx effect)
		pending.pos = param;
		pending.row = 63;
		m.command = D.CMD_NONE;
		break;
	case D.CMD_TREMOR:
		// this actually does something with zero values, and has no effect memory. which makes SENSE for old-effects tremor,
		// but ST3 went and screwed it all up by adding an effect memory and IT followed that, and those are much more popular
		// than STM so we kind of have to live with this effect being broken... oh well. not a big loss.
		break;
	case D.CMD_SPEED:
		if(verMinor < 21) m.param = convertOldTempo(param);
		if(!m.param) m.command = D.CMD_NONE;
		break;
	default:
		// Anything not listed above is a no-op if there's no value, as ST2 doesn't have effect memory.
		if(!param) m.command = D.CMD_NONE;
	}
}

function setDefaultTempo(snd: SoundFile, tempo: number): void {
	tempo ||= 0x60;
	snd.Order.setDefaultTempo(ConvertST2Tempo(tempo));
	snd.Order.setDefaultSpeed(tempo >> 4);
}

function trackerName(magic: string, verMajor: number, verMinor: number): string {
	switch(magic) {
	case '!Scream!': return `Scream Tracker ${verMinor >= 21 ? '2.2 - 2.3' : `${verMajor}.${String(verMinor).padStart(2, '0')}`} or compatible`;
	case 'BMOD2STM': return 'BMOD2STM';
	case 'WUZAMOD!': return 'Wuzamod';
	case 'SWavePro': return 'SoundWave Pro';
	default: return 'Unknown';
	}
}

export function loadSTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(48)) return null;
	const songName = file.str(20), magic = file.str(8);
	const dosEof = file.u8(); // ST2 ignores this, ST3 doesn't. Broken versions of putup10.stm / putup11.stm have dosEof = 2.
	const fileType = file.u8(); // 1 = song, 2 = module (only 2 is supported, of course) :)
	const verMajor = file.u8(), verMinor = file.u8(), initTempo = file.u8(), numPatterns = file.u8(), globalVolume = file.u8();
	file.skip(13);
	if(fileType !== 2 || (dosEof !== 0x1A && dosEof !== 2) || verMajor !== 2 || ![0, 10, 20, 21].includes(verMinor)
		|| numPatterns > 64 || !isValidGlobalVolume(globalVolume) || !isValidTrackerName(magic)) return null;
	const numOrders = verMinor === 0 ? 64 : 128;
	if(!file.canRead(31 * 32 + numOrders + numPatterns * 64 * 4)) return null;

	const snd = create(D.MOD_TYPE_STM, 4);
	snd.m_songName = nullTerminated(songName);
	snd.formatName = 'Scream Tracker 2';
	snd.formatType = 'stm';
	snd.trackerName = trackerName(magic, verMajor, verMinor);
	snd.charset = 'cp437';
	snd.m_playBehaviour[D.kST3SampleSwap] = 1;
	snd.m_nMinPeriod = 64;
	snd.m_nMaxPeriod = 0x7FFF;
	setDefaultTempo(snd, verMinor < 21 ? convertOldTempo(initTempo) : initTempo);
	if(verMinor > 10) snd.m_nDefaultGlobalVolume = Math.min(globalVolume, 64) * 4;

	snd.setNumSamples(31);
	const sampleOffsets: number[] = [];
	for(let i = 1; i <= 31; i++) {
		const smp = snd.Samples[i];
		smp.name = smp.filename = nullTerminated(file.str(12));
		const zero = file.u8();
		if(zero !== 0 && zero !== 46) return null; // putup10.stm has zero = 46
		file.skip(1); // Disk number
		sampleOffsets[i] = file.u16() << 4;
		smp.nLength = file.u16();
		smp.nLoopStart = file.u16();
		smp.nLoopEnd = file.u16();
		smp.nVolume = Math.min(file.u8(), 64) * 4;
		file.skip(1);
		smp.nC5Speed = file.u16();
		file.skip(6);
		if(smp.nLength < 2) smp.nLength = 0;
		if(smp.nLoopStart < smp.nLength && smp.nLoopEnd > smp.nLoopStart && smp.nLoopEnd !== 0xFFFF) {
			smp.uFlags = D.CHN_LOOP;
			smp.nLength = Math.max(smp.nLoopEnd, smp.nLength); // ST2 does not sanitize loop end, allow it to overflow into the next sample's data
		}
	}

	snd.Order.assignBytes(file.bytes(numOrders));
	if(!validateOrderList(snd.Order)) return null;

	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		const pending: PendingBreak = { pos: D.ORDERINDEX_INVALID, row: 63 };
		pattern.forEach((m, row) => {
			let note = file.u8(), insVol = 0, volCmd = 0, param = 0;
			if(note === 0xFB) {
				note = 0;
			} else if(note === 0xFC) {
				return;
			} else if(note === 0xFD) {
				m.note = D.NOTE_NOTECUT;
				return;
			} else {
				[insVol, volCmd, param] = file.exact(3);
			}
			if(note === 0xFE) m.note = D.NOTE_NOTECUT;
			else if(note < 0x60) m.note = (note >> 4) * 12 + (note & 0x0F) + 36 + D.NOTE_MIN;
			m.instr = insVol >> 3;
			const vol = (insVol & 0x07) | ((volCmd & 0xF0) >> 1);
			if(vol <= 64) m.setVolume(D.VOLCMD_VOLUME, vol);
			convertCommand(m, volCmd, param, row, verMinor, pending);
		});
		if(pending.pos !== D.ORDERINDEX_INVALID) pattern.writeEffect(pending.row, D.CMD_POSITIONJUMP, pending.pos, { retryRow: 'previous', module: snd });
	}

	for(let i = 1; i <= 31; i++) {
		const smp = snd.Samples[i];
		// ST2 just plays random noise for samples with a default volume of 0.
		// acidlamb.stm has some bogus samples with sample offsets past EOF
		if(smp.nLength && smp.nVolume > 0 && sampleOffsets[i] > 48 && file.seek(sampleOffsets[i])) {
			readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
		}
	}
	return snd;
}

export function loadSTX(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(64)) return null;
	const songName = file.str(20), magic = file.str(8); // Typically !Scream! but mustn't be relied upon, like for STM
	const patternSize = file.u16(); // or EOF in newer file version (except for future brain.stx?!)
	const unknown1 = file.u16(), patTableOffset = file.u16() << 4, smpTableOffset = file.u16() << 4, chnTableOffset = file.u16() << 4;
	const unknown2 = file.u32(), globalVolume = file.u8(), initTempo = file.u8(), unknown3 = file.u32();
	const numPatterns = file.u16();
	const numSamples = file.u16(); // Some STX files have more sample slots than their STM counterpart for mysterious reasons
	const numOrders = file.u16();
	file.skip(6);
	if(!file.magic('SCRM') || (patternSize < 64 && patternSize !== 0x1A) || patternSize > 0x840 || !isValidGlobalVolume(globalVolume)
		|| numPatterns > 64 || numSamples > 96 || (numOrders > 0x81 && numOrders !== 0x101)
		|| unknown1 !== 0 || unknown2 !== 0 || unknown3 !== 1 || !isValidTrackerName(magic)) return null;
	if(!file.canRead(Math.max(patTableOffset + numPatterns * 2, smpTableOffset + numSamples * 2, chnTableOffset + 32 + numOrders * 5))) return null;

	const snd = create(D.MOD_TYPE_STM, 4), numChannels = snd.GetNumChannels();
	snd.m_songName = nullTerminated(songName);
	snd.m_nMinPeriod = 64;
	snd.m_nMaxPeriod = 0x7FFF;
	snd.m_playBehaviour[D.kST3SampleSwap] = 1;
	setDefaultTempo(snd, initTempo);
	snd.m_nDefaultGlobalVolume = Math.min(globalVolume, 64) * 4;

	const patternOffsets = file.sub(patTableOffset).array(numPatterns, 'u16').map(o => o << 4);
	const sampleOffsets = file.sub(smpTableOffset).array(numSamples, 'u16').map(o => o << 4);

	file.seek(chnTableOffset + 32);
	const orders = file.bytes(numOrders * 5);
	snd.Order.assignBytes(orders.filter((_, i) => i % 5 === 0));
	if(!validateOrderList(snd.Order)) return null;

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		if(!file.seek(sampleOffsets[i - 1])) return null;
		const smp = snd.Samples[i], header = readS3MSampleHeader(file.struct(80));
		convertS3MSample(header, smp, false);
		smp.name = header.filename;
		if(header.length !== 0 && file.seek(header.offset)) readSample(smp, file, s3mSampleFormat(header, true));
	}

	let formatVersion = 1;
	if(numPatterns && patternSize !== 0x1A) {
		if(!file.seek(patternOffsets[0])) return null;
		// First two bytes describe pattern size, like in S3M
		if(file.u16() === patternSize) formatVersion = 0;
	}

	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		if(!file.seek(patternOffsets[pat])) return null;
		if(formatVersion === 0 && file.u16() > 0x840) return null;

		const pending: PendingBreak = { pos: D.ORDERINDEX_INVALID, row: 63 };
		for(let row = 0; row < 64;) {
			const info = file.u8();
			if(info === 0) {
				row++;
				continue;
			}
			const channel = info & 0x1F;
			if(channel < numChannels) pattern.get(row, channel, m);
			else m.clear();
			if(info & 0x20) {
				const [note, instr] = file.exact(2);
				if(note < 0xF0) m.note = clamp((note & 0x0F) + 12 * (note >> 4) + 36 + D.NOTE_MIN, D.NOTE_MIN, D.NOTE_MAX);
				else if(note === 0xFE) m.note = D.NOTE_NOTECUT;
				else if(note === 0xFF) m.note = D.NOTE_NONE;
				m.instr = instr;
			}
			if(info & 0x40) m.setVolume(D.VOLCMD_VOLUME, Math.min(file.u8(), 64));
			if(info & 0x80) {
				const [command, param] = file.exact(2);
				convertCommand(m, command, param, row, 0xFF, pending);
			}
			if(channel < numChannels) pattern.set(row, channel, m);
		}
		if(pending.pos !== D.ORDERINDEX_INVALID) pattern.writeEffect(pending.row, D.CMD_POSITIONJUMP, pending.pos, { retryRow: 'previous', module: snd });
	}

	snd.formatName = 'Scream Tracker Music Interface Kit';
	snd.formatType = 'stx';
	snd.trackerName = `STM2STX 1.${formatVersion}`;
	snd.charset = 'cp437';
	return snd;
}
