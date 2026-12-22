// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_it.cpp and soundlib/ITTools.cpp.

import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, spacePadded, toInt8 } from '../util.ts';
import { loadExtendedInstrumentProperties, loadExtendedSongProperties, loadMixPlugins, readMessage, readName, setInitialChannelState } from './extensions.ts';
import { loadMPTMProperties } from './mptm.ts';
import { convertS3MCommand } from './s3m.ts';
import { type Encoding, readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';
import { decodeITEditTimer, formatVersion, impulseTrackerVersion, isTestVersion, majorMinor, openMPTVersion, SCHISM_EPOCH, schismDate, schismTrackerVersion } from './versions.ts';

// Header flags
const USE_STEREO = 0x01, VOL0_OPTIMISATIONS = 0x02, INSTRUMENT_MODE = 0x04, LINEAR_SLIDES = 0x08, OLD_EFFECTS = 0x10, COMPAT_GXX = 0x20,
	MIDI_PITCH_CONTROLLER = 0x40, REQ_MIDI_CONFIG = 0x80, EXTENDED_FILTER_RANGE = 0x1000;
// Special flags
const EMBED_MESSAGE = 0x01, EMBED_HISTORY = 0x02, EMBED_HIGHLIGHTS = 0x04, EMBED_MIDI_CONFIG = 0x08;
// Sample flags
const SMP_DATA_PRESENT = 0x01, SMP_16BIT = 0x02, SMP_STEREO = 0x04, SMP_COMPRESSED = 0x08, SMP_LOOP = 0x10, SMP_SUSTAIN = 0x20, SMP_BIDI_LOOP = 0x40, SMP_BIDI_SUSTAIN = 0x80;
const CVT_SIGNED = 0x01, CVT_BIG_ENDIAN = 0x02, CVT_DELTA = 0x04, CVT_PTM8TO16 = 0x08, CVT_OPL = 0x40, CVT_EXTERNAL = 0x80, CVT_ADPCM = 0xFF;

const AUTO_VIBRATO = [D.VIB_SINE, D.VIB_RAMP_DOWN, D.VIB_SQUARE, D.VIB_RANDOM, D.VIB_RAMP_UP, 0, 0, 0];
const OLD_INSTRUMENT_SIZE = 554, INSTRUMENT_SIZE = 554;
const MPTM_MAX_ORDERS = 4000;

/** Fixes in Schism Tracker by release date. Older versions play these files differently. */
const SCHISM_QUIRKS: ReadonlyArray<readonly [date: number, behaviour: number]> = [
	[schismDate(2015, 1, 29), D.kPeriodsAreHertz],
	[schismDate(2016, 5, 13), D.kITShortSampleRetrig],
	[schismDate(2021, 5, 2), D.kITDoNotOverrideChannelPan],
	[schismDate(2021, 5, 2), D.kITPanningReset],
	[schismDate(2021, 11, 1), D.kITPitchPanSeparation],
	[schismDate(2022, 4, 30), D.kITEmptyNoteMapSlot],
	[schismDate(2022, 4, 30), D.kITPortamentoSwapResetsPos],
	[schismDate(2022, 4, 30), D.kITMultiSampleInstrumentNumber],
	[schismDate(2023, 3, 9), D.kITInitialNoteMemory],
	[schismDate(2023, 10, 17), D.kITDCTBehaviour],
	[schismDate(2023, 10, 19), D.kITSampleAndHoldPanbrello],
	[schismDate(2023, 10, 19), D.kITPortaNoNote],
	[schismDate(2023, 10, 22), D.kITFirstTickHandling],
	[schismDate(2023, 10, 22), D.kITMultiSampleInstrumentNumber],
	[schismDate(2024, 3, 9), D.kITPanbrelloHold],
	[schismDate(2024, 5, 12), D.kITNoSustainOnPortamento],
	[schismDate(2024, 5, 12), D.kITEmptyNoteMapSlotIgnoreCell],
	[schismDate(2024, 5, 27), D.kITOffsetWithInstrNumber],
	[schismDate(2024, 10, 13), D.kITDoublePortamentoSlides],
	[schismDate(2025, 1, 8), D.kITCarryAfterNoteOff],
	[schismDate(2026, 7, 13), D.kITCompatGxxCarryPortaWithIns],
];

function readKeyboard(file: FileReader, ins: ModInstrument): void {
	for(let i = 0; i < 120; i++) {
		const note = file.u8();
		ins.Keyboard[i] = file.u8();
		ins.NoteMap[i] = (note < 120 ? note : i) + D.NOTE_MIN;
	}
}

function readOldInstrument(file: FileReader, ins: ModInstrument): void {
	const h = file.chunk(OLD_INSTRUMENT_SIZE);
	if(!h.magic('IMPI')) return;
	ins.filename = readName(h, 13);
	const flags = h.u8();
	const env = ins.VolEnv;
	env.setFlag(D.ENV_ENABLED, (flags & 0x01) !== 0);
	env.setFlag(D.ENV_LOOP, (flags & 0x02) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (flags & 0x04) !== 0);
	env.nLoopStart = h.u8();
	env.nLoopEnd = h.u8();
	env.nSustainStart = h.u8();
	env.nSustainEnd = h.u8();
	h.skip(2);
	ins.nFadeOut = h.u16() << 6;
	ins.nGlobalVol = 64;
	ins.nPan = 128;
	ins.nNNA = h.u8();
	ins.nDCT = h.u8();
	h.skip(4);
	ins.name = spacePadded(h.str(26));
	h.skip(6);
	readKeyboard(h, ins);
	h.skip(200); // This contains a pre-computed volume envelope.
	for(let i = 0; i < 25; i++) {
		const tick = h.u8(), value = h.u8();
		if(tick === 0xFF) break;
		env.nodes.push({ tick, value });
	}
	if(Math.max(env.nLoopStart, env.nLoopEnd) >= env.nodes.length) env.setFlag(D.ENV_LOOP, false);
	if(Math.max(env.nSustainStart, env.nSustainEnd) >= env.nodes.length) env.setFlag(D.ENV_SUSTAIN, false);
}

/** `maxNodes` is 25 in the IT format. Only the first 25 nodes are stored here, the complete envelope of an MPTM file is in the instrument extensions. */
function readEnvelope(h: FileReader, env: InstrumentEnvelope, offset: number, maxNodes: number): number {
	const flags = h.u8(), num = h.u8(), lpb = h.u8(), lpe = h.u8(), slb = h.u8(), sle = h.u8();
	env.setFlag(D.ENV_ENABLED, (flags & 0x01) !== 0);
	env.setFlag(D.ENV_LOOP, (flags & 0x02) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (flags & 0x04) !== 0);
	env.setFlag(D.ENV_CARRY, (flags & 0x08) !== 0);
	env.nLoopStart = Math.min(lpb, maxNodes);
	env.nLoopEnd = clamp(lpe, env.nLoopStart, maxNodes);
	env.nSustainStart = Math.min(slb, maxNodes);
	env.nSustainEnd = clamp(sle, env.nSustainStart, maxNodes);
	const nodes = env.nodes;
	for(let i = 0; i < 25; i++) {
		const value = clamp(toInt8(h.u8() + offset), 0, 64);
		let tick = h.u16();
		if(i >= num) continue;
		if(i > 0 && tick < nodes[i - 1].tick && !(tick & 0xFF00)) {
			// Fix broken envelopes... Instruments 2 and 3 in NoGap.it by Werewolf have envelope points where the high byte of envelope nodes is missing.
			tick |= nodes[i - 1].tick & 0xFF00;
			if(tick < nodes[i - 1].tick) tick += 0x100;
		}
		nodes.push({ tick, value });
	}
	while(nodes.length < Math.min(num, maxNodes)) nodes.push({ tick: 0, value: 0 });
	h.skip(1);
	return flags;
}

export function readInstrument(file: FileReader, ins: ModInstrument, type: number): void {
	const start = file.position;
	// Extended instruments have another 120 bytes for sample numbers above 255.
	const h = new FileReader(file.bytes(INSTRUMENT_SIZE + 120));
	let size = 0;
	if(h.magic('IMPI')) {
		ins.filename = readName(h, 13);
		ins.nNNA = h.u8();
		ins.nDCT = h.u8();
		ins.nDNA = h.u8();
		ins.nFadeOut = h.u16() << 5;
		ins.nPPS = h.i8();
		ins.nPPC = h.u8();
		ins.nGlobalVol = Math.min(h.u8() >> 1, 64);
		const pan = h.u8();
		ins.nPan = (pan & 0x7F) * 4;
		if(ins.nPan > 256) ins.nPan = 128;
		if(!(pan & 0x80)) ins.dwFlags |= D.INS_SETPANNING;
		ins.nVolSwing = Math.min(h.u8(), 100);
		ins.nPanSwing = Math.min(h.u8(), 64);
		const trackerVersion = h.u16();
		h.skip(2);
		ins.name = spacePadded(h.str(26));
		ins.nIFC = h.u8();
		ins.nIFR = h.u8();
		ins.nMidiChannel = h.u8();
		if(ins.nMidiChannel >= 128) {
			// Midi Channel 129..256 => MIDI plugin
			ins.nMixPlug = ins.nMidiChannel - 128;
			ins.nMidiChannel = 0;
		}
		// MPT used to have a slightly different encoding of MIDI program and banks which we are trying to fix here.
		// Impulse Tracker / Schism Tracker will set the tracker version to 0 in IT files.
		// Chibi Tracker sets it to 0x214, but always writes 0 for program and bank anyway. Old BeRoTracker versions set it to 0x214 or 0x217.
		const program = h.u8(), bankLow = h.u8(), bankHigh = h.u8();
		if([0x0202, 0x0211, 0x0220, 0x0214].includes(trackerVersion) && program !== 0xFF) {
			if(program <= 128) ins.nMidiProgram = program;
			// These versions also ignored the high bank nibble (was only handled correctly in OpenMPT instrument extensions)
			const bank = bankLow | (bankHigh << 8);
			if(bank <= 128) ins.wMidiBank = bank;
		} else {
			if(program < 128) ins.nMidiProgram = program + 1;
			ins.wMidiBank = (bankLow < 128 ? bankLow + 1 : 0) + (bankHigh < 128 ? bankHigh << 7 : 0);
		}
		readKeyboard(h, ins);
		const maxNodes = type === D.MOD_TYPE_MPT ? D.MAX_ENVPOINTS : 25;
		readEnvelope(h, ins.VolEnv, 0, maxNodes);
		readEnvelope(h, ins.PanEnv, 32, maxNodes);
		ins.PitchEnv.setFlag(D.ENV_FILTER, (readEnvelope(h, ins.PitchEnv, 32, maxNodes) & 0x80) !== 0);
		size = INSTRUMENT_SIZE;
		if(h.magic('MPTX') || h.magic('XTPM')) {
			for(let i = 0; i < 120; i++) ins.Keyboard[i] |= h.u8() << 8;
			size += 120;
		}
	}
	file.seek(start + size);
	if(file.magic('MSNI')) {
		// Yes, this is an MPT extended instrument with a plugin assignment.
		const modular = file.chunk(file.u32());
		if(modular.magic('GULP')) {
			const plug = modular.u8();
			ins.nMixPlug = plug > D.MAX_MIXPLUGINS ? 0 : plug;
		}
	}
}

interface SampleInfo {
	offset: number;
	cvt: number;
	format: SampleFormat;
	hasData: boolean;
}

/** Reads a sample header. The cursor must point to it. */
export function readSampleHeader(file: FileReader, smp: ModSample, cwtv: number): SampleInfo {
	file.skip(4); // IMPS
	smp.setDefaultCuePoints();
	smp.filename = readName(file, 13);
	smp.nGlobalVol = Math.min(file.u8(), 64);
	const flags = file.u8();
	smp.nVolume = Math.min(file.u8() * 4, 256);
	smp.name = spacePadded(file.str(26));
	const cvt = file.u8(), pan = file.u8();
	smp.nPan = Math.min((pan & 0x7F) * 4, 256);
	smp.uFlags = (pan & 0x80 ? D.CHN_PANNING : 0) | (flags & SMP_LOOP ? D.CHN_LOOP : 0) | (flags & SMP_SUSTAIN ? D.CHN_SUSTAINLOOP : 0)
		| (flags & SMP_BIDI_LOOP ? D.CHN_PINGPONGLOOP : 0) | (flags & SMP_BIDI_SUSTAIN ? D.CHN_PINGPONGSUSTAIN : 0)
		| (cvt === CVT_OPL ? D.CHN_ADLIB : cvt === CVT_EXTERNAL ? D.SMP_KEEPONDISK : 0);
	smp.nLength = file.u32();
	smp.nLoopStart = file.u32();
	smp.nLoopEnd = file.u32();
	smp.nC5Speed = Math.max(file.u32() || 8363, 256);
	smp.nSustainStart = file.u32();
	smp.nSustainEnd = file.u32();
	const offset = file.u32();
	smp.sanitizeLoops();
	smp.nVibRate = file.u8();
	smp.nVibDepth = file.u8() & 0x7F;
	smp.nVibSweep = file.u8();
	smp.nVibType = AUTO_VIBRATO[file.u8() & 7];

	const is16 = (flags & SMP_16BIT) !== 0;
	let encoding: Encoding = cvt & CVT_SIGNED ? 'signed' : 'unsigned';
	let bigEndian = false;
	if(flags & SMP_COMPRESSED) {
		encoding = cvt & CVT_DELTA ? 'it215' : 'it214';
	} else if(!is16 && cvt === CVT_ADPCM) {
		encoding = 'adpcm';
	} else {
		bigEndian = (cvt & CVT_BIG_ENDIAN) !== 0;
		if(cvt & CVT_DELTA) encoding = 'delta';
		if((cvt & CVT_PTM8TO16) && is16) encoding = 'delta8to16';
	}
	// Some old version of IT didn't clear the stereo flag when importing samples. Luckily, all other trackers are identifying as IT 2.14+, so let's check for old IT versions.
	const stereo = (flags & SMP_STEREO) !== 0 && cwtv >= 0x214;
	return { offset, cvt, hasData: (flags & SMP_DATA_PRESENT) !== 0, format: { bits: is16 ? 16 : 8, stereo, encoding, bigEndian } };
}

function convertVolumeColumn(m: ModCommand, vol: number, version: number): void {
	if(vol <= 64) m.setVolume(D.VOLCMD_VOLUME, vol);
	else if(vol >= 128 && vol <= 192) m.setVolume(D.VOLCMD_PANNING, vol - 128);
	else if(vol < 75) m.setVolume(D.VOLCMD_FINEVOLUP, vol - 65);
	else if(vol < 85) m.setVolume(D.VOLCMD_FINEVOLDOWN, vol - 75);
	else if(vol < 95) m.setVolume(D.VOLCMD_VOLSLIDEUP, vol - 85);
	else if(vol < 105) m.setVolume(D.VOLCMD_VOLSLIDEDOWN, vol - 95);
	else if(vol < 115) m.setVolume(D.VOLCMD_PORTADOWN, vol - 105);
	else if(vol < 125) m.setVolume(D.VOLCMD_PORTAUP, vol - 115);
	else if(vol >= 193 && vol <= 202) m.setVolume(D.VOLCMD_TONEPORTAMENTO, vol - 193);
	else if(vol >= 203 && vol <= 212) {
		// Old versions of ModPlug saved this as vibrato speed instead, so let's fix that.
		m.setVolume(vol > 203 && version && version <= 0x01170254 ? D.VOLCMD_VIBRATOSPEED : D.VOLCMD_VIBRATODEPTH, vol - 203);
	} else if(vol >= 223 && vol <= 232) {
		m.setVolume(D.VOLCMD_OFFSET, vol - 223);
	}
}

/** Date and time in the format of FAT file systems. Invalid values are limited to their valid range. */
function readFATDate(file: FileReader): { fatDate: number, fatTime: number } {
	const date = file.u16(), time = file.u16();
	if(!date && !time) return { fatDate: 0, fatTime: 0 };
	return {
		fatDate: (date & 0xFE00) | (clamp((date >> 5) & 0x0F, 1, 12) << 5) | clamp(date & 0x1F, 1, 31),
		fatTime: (Math.min(time >> 11, 23) << 11) | (Math.min((time >> 5) & 0x3F, 59) << 5) | Math.min(time & 0x1F, 29),
	};
}

export function loadIT(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(192)) return null;
	const id = file.str(4), songName = file.str(26), highlightMinor = file.u8(), highlightMajor = file.u8();
	const ordNum = file.u16(), insNum = file.u16(), smpNum = file.u16(), patNum = file.u16(), cwtv = file.u16(), cmwt = file.u16(), flags = file.u16(), special = file.u16();
	const globalVol = file.u8(), mv = file.u8(), speed = file.u8(), tempo = file.u8(), sep = file.u8(), pwd = file.u8(), msgLength = file.u16(), msgOffset = file.u32(), reserved = file.u32();
	const chnPan = file.bytes(64), chnVol = file.bytes(64);
	if((id !== 'IMPM' && id !== 'tpm.') || insNum > 0xFF || smpNum >= D.MAX_SAMPLES) return null;
	if(!file.canRead(ordNum + (insNum + smpNum + patNum) * 4)) return null;
	const reservedIs = (tag: string): boolean => new FileReader(data.subarray(0x3C)).magic(tag);

	// OpenMPT crap at the end of file: MPTM files masquerade as IT files, except for those of old 1.17.02.4x releases
	let mptStart = 0;
	if(data.length >= 4) {
		file.seek(data.length - 4);
		mptStart = file.u32();
	}
	let isMPTM = id === 'tpm.';
	if(!isMPTM && cwtv > 0x888 && cwtv <= 0xFFF) {
		isMPTM = mptStart >= 0x100 && mptStart < data.length && file.seek(mptStart) && file.magic('228');
	}

	const snd = create(D.MOD_TYPE_IT, 0);
	if(isMPTM) snd.SetType(D.MOD_TYPE_MPT);
	const behaviour = snd.m_playBehaviour;
	let modPlugMade = false, tracker = '';
	if(isMPTM) {
		// The version is in the song extensions
	} else if((cwtv & 0xF000) === 0x5000) {
		// OpenMPT Version number (Major.Minor)
		// This will only be interpreted as "made with ModPlug" (i.e. disable compatible playback etc) if the "reserved" field is set to "OMPT" - else, compatibility was used.
		let version = (cwtv & 0x0FFF) * 0x10000;
		if(reservedIs('OMPT')) modPlugMade = true;
		else if(version >= 0x01290000) version += reserved & 0xFFFF;
		snd.m_dwLastSavedWithVersion = version;
	} else if(cmwt === 0x888 || cwtv === 0x888) {
		// OpenMPT 1.17.02.26 (r122) to 1.18
		// Exact version number will be determined later.
		modPlugMade = true;
		snd.m_dwLastSavedWithVersion = 0x01170000;
	} else if(cwtv === 0x0214 && cmwt === 0x0202 && reserved === 0) {
		// ModPlug Tracker b3.2 - 1.09, instruments 557 bytes apart
		snd.m_dwLastSavedWithVersion = 0x01090000;
		tracker = 'ModPlug Tracker b3.2 - 1.09';
		modPlugMade = true;
	} else if(cwtv === 0x0300 && cmwt === 0x0300 && reserved === 0 && ordNum === 256 && sep === 128 && pwd === 0) {
		// A rare variant used from OpenMPT 1.17.02.20 (r113) to 1.17.02.25 (r121), found e.g. in xTr1m-SD.it
		snd.m_dwLastSavedWithVersion = 0x01170220;
		modPlugMade = true;
	}

	snd.m_SongFlags = (flags & LINEAR_SLIDES ? D.SONG_LINEARSLIDES : 0) | (flags & OLD_EFFECTS ? D.SONG_ITOLDEFFECTS : 0)
		| (flags & COMPAT_GXX ? D.SONG_ITCOMPATGXX : 0) | (flags & EXTENDED_FILTER_RANGE ? D.SONG_EXFILTERRANGE : 0);
	snd.m_songName = spacePadded(songName);
	// Read row highlights. MPT 1.09, 1.07 and most likely other old MPT versions leave this blank (0/0), but have the "special" flag set.
	if((special & EMBED_HIGHLIGHTS) && (!snd.m_dwLastSavedWithVersion || snd.m_dwLastSavedWithVersion >= 0x01170302)) {
		snd.m_nDefaultRowsPerBeat = highlightMinor;
		snd.m_nDefaultRowsPerMeasure = highlightMajor;
	}
	snd.m_nDefaultGlobalVolume = Math.min(globalVol << 1, D.MAX_GLOBAL_VOLUME);
	if(speed) snd.Order.defaultSpeed = speed;
	snd.Order.setDefaultTempoInt(Math.max(31, tempo));
	snd.m_nSamplePreAmp = Math.min(mv, 128);

	// Read orders, instrument, sample and pattern offsets
	file.seek(192);
	if(isMPTM && cwtv > 0x88A && cwtv <= 0x88D) {
		// Deprecated format used for MPTM files created with OpenMPT 1.17.02.46 - 1.17.02.48.
		if(file.u16() !== 0) return null;
		const count = file.u32();
		if(count > MPTM_MAX_ORDERS || !file.canRead(count * 4)) return null;
		for(let i = 0; i < count; i++) snd.Order.orders.push(file.u32() & 0xFFFF);
		if(!file.canRead((insNum + smpNum + patNum) * 4)) return null;
	} else {
		snd.Order.assignBytes(file.bytes(ordNum), 0xFF, 0xFE);
	}
	const readOffsets = (count: number): number[] => Array.from({ length: count }, () => file.u32());
	const insPos = readOffsets(insNum), smpPos = readOffsets(smpNum), patPos = readOffsets(patNum);

	// Find the first parapointer. This is used for finding out whether the edit history is actually stored in the file or not.
	let minPtr = 0xFFFFFFFF;
	for(const list of [insPos, smpPos, patPos]) for(const pos of list) if(pos > 0) minPtr = Math.min(minPtr, pos);
	if(special & EMBED_MESSAGE) minPtr = Math.min(minPtr, msgOffset);

	const possiblyUNMO3 = cmwt === 0x0214 && (cwtv === 0x0214 || cwtv === 0) && highlightMajor === 0 && highlightMinor === 0
		&& pwd === 0 && reserved === 0 && (flags & (MIDI_PITCH_CONTROLLER | REQ_MIDI_CONFIG)) === 0;
	if(possiblyUNMO3 && insNum === 0 && smpNum > 0 && file.position + 4 * smpNum + 2 <= minPtr) {
		// UNMO3 < v2.4.0.1 reserves some space for instrument parapointers even in sample mode.
		const pos = file.position;
		if(readOffsets(smpNum).every(v => v === 0)) tracker = 'UNMO3 <= 2.4';
		else file.seek(pos);
	}
	if(possiblyUNMO3 && cwtv === 0) tracker = 'UNMO3 v0/1';

	// Reading IT Edit History Info
	if(special & EMBED_HISTORY) {
		const count = file.u16();
		if(file.canRead(count * 8) && file.position + count * 8 <= minPtr) {
			for(let i = 0; i < count; i++) snd.m_fileHistory.push({ ...readFATDate(file), openTime: file.u32() });
			if(possiblyUNMO3 && count === 0) tracker = special & EMBED_HIGHLIGHTS ? 'UNMO3 <= 2.4.0.1' : 'UNMO3';
		} else {
			// Oops, we were not supposed to read this.
			file.skipBack(2);
		}
	} else if(possiblyUNMO3 && special <= 1) {
		// UNMO3 < v2.4.0.1 will set the edit history special bit iff the MO3 file contains an edit history, but always writes the length field.
		if(file.u16() === 0) tracker = 'UNMO3 <= 2.4';
		else file.skipBack(2);
	}

	// Reading MIDI Output & Macros
	if((flags & REQ_MIDI_CONFIG) || (special & EMBED_MIDI_CONFIG)) snd.m_MidiCfg.load(file.exact(4896));

	// Read pattern and channel names, plugin data
	let hasModPlugExtensions = false;
	let patternNames = new FileReader(new Uint8Array(0));
	if(file.magic('PNAM')) {
		patternNames = file.chunk(file.u32());
		hasModPlugExtensions = true;
	}
	if(file.magic('CNAM')) {
		const names = file.chunk(file.u32());
		snd.setNumChannels(Math.floor(names.length / D.MAX_CHANNELNAME));
		for(const chn of snd.ChnSettings) chn.szName = readName(names, D.MAX_CHANNELNAME);
		hasModPlugExtensions = true;
	}
	const pluginChunk = file.chunk(minPtr >= file.position ? minPtr - file.position : file.bytesLeft);
	const { found: hasPluginChunks, isBeRoTracker } = loadMixPlugins(snd, pluginChunk, false);
	if(hasPluginChunks) hasModPlugExtensions = true;

	if(cwtv === 0x0217 && cmwt === 0x0200 && reserved === 0 && !isBeRoTracker) {
		const orders = snd.Order.orders;
		if(hasModPlugExtensions || (orders.length > 0 && orders[orders.length - 1] === D.PATTERNINDEX_INVALID) || chnPan.includes(0xFF)) {
			// Unused channels are also marked with 0xFF by ModPlug Tracker 1.16 and OpenMPT 1.17 (non-compatibility export)
			snd.m_dwLastSavedWithVersion = 0x01160000;
			tracker = 'ModPlug Tracker 1.09 - 1.16';
		} else {
			// OpenMPT 1.17 disguised as this in compatibility mode, but never writes 0xFF in the pan map for unused channels (which is an invalid value).
			snd.m_dwLastSavedWithVersion = 0x01170000;
			tracker = 'OpenMPT 1.17 (compatibility export)';
		}
		modPlugMade = true;
	}
	if((special & EMBED_MESSAGE) && msgLength > 0 && file.seek(msgOffset)) {
		snd.m_songMessage = readMessage(file, msgLength);
	}

	// Reading Instruments
	if(flags & INSTRUMENT_MODE) snd.m_nInstruments = Math.min(insNum, D.MAX_INSTRUMENTS - 1);
	for(let i = 0; i < snd.m_nInstruments; i++) {
		snd.Instruments[i + 1] = null;
		if(insPos[i] > 0 && file.seek(insPos[i]) && file.canRead(554)) {
			const ins = new ModInstrument();
			if(cmwt < 0x0200) readOldInstrument(file, ins);
			else readInstrument(file, ins, snd.m_nType);
			ins.midiPWD = toInt8(pwd); // MIDI Pitch Wheel Depth is a global setting in IT. Apply it to all instruments.
			snd.Instruments[i + 1] = ins;
		}
	}

	// In order to properly compute the position, in file, of eventual extended settings such as "attack" we need to keep the "real" size of the last sample as those extra setting will follow this sample in the file
	let lastSampleOffset = smpNum > 0 ? smpPos[smpNum - 1] + 80 : 0;

	// Reading Samples
	let possibleXMconversion = false, anyADPCM = false;
	// IT 1.xx to 2.xx do not play samples without the "data present" flag
	const muteBuggySamples = !modPlugMade && cwtv >= 0x0100 && cwtv <= 0x0217 && (cwtv < 0x0207 || reserved !== 0);
	snd.setNumSamples(Math.min(smpNum, D.MAX_SAMPLES - 1));
	for(let i = 0; i < snd.m_nSamples; i++) {
		if(smpPos[i] <= 0 || !file.seek(smpPos[i]) || !file.canRead(80)) continue;
		const smp = snd.Samples[i + 1];
		const info = readSampleHeader(file, smp, cwtv);
		if(muteBuggySamples && !info.hasData) smp.nLength = 0;
		if(!file.seek(info.offset)) continue;
		if(info.cvt === CVT_OPL) {
			// FM instrument in MPTM
			if(file.canRead(12)) smp.SetAdlib(true, file.bytes(12));
			else smp.adlib = Uint8Array.of(0, 8, 0, 0, 0, 16, 0, 0, 0, 24, 0, 0); // Shares its memory with the default cue points
		} else if(info.cvt === CVT_EXTERNAL) {
			// External sample in MPTM file: These are not supported. Skip the file name.
			file.skip(file.varInt());
		} else {
			readSample(smp, file, info.format);
			if(info.format.encoding === 'unsigned' && smp.nLength !== 0) possibleXMconversion = true; // There is some XM to IT converter (don't know which one) and it identifies as IT 2.04.
			else if(info.format.encoding === 'adpcm') anyADPCM = true;
		}
		lastSampleOffset = Math.max(lastSampleOffset, file.position);
	}
	snd.setNumSamples(Math.max(1, snd.m_nSamples));

	if(possibleXMconversion && cwtv === 0x0204 && cmwt === 0x0200 && special === 0 && reserved === 0
		&& (flags & ~LINEAR_SLIDES) === (USE_STEREO | INSTRUMENT_MODE | OLD_EFFECTS)
		&& globalVol === 128 && mv === 48 && sep === 128 && pwd === 0 && msgLength === 0
		&& chnPan.every(p => p === 0x20 || p === 0xA0) && chnVol.every(v => v === 0x40) && /^\0*$/.test(songName.slice(20))) {
		tracker = 'XM Conversion';
	}

	snd.m_nMinPeriod = 0;
	snd.m_nMaxPeriod = 0x7FFFFFFF;

	const numPats = Math.min(patNum, snd.specs.patternsMax);
	// Checking for number of used channels, which is not explicitely specified in the file.
	let numChannels = Math.max(snd.GetNumChannels(), 1);
	for(let pat = 0; pat < numPats; pat++) {
		if(patPos[pat] === 0 || !file.seek(patPos[pat])) continue;
		const len = file.u16(), numRows = file.u16();
		if(numRows < 1 || numRows > D.MAX_PATTERN_ROWS || !file.skip(4)) continue;
		const chunk = file.chunk(len), mask = new Uint8Array(128);
		for(let row = 0; row < numRows && chunk.canRead(1);) {
			const b = chunk.u8();
			if(!b) {
				row++;
				continue;
			}
			const ch = Math.max((b & 0x7F) - 1, 0);
			if(b & 0x80) mask[ch] = chunk.u8();
			// Channel used
			if(mask[ch] & 0x0F) {
				if(ch >= numChannels && ch < D.MAX_BASECHANNELS) numChannels = ch + 1;
				// Skip pattern data: note, instrument, volume and effect
				chunk.skip((mask[ch] & 1) + ((mask[ch] >> 1) & 1) + ((mask[ch] >> 2) & 1) + (mask[ch] & 8 ? 2 : 0));
			}
		}
		lastSampleOffset = Math.max(lastSampleOffset, file.position);
	}
	snd.setNumChannels(numChannels);

	// Compute extra instruments settings position
	if(lastSampleOffset > 0) file.seek(lastSampleOffset);
	const hasInstrumentExtensions = loadExtendedInstrumentProperties(snd, file);
	if(modPlugMade && !isBeRoTracker) {
		behaviour.fill(0);
		snd.m_nMixLevels = D.MixLevels.Original;
	}
	const hasSongExtensions = loadExtendedSongProperties(snd, file, false);
	numChannels = snd.GetNumChannels();

	// Reading channel settings (after the extensions, so that the number of channels is known)
	for(let i = 0; i < Math.min(numChannels, 64); i++) {
		if(chnPan[i] === 0xFF) continue;
		setInitialChannelState(snd, i, chnPan[i], Math.min(chnVol[i], 64));
	}

	// Reading Patterns
	let hasVolColOffset = false;
	const m = new ModCommand();
	for(let pat = 0; pat < numPats; pat++) {
		if(patPos[pat] === 0 || !file.seek(patPos[pat])) {
			// Empty 64-row pattern
			snd.insertPattern(pat, 64).name = readName(patternNames, D.MAX_PATTERNNAME);
			continue;
		}
		const len = file.u16(), numRows = file.u16();
		if(!file.skip(4) || numRows < 1 || numRows > D.MAX_PATTERN_ROWS) continue;
		const chunk = file.chunk(len);
		const pattern = snd.insertPattern(pat, numRows);
		pattern.name = readName(patternNames, D.MAX_PATTERNNAME);
		// Read pattern data
		const chnMask = new Uint8Array(128);
		const last = Array.from({ length: 128 }, () => new ModCommand());
		for(let row = 0; row < numRows && chunk.canRead(1);) {
			const b = chunk.u8();
			if(!b) {
				row++;
				continue;
			}
			// 0x7F, not 0x3F: up to 127 channels are written by OpenMPT
			const ch = Math.max((b & 0x7F) - 1, 0);
			if(b & 0x80) chnMask[ch] = chunk.u8();
			const mask = chnMask[ch], lastValue = last[ch];
			if(ch < numChannels) pattern.get(row, ch, m);
			else m.clear();
			// Now we grab the data for this particular row/channel.
			if(mask & 0x10) m.note = lastValue.note;
			if(mask & 0x20) m.instr = lastValue.instr;
			if(mask & 0x40) m.setVolume(lastValue.volcmd, lastValue.vol);
			if(mask & 0x80) m.setEffect(lastValue.command, lastValue.param);
			if(mask & 0x01) {
				const note = chunk.u8();
				if(note < 0x80) m.note = note + D.NOTE_MIN;
				else if(note === 0xFF) m.note = D.NOTE_KEYOFF;
				else if(note === 0xFE) m.note = D.NOTE_NOTECUT;
				else if(note === 0xFD && !isMPTM) m.note = D.NOTE_NONE; // Note: in MPTM format, NOTE_FADE is written as 0xFD to preserve compatibility with older OpenMPT versions.
				else m.note = D.NOTE_FADE;
				lastValue.note = m.note;
			}
			if(mask & 0x02) m.instr = lastValue.instr = chunk.u8();
			if(mask & 0x04) {
				const vol = chunk.u8();
				convertVolumeColumn(m, vol, snd.m_dwLastSavedWithVersion);
				if(vol >= 223 && vol <= 232) hasVolColOffset = true;
				lastValue.setVolume(m.volcmd, m.vol);
			}
			if(mask & 0x08) {
				const [command, param] = chunk.exact(2);
				convertS3MCommand(m, command, param, true);
				if(m.command === D.CMD_S3MCMDEX && (m.param & 0xF0) === 0xA0 && cwtv < 0x0200) {
					// In some IT-compatible trackers, it is possible to input a parameter without a command. IT 1.xx has no high offset command.
					m.command = D.CMD_DUMMY;
				} else if(m.command === D.CMD_GLOBALVOLUME && m.param > 0x80 && cwtv >= 0x1000 && cwtv <= 0x1050) {
					// Old versions of Schism Tracker clamped the global volume
					m.param = 0x80;
				}
				lastValue.setEffect(m.command, m.param);
			}
			if(ch < numChannels) pattern.set(row, ch, m);
		}
	}
	if(!hasVolColOffset && (!isMPTM || snd.m_dwLastSavedWithVersion < 0x01240206)) {
		// Remove (default) cue points if no volume column offset is found (unless it's a new enough MPTM file, which could contain intentionally-placed custom cue points that we don't want to lose)
		for(let i = 1; i <= snd.m_nSamples; i++) snd.Samples[i].cues.fill(D.MAX_SAMPLE_LENGTH);
	}

	if(!snd.m_dwLastSavedWithVersion && cwtv === 0x0888) {
		// Up to OpenMPT 1.17.02.45 (r165), it was possible that the "last saved with" field was 0 when saving a file in OpenMPT for the first time.
		snd.m_dwLastSavedWithVersion = 0x01170000;
	}

	if(snd.m_dwLastSavedWithVersion && !tracker) {
		tracker = `OpenMPT ${openMPTVersion(snd.m_dwLastSavedWithVersion)}`;
		let compatExport = !reservedIs('OMPT') && (cwtv & 0xF000) === 0x5000;
		if(snd.m_dwLastSavedWithVersion === 0x01170000) compatExport = !hasInstrumentExtensions && !hasSongExtensions && !hasModPlugExtensions;
		if(compatExport) tracker += ' (compatibility export)';
		else if(isTestVersion(snd.m_dwLastSavedWithVersion)) tracker += ' (test build)';
	} else {
		const noHighlight = highlightMajor === 0 && highlightMinor === 0;
		switch(cwtv >> 12) {
		case 0:
			if(isBeRoTracker) {
				// Old versions
				tracker = 'BeRoTracker';
			} else if(cwtv === 0x0214 && cmwt === 0x0200 && flags === 9 && special === 0 && noHighlight && insNum === 0 && patNum + 1 === ordNum
				&& globalVol === 128 && mv === 100 && speed === 1 && sep === 128 && pwd === 0 && msgLength === 0 && msgOffset === 0 && reserved === 0) {
				tracker = 'OpenSPC conversion';
			} else if(cwtv === 0x0202 && cmwt === 0x0200 && noHighlight && reserved === 0 && patNum > 0 && smpNum > 0 && patPos[0] !== 0 && patPos[0] < smpPos[0]) {
				// ModPlug Tracker 1.0 pre-alpha up to alpha 4, patterns located before samples
				snd.m_dwLastSavedWithVersion = 0x010000A0;
				tracker = 'ModPlug Tracker 1.0 pre-alpha / alpha';
			} else if(cwtv === 0x0214 && cmwt === 0x0200 && noHighlight && reserved === 0) {
				// ModPlug Tracker 1.00a5, instruments 560 bytes apart; 1.0b1, 1.0b2: 557 bytes apart
				if(!(special & (EMBED_HIGHLIGHTS | EMBED_HISTORY))) {
					snd.m_dwLastSavedWithVersion = 0x010000A5;
					tracker = 'ModPlug Tracker 1.0a5';
				} else if(insPos.length >= 2 && insPos[1] - insPos[0] === 557) {
					snd.m_dwLastSavedWithVersion = 0x010000B2;
					tracker = 'ModPlug Tracker 1.0b2';
				} else {
					snd.m_dwLastSavedWithVersion = 0x010000B1;
					tracker = 'ModPlug Tracker 1.0 alpha / beta';
				}
			} else if(cwtv === 0x0214 && cmwt === 0x0214 && reservedIs('CHBI')) {
				tracker = 'ChibiTracker';
				behaviour[D.kITShortSampleRetrig] = 0;
				snd.m_nSamplePreAmp >>= 1;
			} else if(cwtv === 0x0214 && cmwt === 0x0214 && special <= 1 && pwd === 0 && reserved === 0
				&& (flags & (VOL0_OPTIMISATIONS | INSTRUMENT_MODE | MIDI_PITCH_CONTROLLER | REQ_MIDI_CONFIG | EXTENDED_FILTER_RANGE)) === INSTRUMENT_MODE
				&& snd.m_nSamples > 1 && snd.Samples[1].filename === 'XXXXXXXX.YYY') {
				tracker = 'CheeseTracker';
			} else if(!tracker) {
				// Any file made with IT starting from v2.07 onwards should have an edit history
				if(cwtv === 0 || (cwtv >= 0x0208 && cwtv <= 0x0214 && !reserved && !snd.m_fileHistory.length)) {
					tracker = 'Unknown';
				} else if(cmwt < 0x0300) {
					tracker = impulseTrackerVersion(cwtv, cmwt);
					// Starting from version 2.07, IT stores the total edit time of a module in the "reserved" field
					if(!snd.m_fileHistory.length && reserved) snd.m_fileHistory.push({ fatDate: 0, fatTime: 0, openTime: decodeITEditTimer(cwtv, reserved) });
				}
			}
			break;
		case 1: {
			tracker = schismTrackerVersion(cwtv, reserved);
			const date = SCHISM_EPOCH + (cwtv === 0x1FFF ? reserved : cwtv - 0x1050);
			for(const [fixed, b] of SCHISM_QUIRKS) if(date < fixed) behaviour[b] = 0;
			if(date < schismDate(2021, 5, 2) && !(flags & LINEAR_SLIDES)) behaviour[D.kPeriodsAreHertz] = 0;
			if(date < schismDate(2021, 11, 1)) behaviour[D.kImprecisePingPongLoops] = 1;
			break;
		}
		case 4: tracker = `pyIT ${majorMinor(cwtv)}`; break;
		case 6: tracker = 'BeRoTracker'; break;
		case 7:
			tracker = cwtv === 0x7FFF && cmwt === 0x0215 ? 'munch.py' : `ITMCK ${(cwtv >> 8) & 0x0F}.${(cwtv >> 4) & 0x0F}.${cwtv & 0x0F}`;
			break;
		default: tracker = { 0xDAEB: 'spc2it', 0xD1CE: 'itwriter', 0xEFFF: 'rosetracker' }[cwtv] ?? 'Unknown';
		}
	}

	if((cwtv < 0x0214 && cmwt < 0x0214) || (snd.m_dwLastSavedWithVersion && snd.m_dwLastSavedWithVersion <= 0x010000A6)) {
		// Resonant filters were introduced in IT 2.14. Avoid misinterpreting Zxx commands in older files.
		snd.m_MidiCfg.clearZxxMacros();
	}
	if(isMPTM && cwtv > 0x0889 && file.seek(mptStart)) {
		// Text without a declared character set is assumed to be UTF-8
		loadMPTMProperties(data.subarray(mptStart), snd, cwtv, 'utf-8');
	}
	snd.formatType = isMPTM ? 'mptm' : 'it';
	snd.formatName = isMPTM ? 'OpenMPT MPTM' : `Impulse Tracker ${formatVersion(cmwt)}`;
	snd.trackerName = tracker + (anyADPCM ? ' (ADPCM packed)' : '');
	snd.charset = snd.m_dwLastSavedWithVersion ? 'windows-1252' : 'cp437';
	return snd;
}
