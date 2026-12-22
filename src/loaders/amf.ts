// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_amf.cpp.
// There are two types of AMF files: the ASYLUM Music Format (used in Crusader: No Remorse and Crusader: No Regret)
// and Advanced Music Format (DSMI / Digital Sound And Music Interface, used in various games such as Pinball World).

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import type { ModSample } from '../sample.ts';
import { clamp, FileReader, nullTerminated, toInt8 } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const ASYLUM_SAMPLE_HEADER_SIZE = 37;

export function loadAMFAsylum(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(38) || !file.magic('ASYLUM Music Format V1.0\0')) return null;
	file.skip(7);
	const speed = file.u8(), tempo = file.u8(), numSamples = file.u8(), numPatterns = file.u8(), numOrders = file.u8(), restartPos = file.u8();
	if(numSamples > 64 || !file.canRead(256 + 64 * ASYLUM_SAMPLE_HEADER_SIZE + 64 * 4 * 8 * numPatterns)) return null;

	const snd = create(D.MOD_TYPE_AMF0, 8);
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 0xC0 : 0x40));
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(tempo);
	if(restartPos < numOrders) snd.Order.restartPos = restartPos;
	snd.Order.assignBytes(file.bytes(256).subarray(0, numOrders));

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(22));
		smp.nFineTune = MOD2XMFineTune(file.u8());
		smp.nVolume = Math.min(file.u8(), 64) * 4;
		smp.RelativeTone = file.i8();
		smp.nLength = file.u32();
		const loopStart = file.u32(), loopLength = file.u32(), loopEnd = (loopStart + loopLength) >>> 0;
		if(loopLength > 2 && loopEnd <= smp.nLength) {
			smp.setFlag(D.CHN_LOOP);
			smp.nLoopStart = loopStart;
			smp.nLoopEnd = loopEnd;
		}
	}
	file.skip((64 - numSamples) * ASYLUM_SAMPLE_HEADER_SIZE);

	for(let pat = 0; pat < numPatterns; pat++) {
		snd.insertPattern(pat, 64).forEach(m => {
			const note = file.u8();
			if(note && note + 12 + D.NOTE_MIN <= D.NOTE_MAX) m.note = note + 12 + D.NOTE_MIN;
			m.instr = file.u8();
			const command = file.u8(), param = file.u8();
			convertModCommand(m, command, param);
		});
	}
	for(let i = 1; i <= numSamples; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'signed' });

	snd.formatType = 'amf';
	snd.formatName = 'ASYLUM Music Format';
	snd.charset = 'cp437';
	return snd;
}

/** DSMI effects 0x00 to 0x17 */
const EFFECTS: readonly number[] = [
	D.CMD_NONE, D.CMD_SPEED, D.CMD_VOLUMESLIDE, D.CMD_VOLUME,
	D.CMD_PORTAMENTOUP, D.CMD_NONE, D.CMD_TONEPORTAMENTO, D.CMD_TREMOR,
	D.CMD_ARPEGGIO, D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL,
	D.CMD_PATTERNBREAK, D.CMD_POSITIONJUMP, D.CMD_NONE, D.CMD_RETRIG,
	D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTOUP, D.CMD_S3MCMDEX,
	D.CMD_S3MCMDEX, D.CMD_TEMPO, D.CMD_PORTAMENTOUP, D.CMD_PANNING8,
];

function convertEffect(m: ModCommand, effect: number, param: number): void {
	let command = EFFECTS[effect] ?? D.CMD_NONE;
	const negative = (param & 0x80) !== 0;
	switch(effect) {
	case 0x02: // Volume Slide
	case 0x0A: // Tone Porta + Vol Slide
	case 0x0B: // Vibrato + Vol Slide
		param = negative ? -param & 0x0F : (param & 0x0F) << 4;
		break;
	case 0x03: // Volume
		param = Math.min(param, 64);
		if(m.volcmd === D.VOLCMD_NONE || m.volcmd === D.VOLCMD_VOLUME) {
			m.setVolume(D.VOLCMD_VOLUME, param);
			return;
		}
		break;
	case 0x04: // Porta Up/Down
		if(negative) param = -param & 0x7F;
		else command = D.CMD_PORTAMENTODOWN;
		break;
	case 0x11: // Fine Volume Slide
		if(!param) return;
		param = negative ? 0xF0 | (-param & 0x0F) : 0x0F | ((param & 0x0F) << 4);
		break;
	case 0x12: // Fine Portamento
	case 0x16: // Extra Fine Portamento
		if(!param) return;
		command = negative ? D.CMD_PORTAMENTOUP : D.CMD_PORTAMENTODOWN;
		param = (negative ? -param & 0x0F : param) | 0xF0;
		break;
	case 0x13: // Note Delay
		param = 0xD0 | (param & 0x0F);
		break;
	case 0x14: // Note Cut
		param = 0xC0 | (param & 0x0F);
		break;
	case 0x17: // Panning
		if(param === 100) {
			// History lesson intermission: According to Otto Chrons, he remembers that he added support
			// for 8A4 / XA4 "surround" panning in DMP for MOD and S3M files before any other trackers did,
			// So DSMI / DMP are most likely the original source of these 7-bit panning + surround commands!
			param = 0xA4;
		} else {
			param = clamp(toInt8(param) + 64, 0, 128);
			if(m.command !== D.CMD_NONE) {
				// Move to volume column if required
				if(m.volcmd === D.VOLCMD_NONE || m.volcmd === D.VOLCMD_PANNING) m.setVolume(D.VOLCMD_PANNING, param >> 1);
				return;
			}
		}
		break;
	}
	if(command !== D.CMD_NONE) m.setEffect(command, param);
}

/** Reads a single track (channel) into a pattern. */
function readTrack(pattern: Pattern, chn: number, file: FileReader): void {
	file.seek(0);
	const m = new ModCommand();
	while(file.canRead(3)) {
		const row = file.u8(), command = file.u8(), value = file.u8();
		if(row >= pattern.numRows) break;
		pattern.get(row, chn, m);
		if(command < 0x7F) {
			// Note + Volume
			if(command === 0 && value === 0) {
				m.note = D.NOTE_NOTECUT;
			} else {
				m.note = command + D.NOTE_MIN;
				if(value !== 0xFF) m.setVolume(D.VOLCMD_VOLUME, value);
			}
		} else if(command === 0x80) {
			m.instr = (value + 1) & 0xFF;
		} else if(command !== 0x7F) {
			// 7F is an instrument without note retrigger in MOD (no need to do anything here, should be preceded by 0x80 command)
			convertEffect(m, command & 0x7F, value);
		}
		pattern.set(row, chn, m);
	}
}

/** Reads a sample header into `smp` and returns the position of the sample data. */
function readSampleHeader(file: FileReader, smp: ModSample, version: number, compact: boolean, truncated: boolean): number {
	const old = version < 10;
	let h: FileReader;
	if(compact) {
		h = file.struct(20);
	} else if(old) {
		h = file.struct(59);
	} else {
		const size = truncated ? 59 : 65;
		h = new FileReader(file.chunk(size).bytes(65));
	}
	const type = h.u8();
	if(compact) {
		smp.filename = nullTerminated(h.str(1));
	} else {
		smp.name = nullTerminated(h.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.filename = nullTerminated(h.str(13).slice(0, 12));
	}
	const index = h.u32();
	smp.nLength = old ? h.u16() : h.u32();
	smp.nC5Speed = h.u16();
	smp.nVolume = Math.min(h.u8(), 64) * 4;
	smp.nLoopStart = old ? h.u16() : h.u32();
	smp.nLoopEnd = old ? h.u16() : compact ? h.u24() : h.u32();
	if(old && smp.nLoopEnd === 0xFFFF) smp.nLoopStart = smp.nLoopEnd = 0;
	if(truncated && smp.nLoopStart > 0) smp.nLoopEnd = smp.nLength;
	if(type !== 0 && smp.nLoopEnd > smp.nLoopStart + 2 && smp.nLoopEnd <= smp.nLength) smp.setFlag(D.CHN_LOOP);
	return index;
}

/** M2AMF 1.3 included with DMP 2.32 wrote new (v10+) sample headers, but using the old struct length. */
function hasTruncatedSampleHeaders(file: FileReader, numSamples: number): boolean {
	const start = file.position;
	let truncated = false;
	for(let i = 0; i < numSamples && !truncated && file.canRead(65); i++) {
		const type = file.u8();
		file.skip(32 + 13);
		const index = file.u32(), length = file.u32();
		file.skip(2);
		const volume = file.u8(), loopStart = file.u32(), loopEnd = file.u32();
		truncated = type > 1 || index > numSamples || length > 0x100000 || volume > 64 || loopStart > length || loopEnd > length;
	}
	file.seek(start);
	return truncated;
}

export function loadAMFDSMI(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(4)) return null;
	// "AMF" for regular AMF files, "DMF" for the compact format found in Webfoot games
	const magic = file.str(3), version = file.u8();
	// Version checks for the compact format are only an assumption; all Webfoot games use version 14 files, but we can probably assume
	// that if there are earlier versions, they differ in exactly the same way from regular AMF as those files do.
	const compact = magic === 'DMF' && version >= 10 && version <= 14;
	if(!compact && (magic !== 'AMF' || (version !== 1 && version < 8) || version > 14 || !file.canRead(32))) return null;
	const title = compact ? '' : file.str(32);
	if(!file.canRead(1)) return null;
	const header = file.chunk(version >= 9 ? 5 : 4).bytes(5);
	const [numSamples, numOrders] = header, numTracks = header[2] | (header[3] << 8);
	if(!numSamples || !numOrders || !numTracks) return null;
	if(version >= 9 && (header[4] < 1 || header[4] > (version < 12 ? 16 : 32))) return null;

	const snd = create(D.MOD_TYPE_AMF, version < 9 ? 4 : header[4]);
	const numChannels = snd.GetNumChannels();
	snd.m_songName = nullTerminated(title);

	if(version < 11) {
		// Internally, DSMI assigns an Amiga-like LRRL panning scheme to the channels in pre-v11 files,
		// but channels are stored in LRLR order (0 1 3 2 typically). The channel remap table that follows
		// would normally undo this mapping, so that the panning is as expected again.
		// This can be observed by looking at a 4-channel MOD and the converted AMF file: The last two channels are swapped.
		// We ignore all this mess and simply assume that all AMF files use the standard remap table.
		if(version >= 9) file.skip(16);
		snd.ChnSettings.forEach((chn, i) => (chn.nPan = i & 1 ? 0xC0 : 0x40));
	} else {
		for(const chn of snd.ChnSettings) {
			const pan = file.i8();
			if(pan === 100) chn.dwFlags = D.CHN_SURROUND;
			else chn.nPan = clamp((pan + 64) * 2, 0, 256);
		}
		file.skip((version >= 12 ? 32 : 16) - numChannels);
	}

	let tempo = 125, speed = 6;
	if(version >= 13) {
		const h = file.struct(2);
		tempo = h.u8();
		if(tempo < 32) tempo = 125;
		speed = h.u8();
	}
	snd.Order.setDefaultTempoInt(tempo);
	snd.Order.setDefaultSpeed(speed);

	const patternLength: number[] = [];
	const trackStart = file.position + (version >= 14 ? 2 : 0);
	for(let ord = 0; ord < numOrders; ord++) {
		snd.Order.orders.push(ord);
		patternLength.push(version >= 14 ? file.u16() : 64);
		// Track positions will be read as needed.
		file.skip(numChannels * 2);
	}

	const truncated = version === 10 && !compact && hasTruncatedSampleHeaders(file, numSamples);
	snd.setNumSamples(numSamples);
	const sampleMap = snd.Samples.slice(1).map(smp => readSampleHeader(file, smp, version, compact, truncated));

	if(!file.canRead(numTracks * 2)) return null;
	const trackMap = file.array(numTracks, 'u16');
	const trackCount = trackMap.reduce((a, b) => Math.max(a, b), 0);
	const tracks: (FileReader | null)[] = [];
	for(let i = 0; i < trackCount; i++) {
		// Track size is a 16-Bit value describing the number of byte triplets in this track, followed by a track type byte.
		const numEvents = file.u16();
		file.skip(1);
		tracks.push(numEvents ? file.chunk(numEvents * 3 + (version === 1 ? 3 : 0)) : null);
	}

	// Note: in theory a sample can be reused by several instruments and appear in a different order in the file
	// However, M2AMF doesn't take advantage of this and just writes instruments in the order they appear,
	// without de-duplicating identical sample data.
	for(let i = 1; i <= numSamples && file.canRead(1); i++) {
		const start = file.position;
		sampleMap.forEach((index, target) => {
			if(index !== i) return;
			file.seek(start);
			const smp = snd.Samples[target + 1];
			readSample(smp, file, { bits: 8, stereo: false, encoding: compact ? 'delta' : 'unsigned' });
			// Unsigned delta samples, how novel!
			if(compact && smp.data) for(let k = 0; k < smp.nLength; k++) smp.data[smp.start + k] ^= 0x80;
		});
	}

	// Create the patterns from the list of tracks
	for(let pat = 0; pat < numOrders; pat++) {
		if(!patternLength[pat] || patternLength[pat] > D.MAX_PATTERN_ROWS) continue;
		const pattern = snd.insertPattern(pat, patternLength[pat]);
		file.seek(trackStart + pat * (numChannels * 2 + (version >= 14 ? 2 : 0)));
		if(!file.canRead(numChannels * 2)) continue;
		for(let chn = 0; chn < numChannels; chn++) {
			const track = tracks[(trackMap[file.u16() - 1] ?? 0) - 1];
			if(track) readTrack(pattern, chn, track);
		}
	}

	snd.formatType = compact ? 'dmf' : 'amf';
	snd.formatName = `DSMI Advanced Music Format ${compact ? '(Compact) ' : ''}v${version}`;
	snd.charset = 'cp437';
	return snd;
}
