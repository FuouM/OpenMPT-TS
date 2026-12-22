// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_stp.cpp.
// Soundtracker Pro II. "To create shorter patterns, simply create shorter patterns."

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, nullTerminated, roundHalfAway, saturateRoundUint32, toInt8 } from '../util.ts';
import { setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

interface Loop {
	start: number;
	length: number;
	/** Samples that contain only this section, or 0. */
	looped: number;
	nonLooped: number;
}
const NUM_CUES = 9;

/** Raw tempo. 3546 is the resulting CIA timer value when using 4F7D (tempo 125 bpm) command in STProII */
const convertTempo = (ciaSpeed: number): number => saturateRoundUint32(((125.0 * 3546.0) / ciaSpeed) * D.TEMPO_FRACT);

function readSampleHeader(chunk: FileReader, smp: ModSample): { finetune: number } {
	const h = chunk.struct(20);
	const length = h.u32be(), volume = h.u8();
	h.skip(1);
	const loopStart = h.u32be(), loopLength = h.u32be();
	h.skip(4); // Default command and period to put next to note when editing patterns; not relevant for playback
	smp.nLength = length;
	smp.nVolume = 4 * Math.min(volume, 64);
	smp.nLoopStart = loopStart >= length ? (length - 1) >>> 0 : loopStart;
	smp.nLoopEnd = Math.min((loopStart + loopLength) >>> 0, length);
	if(smp.nLoopStart > smp.nLoopEnd) {
		smp.nLoopStart = smp.nLoopEnd = 0;
	} else if(smp.nLoopEnd > smp.nLoopStart) {
		smp.setFlag(D.CHN_LOOP);
		smp.cues[0] = smp.nLoopStart;
	}
	return { finetune: h.u8() };
}

/** Copies all properties but the name and the waveform. */
function copyProperties(src: ModSample, dest: ModSample): void {
	const { name } = dest;
	Object.assign(dest, src, { name, data: null, cues: [...src.cues] });
}

function convertLoopSlice(src: ModSample, dest: ModSample, start: number, length: number, loop: boolean): void {
	if(!src.HasSampleData() || start >= src.nLength || src.nLength - start < length) return;
	copyProperties(src, dest);
	dest.nLength = length;
	if(!dest.allocate()) return;
	// only preserve cue points if the target sample length is the same
	if(length !== src.nLength) dest.cues.fill(0);
	dest.data!.set(src.data!.subarray(src.start + start, src.start + start + length), dest.start);
	dest.setFlag(D.CHN_LOOP, loop);
	dest.nLoopStart = 0;
	dest.nLoopEnd = loop ? length : 0;
}

/** Rearranges the sample so that all looped sections follow each other. */
function convertLoopSequence(smp: ModSample, loops: Loop[]): void {
	// This should only modify a sample if it has more than one loop
	// (otherwise, it behaves like a normal sample loop)
	if(!smp.HasSampleData() || loops.length < 2) return;
	let length = 0, numLoops = 0;
	for(const loop of loops) {
		// If adding this loop would cause the sample length to exceed maximum, then limit and bail out
		if(loop.start >= smp.nLength || smp.nLength - loop.start < loop.length || length > D.MAX_SAMPLE_LENGTH - loop.length) break;
		length += loop.length;
		numLoops++;
	}
	const src = smp.data!, srcStart = smp.start, oldLength = smp.nLength;
	smp.nLength = length;
	if(!smp.allocate()) {
		smp.data = src;
		smp.nLength = oldLength;
		return;
	}
	let pos = 0;
	for(let i = 0; i < numLoops; i++) {
		const loop = loops[i];
		smp.data!.set(src.subarray(srcStart + loop.start, srcStart + loop.start + loop.length), smp.start + pos);
		// update loop info based on position in edited sample
		loop.start = pos;
		if(i > 0 && i <= NUM_CUES) smp.cues[i - 1] = pos;
		pos += loop.length;
	}
	smp.nLoopStart = 0;
	smp.nLoopEnd = length;
	smp.setFlag(D.CHN_LOOP);
}

export function loadSTP(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(204) || !file.magic('STP3')) return null;
	const version = file.u16be(), numOrders = file.u8();
	let patternLength = file.u8();
	const orders = file.bytes(128);
	const speed = file.u16be();
	let speedFrac = file.u16be() & 0xFF;
	const timerCount = file.u16be();
	file.skip(6);
	const midiCount = file.u16be();
	file.skip(50);
	const numSamples = file.u16be(), sampleStructSize = file.u16be();
	if(version > 2 || numOrders > 128 || numSamples >= D.MAX_SAMPLES || timerCount === 0 || midiCount !== 50) return null;

	const snd = create(D.MOD_TYPE_STP, 4);
	snd.formatName = `Soundtracker Pro II v${version}`;
	snd.formatType = 'stp';
	snd.charset = 'amiga_no_c1';
	snd.m_SongFlags |= D.SONG_AUTO_TONEPORTA | D.SONG_AUTO_GLOBALVOL | D.SONG_AUTO_VIBRATO | D.SONG_AUTO_TREMOLO;
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempo(convertTempo(timerCount));
	snd.m_nMinPeriod = 14 * 4;
	snd.m_nMaxPeriod = 3424 * 4;
	snd.Order.assignBytes(orders.subarray(0, numOrders));

	const loopInfo: Loop[][] = [];
	/** Non-looped versions of samples with loops (when needed) */
	const nonLooped: number[] = [];
	for(let i = 0; i < numSamples; i++) {
		const actualSmp = file.u16be();
		if(actualSmp === 0 || actualSmp >= D.MAX_SAMPLES) return null;
		const chunk = file.chunk(version === 2 ? (file.u32be() - 2) >>> 0 : sampleStructSize);
		snd.setNumSamples(Math.max(snd.m_nSamples, actualSmp));
		const smp = snd.Samples[actualSmp] = new ModSample();
		// Path, flags (which are all not relevant for us) and filename / sample text
		if(version < 2) {
			smp.filename = nullTerminated(chunk.str(31)).slice(0, D.MAX_SAMPLEFILENAME - 1);
			chunk.skip(1);
			smp.name = nullTerminated(chunk.str(30));
		} else {
			smp.filename = chunk.cstr(257).slice(0, D.MAX_SAMPLEFILENAME - 1);
			chunk.skip(1);
			smp.name = chunk.cstr(31);
			// Seek to even boundary
			if(chunk.position % 2) chunk.skip(1);
		}
		const { finetune } = readSampleHeader(chunk, smp);
		if(version === 2) smp.nFineTune = toInt8(finetune << 3);
		if(version >= 1) {
			while(loopInfo.length < snd.m_nSamples) {
				loopInfo.push([]);
				nonLooped.push(0);
			}
			const loops: Loop[] = loopInfo[actualSmp - 1] = [];
			const numLoops = file.u16be();
			if(!file.canRead(numLoops * 8)) return null;
			if(numLoops === 0 && smp.uFlags & D.CHN_LOOP) loops.push({ start: smp.nLoopStart, length: smp.nLoopEnd - smp.nLoopStart, looped: 0, nonLooped: 0 });
			for(let l = 0; l < numLoops; l++) loops.push({ start: file.u32be(), length: file.u32be(), looped: 0, nonLooped: 0 });
		}
	}
	const samplesInFile = snd.m_nSamples;

	const numPatterns = version === 0 ? file.u16be() : 128;
	let channels = 4;
	if(version > 0) {
		// Scan for total number of channels
		const patOffset = file.position;
		for(let pat = 0; pat < numPatterns; pat++) {
			if(file.u16be() === 0xFFFF) break;
			patternLength = file.u16be();
			channels = file.u16be();
			if(channels > D.MAX_BASECHANNELS) return null;
			snd.setNumChannels(Math.max(snd.GetNumChannels(), channels));
			file.skip(channels * patternLength * 4);
		}
		file.seek(patOffset);
	}

	/** Creates another sample for a part of an existing one if there is no such sample yet. */
	const newSample = (existing: number): number => {
		if(existing || snd.m_nSamples >= D.MAX_SAMPLES - 1) return existing;
		snd.setNumSamples(snd.m_nSamples + 1);
		return snd.m_nSamples;
	};
	const m = new ModCommand();
	/** Handles the commands that play sections of a sample. */
	const convertLoopCommand = (command: number, loops: Loop[], instr: number): void => {
		m.param = (m.param - 1) & 0xFF;
		if((command === 0x16 || command === 0x18) && m.param < Math.min(NUM_CUES, loops.length)) m.setVolume(D.VOLCMD_OFFSET, m.param);
		if(command === 0x18) {
			// switch to non-looped version of sample and create it if needed
			nonLooped[instr - 1] = newSample(nonLooped[instr - 1]);
			m.instr = nonLooped[instr - 1] & 0xFF;
		} else if(command !== 0x16 && m.param < loops.length) {
			const loop = loops[m.param], key = command === 0x17 ? 'looped' : 'nonLooped';
			loop[key] = newSample(loop[key]);
			m.instr = loop[key] & 0xFF;
		}
	};
	const convertEffect = (command: number): void => {
		const { param } = m;
		// Volume slides not only have their nibbles swapped, but the up and down parameters also add up
		const totalSlide = (param & 0x0F) - (param >> 4);
		const slideParam = totalSlide > 0 ? totalSlide << 4 : -totalSlide;
		if((command & 0xF0) === 0xF0) {
			// 12-bit CIA tempo
			const ciaTempo = ((command & 0x0F) << 8) | param;
			if(ciaTempo) m.setEffect(D.CMD_TEMPO, clamp(roundHalfAway(convertTempo(ciaTempo) / D.TEMPO_FRACT), 0, 255));
			return;
		}
		switch(command) {
		case 0x00: // arpeggio
			if(param) m.command = D.CMD_ARPEGGIO;
			break;
		case 0x01: // portamento up
			if(param) m.command = D.CMD_PORTAMENTOUP;
			break;
		case 0x02: // portamento down
			if(param) m.command = D.CMD_PORTAMENTODOWN;
			break;
		case 0x03: m.command = D.CMD_AUTO_PORTAUP_FINE; break;
		case 0x04: m.command = D.CMD_AUTO_PORTADOWN_FINE; break;
		case 0x05: m.command = D.CMD_AUTO_PORTAUP; break;
		case 0x06: m.command = D.CMD_AUTO_PORTADOWN; break;
		case 0x07: m.command = D.CMD_GLOBALVOLUME; break;
		case 0x08: // auto global fine volume slide
			if(totalSlide) m.setEffect(D.CMD_GLOBALVOLSLIDE, slideParam | (totalSlide < 0 ? 0xF0 : 0x0F));
			break;
		case 0x09: m.setEffect(D.CMD_MODCMDEX, 0x10 | Math.min(param, 15)); break; // fine portamento up
		case 0x0A: m.setEffect(D.CMD_MODCMDEX, 0x20 | Math.min(param, 15)); break; // fine portamento down
		case 0x0B: m.setEffect(D.CMD_AUTO_VOLUMESLIDE, slideParam); break; // auto fine volume slide
		case 0x0C: m.setVolume(D.VOLCMD_VOLUME, Math.min(param, 64)); break;
		case 0x0D: // volume slide (param is swapped compared to .mod)
			if(totalSlide < 0) m.setVolume(D.VOLCMD_VOLSLIDEDOWN, slideParam & 0x0F);
			else if(totalSlide > 0) m.setVolume(D.VOLCMD_VOLSLIDEUP, slideParam >> 4);
			break;
		case 0x0E: m.setEffect(D.CMD_MODCMDEX, param ? 0 : 1); break; // set filter (also uses opposite value compared to .mod)
		case 0x0F: // set speed
			speedFrac = param & 0x0F;
			m.setEffect(D.CMD_SPEED, param >> 4);
			break;
		case 0x10: m.command = D.CMD_VIBRATO; break; // auto vibrato
		case 0x11: m.command = D.CMD_TREMOLO; break; // auto tremolo
		case 0x12: m.command = D.CMD_PATTERNBREAK; break;
		case 0x13: m.command = D.CMD_TONEPORTAMENTO; break; // auto tone portamento
		case 0x14: m.command = D.CMD_POSITIONJUMP; break;
		case 0x16: // start loop sequence
		case 0x17: // play only loop nn
		case 0x18: // play sequence without loop
		case 0x19: // play only loop nn without loop
			if(m.instr && m.instr <= loopInfo.length) convertLoopCommand(command, loopInfo[m.instr - 1], m.instr);
			break;
		case 0x1D: // fine volume slide (nibble order also swapped)
			if(totalSlide < 0) m.setEffect(D.CMD_MODCMDEX, 0xB0 | (slideParam & 0x0F));
			else if(totalSlide > 0) m.setEffect(D.CMD_MODCMDEX, 0xA0 | (slideParam >> 4));
			break;
		case 0x20: // "delayed fade"
			// just behave like either a normal fade or a notecut depending on the speed
			if(param & 0xF0) m.setEffect(D.CMD_AUTO_VOLUMESLIDE, param >> 4);
			else m.setEffect(D.CMD_MODCMDEX, 0xC0 | param);
			break;
		case 0x21: m.setEffect(D.CMD_MODCMDEX, 0xD0 | Math.min(param, 15)); break; // note delay
		case 0x22: m.setEffect(D.CMD_MODCMDEX, 0x90 | Math.min(param, 15)); break; // retrigger note
		case 0x49: m.command = D.CMD_OFFSET; break;
		case 0x4E: // other protracker commands (pattern loop / delay)
			if((param & 0xF0) === 0x60 || (param & 0xF0) === 0xE0) m.command = D.CMD_MODCMDEX;
			break;
		case 0x4F: // set speed/tempo
			if(param < 0x20) {
				m.command = D.CMD_SPEED;
				speedFrac = 0;
			} else {
				m.command = D.CMD_TEMPO;
			}
			break;
		}
	};

	for(let pat = 0; pat < numPatterns; pat++) {
		let actualPat = pat;
		if(version > 0) {
			actualPat = file.u16be();
			if(actualPat === 0xFFFF) break;
			patternLength = file.u16be();
			channels = file.u16be();
		}
		const size = channels * patternLength * 4;
		if(!file.canRead(size)) break;
		if(patternLength === 0 || patternLength > D.MAX_PATTERN_ROWS || snd.isPattern(actualPat)) {
			file.skip(size);
			continue;
		}
		const pattern = snd.insertPattern(actualPat, patternLength);
		for(let row = 0; row < patternLength; row++) {
			// if a fractional speed value is in use then determine if we should stick a fine pattern delay somewhere (every 4th row, 2nd row, or 3 out of 4 rows)
			const quarters = speedFrac & 3;
			let shouldDelay = quarters === 1 ? (row & 3) === 0 : quarters === 2 ? (row & 1) === 0 : quarters === 3 && (row & 3) !== 3;
			for(let chn = 0; chn < channels; chn++) {
				m.clear();
				m.instr = file.u8();
				const note = file.u8(), command = file.u8();
				if(note) m.note = (D.NOTE_MIDDLEC - 36 + note) & 0xFF;
				m.param = file.u8();
				convertEffect(command);
				// try to place/combine all remaining running effects.
				if(shouldDelay && m.command === D.CMD_NONE) {
					// insert a fine pattern delay here
					m.setEffect(D.CMD_S3MCMDEX, 0x61);
					shouldDelay = false;
				}
				pattern.set(row, chn, m);
			}
		}
	}

	// after we know how many channels there really are...
	snd.m_nSamplePreAmp = Math.trunc(256 / snd.GetNumChannels());
	setupMODPanning(snd);

	// Skip over scripts and drumpad info
	if(version > 0) {
		while(file.canRead(2)) {
			if(file.u16be() === 0xFFFF) break;
			file.skip(2);
			file.skip(file.u32be());
		}
		file.skip(17 * 2);
	}

	for(let i = 1; i <= samplesInFile; i++) {
		const smp = snd.Samples[i];
		if(!smp.nLength) continue;
		readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
		if(i > loopInfo.length) continue;
		const loops = loopInfo[i - 1];
		convertLoopSequence(smp, loops);
		// make a non-looping duplicate of this sample if needed
		if(nonLooped[i - 1]) convertLoopSlice(smp, snd.Samples[nonLooped[i - 1]], 0, smp.nLength, false);
		for(const loop of loops) {
			// make duplicate samples for this individual section if needed
			if(loop.looped) convertLoopSlice(smp, snd.Samples[loop.looped], loop.start, loop.length, true);
			if(loop.nonLooped) convertLoopSlice(smp, snd.Samples[loop.nonLooped], loop.start, loop.length, false);
		}
	}
	return snd;
}
