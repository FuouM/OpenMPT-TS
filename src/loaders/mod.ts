// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mod.cpp.

import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { Event, type SynthEvent } from '../instrumentsynth.ts';
import { AdjustMode } from '../length.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, spacePadded } from '../util.ts';
import { cleanSampleName, convertModCommand, convertMODSample, decodeMODPatternEntry, getNumPatterns, INVALID_BYTE_FRAGILE_THRESHOLD, INVALID_BYTE_THRESHOLD, invalidByteScore, parseMODSampleHeader } from './modtools.ts';
import { encodedSize, readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const TAKETRACKER_MAGIC = '\x8B\xBE\xB4\xBA\x8B\xAD\xBE\xBC\xB4\xBA\xAD\xBA\xBB\xFF\xA8\xB6\xAB\xB7\xFF\xA9\xBA\xAD\xAC\xB6\xB0\xB1\xFF\xEF\xF1\xE6\xBA\xFE\xFE\xFE\xFE\xFE';
const ENABLE_MOD_PANNING_THRESHOLD = 0x30;

interface Magic {
	tracker: string;
	numChannels: number;
	invalidByteThreshold: number;
	patternDataOffset: number;
	noiseTracker: boolean;
	startrekker: boolean;
	genericMultiChannel: boolean;
	vblank: boolean;
	swapBytes: boolean;
}

function checkMagic(magic: string): Magic | null {
	const r: Magic = {
		tracker: '', numChannels: 0, invalidByteThreshold: INVALID_BYTE_THRESHOLD, patternDataOffset: 1084,
		noiseTracker: false, startrekker: false, genericMultiChannel: false, vblank: false, swapBytes: false,
	};
	let m: RegExpMatchArray | null;
	if(['M.K.', 'M!K!', 'PATT', 'NSMS', 'LARD'].includes(magic)) {
		r.tracker = 'Generic ProTracker or compatible';
		r.numChannels = 4;
	} else if(['M&K!', 'FEST', 'N.T.'].includes(magic)) {
		r.tracker = magic === 'N.T.' ? 'NoiseTracker' : "His Master's NoiseTracker";
		r.noiseTracker = r.vblank = true;
		r.numChannels = 4;
	} else if(magic === 'OKTA' || magic === 'OCTA') {
		r.tracker = 'Oktalyzer';
		r.numChannels = 8;
	} else if(magic === 'CD81' || magic === 'CD61') {
		r.tracker = 'Octalyser (Atari)';
		r.numChannels = Number(magic[2]);
	} else if(magic === 'M\0\0\0' || magic === '8\0\0\0') {
		r.tracker = 'Inconexia demo (delta samples)';
		r.invalidByteThreshold = INVALID_BYTE_FRAGILE_THRESHOLD;
		r.numChannels = magic[0] === '8' ? 8 : 4;
	} else if((m = /^FA0([4-8])$/.exec(magic))) {
		r.tracker = 'Digital Tracker';
		r.numChannels = Number(m[1]);
		r.patternDataOffset = 1088;
	} else if((m = /^(?:FLT|EXO)([48])$/.exec(magic))) {
		r.tracker = 'Startrekker';
		r.startrekker = r.vblank = true;
		r.numChannels = Number(m[1]);
	} else if((m = /^([1-9])CHN$/.exec(magic)) || (m = /^([1-9][0-9])C[HN]$/.exec(magic))) {
		r.tracker = 'Generic MOD-compatible Tracker';
		r.genericMultiChannel = true;
		r.numChannels = Number(m[1]);
	} else if((m = /^TDZ([1-9])$/.exec(magic))) {
		r.tracker = 'TakeTracker';
		r.numChannels = Number(m[1]);
	} else if(magic === '.M.K') {
		r.numChannels = 4;
		r.swapBytes = true;
	} else if(magic === 'WARD') {
		r.tracker = 'Generic MOD-compatible Tracker';
		r.genericMultiChannel = true;
		r.numChannels = 8;
	} else {
		return null;
	}
	return r;
}

function readSwapped(file: FileReader, count: number, swap: boolean): Uint8Array {
	const start = file.position, complete = file.canRead(count), b = file.bytes(count);
	// The cursor only moves past complete data, i.e. incomplete data at the end of the file is read again.
	if(!complete) file.seek(start);
	else if(swap) for(let i = 0; i + 1 < count; i += 2) [b[i], b[i + 1]] = [b[i + 1], b[i]];
	return b;
}

/** His Master's Noise "Mupp" instrument extensions: 28 short waveforms and a script are stored in a pattern. */
function loadMuppInstruments(file: FileReader, snd: SoundFile): void {
	let muppCount = 0;
	for(let i = 1; i <= 31; i++) {
		file.seek(20 + (i - 1) * 30);
		if(!file.magic('Mupp')) continue;
		if(!snd.m_nInstruments) {
			snd.m_playBehaviour[D.kMODSampleSwap] = 1;
			snd.m_nInstruments = 31;
			for(let j = 1; j <= 31; j++) {
				const ins = (snd.Instruments[j] = new ModInstrument(j));
				ins.name = snd.Samples[j].name;
			}
		}
		const [muppPattern, loopStart, loopEnd] = file.exact(3);
		file.seek(1084 + 1024 * muppPattern);
		const startSample = snd.m_nSamples + 1;
		snd.setNumSamples(snd.m_nSamples + 28);
		for(let j = startSample; j <= snd.m_nSamples; j++) {
			const smp = snd.Samples[j];
			smp.nLength = smp.nLoopEnd = 32;
			smp.nFineTune = snd.Samples[i].nFineTune;
			smp.nVolume = snd.Samples[i].nVolume;
			smp.uFlags = D.CHN_LOOP;
			readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
		}
		const ins = snd.Instruments[i]!;
		ins.Keyboard.fill(startSample);
		const events: SynthEvent[] = [];
		const waveforms = file.exact(64), volumes = file.exact(64);
		for(let pos = 0; pos < 64; pos++) {
			events.push(Event.Mupp_SetWaveform(muppCount, waveforms[pos], volumes[pos]));
			if(pos === loopEnd && loopStart <= loopEnd) {
				events.push(Event.Jump(loopStart));
				break;
			}
		}
		ins.synthScripts.push(events);
		muppCount++;
	}
}

export function loadMOD(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.seek(1080) || !file.canRead(4)) return null;
	const magic = file.str(4);
	const info = checkMagic(magic);
	if(!info || info.numChannels < 1) return null;

	const snd = create(D.MOD_TYPE_MOD, info.numChannels);
	const behaviour = snd.m_playBehaviour;
	let isNoiseTracker = info.noiseTracker, genericMultiChannel = info.genericMultiChannel;
	const isStartrekker = info.startrekker, swap = info.swapBytes;
	const isInconexia = magic === 'M\0\0\0' || magic === '8\0\0\0';
	const isFLT8 = isStartrekker && snd.GetNumChannels() === 8;
	const isMdKd = magic === 'M.K.', isHMNT = magic === 'M&K!' || magic === 'FEST';
	if(info.vblank) behaviour[D.kMODVBlankTiming] = 1;

	const text = (b: Uint8Array): string => String.fromCharCode(...b);
	file.seek(0);
	snd.m_songName = spacePadded(text(readSwapped(file, 20, swap)));

	let maybeWOW = isMdKd, hasRepLen0 = false, hasEmptySampleWithVolume = false, hasLongSamples = false;
	let totalSampleLen = 0, wowSampleLen = 0, invalidBytes = 0;
	snd.setNumSamples(31);
	for(let i = 1; i <= 31; i++) {
		const b = readSwapped(file, 30, swap);
		const h = parseMODSampleHeader(b);
		const smp = snd.Samples[i];
		convertMODSample(h, smp, snd.GetNumChannels() === 4);
		smp.name = cleanSampleName(h.name);
		invalidBytes += invalidByteScore(h);
		totalSampleLen += smp.nLength;
		if(isHMNT) smp.nFineTune = -(((h.finetune << 3) << 24) >> 24);
		else if(smp.nLength > 65535) hasLongSamples = true;
		if(h.length && !h.loopLength) hasRepLen0 = true;
		else if(!h.length && h.volume === 64) hasEmptySampleWithVolume = true;
		if(maybeWOW) {
			// Some WOW files rely on sample length 1 being counted as well
			wowSampleLen += h.length * 2;
			// WOW files are converted 669 files, which don't support finetune or default volume
			if(h.finetune || (h.length > 0 && h.volume !== 64)) maybeWOW = false;
		}
	}
	// If there is too much binary garbage in the sample headers, reject the file.
	if(invalidBytes > info.invalidByteThreshold) return null;

	const [numOrders, restartPos, ...orderList] = readSwapped(file, 130, swap);
	file.seek(info.patternDataOffset);
	if(restartPos > 0) maybeWOW = false;
	if(!maybeWOW) wowSampleLen = 0;
	const orders = snd.Order.orders;
	orders.push(...orderList);
	let realOrders = numOrders;
	if(realOrders > 128) {
		// beatwave.mod by Sidewinder claims to have 129 orders.
		realOrders = 128;
	} else if(realOrders === 0) {
		realOrders = 128;
		while(realOrders > 1 && orders[realOrders - 1] === 0) realOrders--;
	}
	let numPatterns = getNumPatterns(file, snd, realOrders, totalSampleLen, wowSampleLen, false);
	if(maybeWOW && snd.GetNumChannels() === 8) {
		info.tracker = "Mod's Grave";
		genericMultiChannel = true;
	}
	const numChannels = snd.GetNumChannels();
	if(isFLT8) {
		// FLT8 has only even order items, so divide by two.
		for(let i = 0; i < orders.length; i++) orders[i] >>= 1;
	}
	realOrders--;
	snd.Order.restartPos = restartPos;
	// (Ultimate) Soundtracker didn't have a restart position, but instead stored a default tempo in this value.
	if(restartPos > realOrders || (restartPos === 0x78 && numChannels === 4)) snd.Order.restartPos = 0;

	snd.m_nMinPeriod = 14 * 4;
	snd.m_nMaxPeriod = 3424 * 4;
	// Prevent clipping based on number of channels
	snd.m_nSamplePreAmp = clamp(Math.trunc(256 / numChannels), 32, 128);
	snd.m_SongFlags = D.SONG_FORMAT_NO_VOLCOL; // SONG_ISAMIGA will be set conditionally
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 0xC0 : 0x40));

	const m = new ModCommand();
	let onlyAmigaNotes = true, fix7BitPanning = false, maxPanning = 0;
	if(!isNoiseTracker) {
		// Scan patterns for notes outside the Amiga range, NoiseTracker compatibility and the panning range
		let leftPanning = false, extendedPanning = false;
		isNoiseTracker = isMdKd && !hasEmptySampleWithVolume && !hasLongSamples;
		for(let pat = 0; pat < numPatterns; pat++) {
			let patternBreaks = 0;
			for(let i = 0; i < numChannels * 64; i++) {
				const d = readSwapped(file, 4, swap && pat === 0);
				decodeMODPatternEntry(d, m);
				const command = d[2] & 0x0F, param = d[3];
				if(m.isNote() && (m.note < D.NOTE_MIDDLEC - 12 || m.note >= D.NOTE_MIDDLEC + 24)) isNoiseTracker = onlyAmigaNotes = false;
				if((command > 0x06 && command < 0x0A) || (command === 0x0E && param > 0x01) || (command === 0x0F && param > 0x1F)
					|| (command === 0x0D && ++patternBreaks > 1)) isNoiseTracker = false;
				if(command === 0x08) {
					maxPanning = Math.max(maxPanning, param);
					if(param < 0x80) leftPanning = true;
					else if(param > 0x8F && param !== 0xA4) extendedPanning = true;
				} else if(command === 0x0E && (param & 0xF0) === 0x80) {
					maxPanning = Math.max(maxPanning, (param & 0x0F) << 4);
				}
			}
		}
		fix7BitPanning = leftPanning && !extendedPanning && maxPanning >= ENABLE_MOD_PANNING_THRESHOLD;
	}
	file.seek(info.patternDataOffset);

	const readChannels = isFLT8 ? 4 : numChannels;
	if(isFLT8) numPatterns++;
	let hasTempoCommands = false, definitelyCIA = hasLongSamples, filterState = false, filterTransitions = 0;
	for(let pat = 0; pat < numPatterns; pat++) {
		// FLT8: channels 1-4 and 5-8 are stored in consecutive patterns
		const second = isFLT8 && (pat & 1) !== 0;
		const index = isFLT8 ? pat >> 1 : pat;
		const pattern = second ? snd.Patterns[index]! : snd.insertPattern(index, 64);
		const lastInstrument = new Uint8Array(numChannels), instrWithoutNote = new Uint8Array(numChannels);
		for(let row = 0; row < 64; row++) {
			let hasSpeedOnRow = false, hasTempoOnRow = false;
			for(let chn = 0; chn < readChannels; chn++) {
				const d = readSwapped(file, 4, swap && pat === 0);
				decodeMODPatternEntry(d, m);
				let command = d[2] & 0x0F, param = d[3];
				if(command || param) {
					// No support for Startrekker assembly macros, and it always uses the VBlank timer.
					if(isStartrekker && command === 0x0E) command = param = 0;
					else if(isStartrekker && command === 0x0F && param > 0x1F) param = 0x1F;
					convertModCommand(m, command, param);
				}
				if(m.command === D.CMD_TEMPO) {
					hasTempoOnRow = true;
					if(m.param < 100) hasTempoCommands = true;
				} else if(m.command === D.CMD_SPEED) {
					hasSpeedOnRow = true;
				} else if(m.command === D.CMD_PATTERNBREAK && isNoiseTracker) {
					m.param = 0;
				} else if(m.command === D.CMD_TREMOLO && isHMNT) {
					m.command = D.CMD_HMN_MEGA_ARP;
				} else if(m.command === D.CMD_PANNING8 && fix7BitPanning) {
					// Fix MODs with 7-bit + surround panning
					if(m.param === 0xA4) m.setEffect(D.CMD_S3MCMDEX, 0x91);
					else m.param = Math.min(m.param * 2, 255);
				} else if(m.command === D.CMD_MODCMDEX && m.param < 0x10) {
					const state = !(m.param & 1);
					if(state !== filterState) {
						filterState = state;
						filterTransitions++;
					}
				}
				// Detect files that rely on ProTracker's on-the-fly sample swapping
				if(m.note === D.NOTE_NONE && m.instr > 0 && !isFLT8) {
					if(lastInstrument[chn] > 0 && lastInstrument[chn] !== m.instr && ++instrWithoutNote[chn] >= 4) behaviour[D.kMODSampleSwap] = 1;
				} else if(m.note !== D.NOTE_NONE) {
					instrWithoutNote[chn] = 0;
				}
				if(m.instr) lastInstrument[chn] = m.instr;
				pattern.set(row, second ? chn + 4 : chn, m);
			}
			if(hasSpeedOnRow && hasTempoOnRow) definitelyCIA = true;
		}
	}

	if(onlyAmigaNotes && !hasRepLen0 && (magic === 'M.K.' || magic === 'M!K!' || magic === 'PATT')) {
		// M.K. files that don't exceed the Amiga note limit (fixes mod.mothergoose)
		snd.m_SongFlags |= D.SONG_AMIGALIMITS | D.SONG_PT_MODE;
		for(const b of [D.kMODSampleSwap, D.kMODOutOfRangeNoteDelay, D.kMODTempoOnSecondTick]) behaviour[b] = 1;
		// Arbitrary threshold for deciding that 8xx effects are only used as sync markers
		if(maxPanning < ENABLE_MOD_PANNING_THRESHOLD) {
			behaviour[D.kMODIgnorePanning] = 1;
			if(restartPos !== 0x7F) behaviour[D.kMODOneShotLoops] = 1;
		}
	} else if(!onlyAmigaNotes && restartPos === 0x7F && isMdKd && restartPos + 1 >= realOrders) {
		info.tracker = 'Scream Tracker';
	}
	if(onlyAmigaNotes && !genericMultiChannel && filterTransitions < 7) snd.m_SongFlags |= D.SONG_ISAMIGA;
	if(genericMultiChannel || isMdKd || magic === 'M!K!') behaviour[D.kFT2MODTremoloRampWaveform] = 1;
	if(isInconexia) behaviour[D.kMODIgnorePanning] = 1;

	let anyADPCM = false;
	file.seek(info.patternDataOffset + readChannels * 64 * 4 * numPatterns);
	for(let i = 1; i <= 31; i++) {
		const smp = snd.Samples[i];
		if(!smp.nLength) continue;
		const format: SampleFormat = { bits: 8, stereo: false, encoding: 'signed' };
		if(isInconexia) {
			format.encoding = 'delta';
		} else if(file.magic('ADPCM')) {
			format.encoding = 'adpcm';
			anyADPCM = true;
		}
		const next = file.position + encodedSize(format, smp.nLength);
		// Loops may reach into the following sample
		if(isMdKd && onlyAmigaNotes && !hasEmptySampleWithVolume) smp.nLength = Math.max(smp.nLength, smp.nLoopEnd);
		readSample(smp, file, format);
		file.seek(next);
	}
	// XOR with 0xDF gives the message "TakeTrackered with version 0.9E!!!!!"
	if(numChannels <= 16 && file.magic(TAKETRACKER_MAGIC)) info.tracker = 'TakeTracker';
	else if(isMdKd && file.magic('\0\x11\x55\x33\x22\x11') && file.canRead(3)) info.tracker = 'Tetramed'; // 3 more bytes that differ between modules and Tetramed version, purpose unknown

	if(isHMNT) loadMuppInstruments(file, snd);

	// ProTracker's one-shot loops and sample swapping need a silent dummy sample.
	const dummy = snd.Samples[0];
	dummy.nLength = dummy.nLoopEnd = 2;
	dummy.nVolume = 0;
	dummy.uFlags = D.CHN_LOOP;
	dummy.allocate();

	// Fix VBlank MODs. Arbitrary threshold: 8 minutes.
	if((isMdKd || magic === 'M!K!') && hasTempoCommands && !definitelyCIA) {
		const [{ duration }] = snd.GetLength(AdjustMode.None);
		if(duration >= 480) {
			behaviour[D.kMODVBlankTiming] = 1;
			// If the song is even longer with VBlank timing, it was not meant to be used.
			if(snd.GetLength(AdjustMode.None, { mode: 'seconds', seconds: duration })[0].targetReached) behaviour[D.kMODVBlankTiming] = 0;
			else info.tracker = 'ProTracker (VBlank)';
		}
	}

	snd.formatType = 'mod';
	snd.formatName = `ProTracker MOD (${magic.replace(/[\0-\x1F]/g, ' ')})`;
	snd.trackerName = info.tracker + (anyADPCM ? ' (ADPCM packed)' : '');
	snd.charset = 'amiga_no_c1';
	return snd;
}
