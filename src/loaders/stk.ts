// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_stk.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, saturateRoundUint32, spacePadded } from '../util.ts';
import {
	classifyName, convertModCommand, countInvalidChars, countMalformedMODPatternData, decodeMODPatternEntry, getNumPatterns, hasDiskName,
	type MODSampleHeader, parseMODSampleHeader, readMODSample, setupMODPanning, validateMODPatternData,
} from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

// We'll have to do some heuristic checks to find out whether this is an old Ultimate Soundtracker module
// or if it was made with the newer Soundtracker versions.
// Thanks for Fraggie for this information! (https://www.un4seen.com/forum/?topic=14471.msg100829#msg100829)
const UST1_00 = 0, UST1_80 = 1, ST2_00_EXTERMINATOR = 2, ST_III = 3, ST_IX = 4, MST1_00 = 5, ST2_00 = 6;
const TRACKERS = [
	'Ultimate Soundtracker 1.0-1.21',
	'Ultimate Soundtracker 1.8-2.0',
	'SoundTracker 2.0 / D.O.C. SoundTracker II',
	'Defjam Soundtracker III / Alpha Flight SoundTracker IV / D.O.C. SoundTracker IV / VI',
	'D.O.C. SoundTracker IX',
	'Master Soundtracker 1.0',
	'SoundTracker 2.0 / 2.1 / 2.2',
];

const NUM_SAMPLES = 15, HEADER_SIZE = 20 + NUM_SAMPLES * 30 + 130, PATTERN_SIZE = 1024;

function validateHeader(title: string, samples: MODSampleHeader[], numOrders: number, tempo: number, maxPattern: number): boolean {
	// In theory, sample and song names should only ever contain printable ASCII chars and null.
	// However, there are quite a few SoundTracker modules in the wild with random characters. To still be able to
	// distinguish them from other formats, we just reject files with *too* many bogus characters.
	const invalidCharsInTitle = countInvalidChars(title);
	let invalidChars = invalidCharsInTitle, totalSampleLen = 0, allVolumes = 0, validNames = 0, invalidNames = 0;
	for(const h of samples) {
		invalidChars += countInvalidChars(h.name);
		// schmokk.mod has a non-zero value here but it should not be treated as finetune
		if(h.finetune) invalidChars += 16;
		const kind = classifyName(h.name);
		if(kind === 'ascii') validNames++;
		else if(kind === 'invalid') invalidNames++;
		// The length limit accounts for romantic.stk, which has a (valid) sample of length 72222
		if(invalidChars > 48 || h.volume > 64 || h.length > 37000) return false;
		totalSampleLen += h.length;
		allVolumes |= h.volume;
	}
	// scramble_2.mod has a lot of garbage in the song title, but it has lots of properly-formatted sample names.
	if(invalidCharsInTitle > 5 && (validNames < 4 || invalidNames > 1)) return false;
	// Without any audible samples, this might just be a random binary file (e.g. ID3 tags with tons of padding)
	if(!totalSampleLen || !allVolumes) return false;
	// ST's GUI limits tempo to [1, 220], but some mods have a tempo of 0 (explora3-death.mod).
	if(numOrders > 128 || tempo > 220 || maxPattern > 63) return false;
	// No playable song, and lots of null values => most likely a sparse binary file but not a module
	return tempo !== 0 || numOrders !== 0 || maxPattern !== 0;
}

export function loadSTK(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE)) return null;
	const title = file.str(20);
	const headers = Array.from({ length: NUM_SAMPLES }, () => parseMODSampleHeader(file.bytes(30)));
	const numOrders = file.u8();
	let tempo = file.u8();
	const orderList = file.bytes(128);
	if(!validateHeader(title, headers, numOrders, tempo, Math.max(...orderList))) return null;
	// Threshold: threshold for all patterns combined / max patterns * margin
	if(!validateMODPatternData(file, 512 / 64 * 2, false)) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	const behaviour = snd.m_playBehaviour, order = snd.Order;
	behaviour[D.kMODOneShotLoops] = 0;
	behaviour[D.kMODIgnorePanning] = behaviour[D.kMODSampleSwap] = 1;

	let version = UST1_00, hasDiskNames = true, totalSampleLen = 0;
	snd.setNumSamples(NUM_SAMPLES);
	file.seek(20);
	for(let i = 1; i <= NUM_SAMPLES; i++) {
		const smp = snd.Samples[i];
		const h = readMODSample(file, smp, true).header;
		smp.nFineTune = 0;
		totalSampleLen += smp.nLength;
		// Ultimate Soundtracker 1.8 and D.O.C. SoundTracker IX always have sample names containing disk names.
		if(hasDiskName(h)) hasDiskNames = false;
		// Loop start is always in bytes, not words, so don't trust the auto-fix magic in the sample header conversion (fixes loop of "st-01:asia" in mod.drag 10)
		if(h.loopLength > 1) {
			smp.nLoopStart = h.loopStart;
			smp.nLoopEnd = h.loopStart + h.loopLength * 2;
			smp.sanitizeLoops();
		}
		// UST only handles samples up to 9999 bytes. Master Soundtracker 1.0 and SoundTracker 2.0 introduce 32KB samples.
		if(h.length > 4999 || h.loopStart > 9999) version = Math.max(version, MST1_00);
	}

	file.seek(HEADER_SIZE);
	order.assignBytes(orderList);
	const numPatterns = getNumPatterns(file, snd, numOrders, totalSampleLen, 0, true);
	// Most likely just a file with lots of NULs at the start
	if(!tempo && !numOrders && numPatterns <= 1) return null;
	// Let's see if the file is too small (including some overhead for broken files like sll7.mod or ghostbus.mod)
	if(!file.canRead(Math.max(0, numPatterns * PATTERN_SIZE + totalSampleLen - 65536))) return null;

	// explora3-death.mod has a tempo of 0, and jjk55 by Jesper Kyd has a weird tempo set, but it needs to be ignored.
	if(!tempo || title.startsWith('jjk55\0')) tempo = 0x78;
	// Sample 7 in echoing.mod won't "loop" correctly if we don't convert the VBlank tempo.
	if(tempo !== 0x78) {
		// Convert to CIA timing
		order.setDefaultTempo(saturateRoundUint32((709379.0 * 125.0 / 50.0) / ((240 - tempo) * 122.0) * D.TEMPO_FRACT));
		// D.O.C. SoundTracker IX re-introduced the variable tempo after some other versions dropped it. Ultimate Soundtracker 1.8 adds variable tempo.
		if(version > UST1_80) version = Math.max(version, hasDiskNames ? ST_IX : MST1_00);
		else version = Math.max(version, hasDiskNames ? UST1_80 : ST2_00_EXTERMINATOR);
	}
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 856 * 4;
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_PT_MODE | D.SONG_FORMAT_NO_VOLCOL | D.SONG_AUTO_VOLSLIDE_STK;
	snd.m_songName = spacePadded(title);
	setupMODPanning(snd);

	// Scan patterns to identify Soundtracker versions and reject garbage.
	let illegalBytes = 0, totalNumDxx = 0, useAutoSlides = false;
	for(let pat = 0; pat < numPatterns; pat++) {
		const d = file.exact(PATTERN_SIZE);
		if(order.orders.includes(pat)) {
			// Some files have illegal bytes (e.g. STK.the final remix or the damaged crockets.mod), so only reject after an arbitrary threshold.
			// Unused patterns are not checked because some bad rips of the "operation wolf" soundtrack have garbage there.
			illegalBytes += countMalformedMODPatternData(d, false);
			if(illegalBytes > Math.max(512, numPatterns * 128)) return null;
		}
		let numDxx = 0, autoSlides = 0, emptyCmds = 0, has0xyArpeggio = false, has1xyArpeggio = false;
		for(let i = 0; i < PATTERN_SIZE; i += 4) {
			const eff = d[i + 2] & 0x0F, param = d[i + 3];
			// Check for empty space between the last Dxx command and the beginning of another pattern
			if(emptyCmds && !(d[i] | d[i + 1] | d[i + 2] | d[i + 3])) {
				emptyCmds = (emptyCmds + 1) & 0xFF;
				// Since there is a lot of empty space after the last Dxx command, we assume it's supposed to be a pattern break effect.
				if(emptyCmds > 32) version = ST2_00;
			} else {
				emptyCmds = 0;
			}
			switch(eff) {
			case 0x00:
				// Used by bally.mod (11) and bugbash4.mod (30, 40)
				if(version < ST2_00_EXTERMINATOR && !has1xyArpeggio && [0x37, 0x47, 0x11, 0x30, 0x40].includes(param)) {
					version = tempo !== 0x78 ? ST_IX : ST2_00_EXTERMINATOR;
					has0xyArpeggio = true;
				}
				break;
			case 0x01:
			case 0x02:
				if(param > 0x1F && version === UST1_80) {
					// If a 1xx / 2xx effect has a parameter greater than 0x20, it is assumed to be UST.
					version = hasDiskNames ? UST1_80 : UST1_00;
				} else if(eff === 1 && param > 0 && param < 0x03) {
					// This doesn't look like an arpeggio.
					version = Math.max(version, ST2_00_EXTERMINATOR);
				} else if(eff === 1 && (param === 0x37 || param === 0x47) && version <= ST2_00_EXTERMINATOR) {
					// This suspiciously looks like an arpeggio. Catch sleepwalk.mod by Karsten Obarski, which has a default tempo
					// of 125 rather than 120 in the header, so gets mis-identified as a later tracker version.
					version = hasDiskNames ? UST1_80 : UST1_00;
					has1xyArpeggio = true;
				}
				break;
			case 0x0B:
				version = ST2_00;
				break;
			case 0x0C:
				version = Math.max(version, ST2_00_EXTERMINATOR);
				break;
			case 0x0D:
				version = Math.max(version, ST2_00_EXTERMINATOR);
				emptyCmds = 1;
				// Ignore a possible tracking mistake in Blood Money title - who wants to do a pattern break on the first row anyway?
				if(param || i >= 16) numDxx = (numDxx + 1) & 0xFF;
				break;
			case 0x0E:
				version = Math.max(version, ST2_00_EXTERMINATOR);
				if(param > 1 || ++autoSlides > 1) useAutoSlides = true;
				break;
			case 0x0F:
				version = Math.max(version, ST_III);
				break;
			}
		}
		// Not many Dxx commands in one pattern means they were probably pattern breaks
		if(numDxx > 0 && numDxx < 3) version = ST2_00;
		// multi_megamix.mod: The 0xy arpeggios are probably just leftovers from editing. Assume original UST effect interpretation.
		if(has0xyArpeggio && has1xyArpeggio && version > UST1_80) version = UST1_80;
		totalNumDxx += numDxx;
	}
	// If there is a huge number of Dxx commands, this is extremely unlikely to be a SoundTracker 2.0 module
	if(totalNumDxx > numPatterns + 32 && version === ST2_00) version = MST1_00;

	file.seek(HEADER_SIZE);
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const d = file.exact(PATTERN_SIZE), pattern = snd.insertPattern(pat, 64);
		for(let i = 0; i < 256; i++) {
			const cell = d.subarray(i * 4, i * 4 + 4);
			decodeMODPatternEntry(cell, m);
			convertEffect(m, cell[2] & 0x0F, cell[3], version, useAutoSlides);
			pattern.set(i >> 2, i & 3, m);
		}
	}

	snd.formatName = 'Soundtracker';
	snd.formatType = 'stk';
	snd.trackerName = TRACKERS[version];
	snd.charset = 'amiga_no_c1';

	for(let i = 1; i <= NUM_SAMPLES; i++) {
		// Looped samples in (Ultimate) Soundtracker seem to ignore all sample data before the actual loop start.
		// This avoids the clicks in the first sample of pretend.mod by Karsten Obarski.
		const smp = snd.Samples[i];
		file.skip(smp.nLoopStart);
		smp.nLength -= smp.nLoopStart;
		smp.nLoopEnd -= smp.nLoopStart;
		smp.nLoopStart = 0;
		readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
	}
	return snd;
}

function convertEffect(m: ModCommand, command: number, param: number, version: number, useAutoSlides: boolean): void {
	if(!command && !param) return;
	if(command === 0x0D) {
		// Dxy is volume slide in some Soundtracker versions, D00 is a pattern break in the latest versions.
		if(version !== ST2_00) command = 0x0A;
		else param = 0;
	} else if(command === 0x0C) {
		// Volume is sent as-is to the chip, which ignores the highest bit.
		param &= 0x7F;
	} else if(command === 0x0E && (param > 0x01 || version < ST_IX) && useAutoSlides) {
		m.setEffect(D.CMD_AUTO_VOLUMESLIDE, param);
		return;
	} else if(command === 0x0F) {
		// Only the low nibble is evaluated in Soundtracker.
		param &= 0x0F;
	}
	if(version > UST1_80) {
		convertModCommand(m, command, param);
		return;
	}
	// UST effects
	m.setEffect(D.CMD_NONE, param);
	if(command === 1) m.command = D.CMD_ARPEGGIO;
	else if(command === 2 && param & 0x0F) m.setEffect(D.CMD_PORTAMENTOUP, param & 0x0F);
	else if(command === 2 && param >> 4) m.setEffect(D.CMD_PORTAMENTODOWN, param >> 4);
}
