// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_fc.cpp.

import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { Event, fixupJumpTarget, type SynthEvent } from '../instrumentsynth.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { FileReader } from '../util.ts';
import { setupMODPanning } from './modtools.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 100, PLAYLIST_ENTRY_SIZE = 13, NUM_ROWS = 32, PATTERN_END = 0x49;
const MAX_FC_SIZE = 0x80000; // According to manual: Sample memory allocated = 100,000 bytes
const FORMAT: SampleFormat = { bits: 8, stereo: false, encoding: 'signed' };

function makeWaveforms(): Uint8Array {
	const out: number[] = [];
	const ramp = (from: number, step: number, count: number): number[] => Array.from({ length: count }, (_, i) => (from + i * step) & 0xFF);
	const pulse = (low: number, lowCount: number, length: number): void => {
		for(let i = 0; i < length; i++) out.push(i < lowCount ? low : 0x7F);
	};
	const falling = [0x3F, 0x37, 0x2F, 0x27, 0x1F, 0x17, 0x0F, 0x07, 0xFF, 0x07, 0x0F, 0x17, 0x1F, 0x27, 0x2F, 0x37];
	const rising = [0xC0, 0xB8, 0xB0, 0xA8, 0xA0, 0x98, 0x90, 0x88, 0x80, 0x88, 0x90, 0x98, 0xA0, 0xA8, 0xB0];
	for(let i = 0; i < 16; i++) out.push(0xC0, 0xC0, 0xD0, 0xD8, 0xE0, 0xE8, 0xF0, 0xF8, 0x00, 0xF8, 0xF0, 0xE8, 0xE0, 0xD8, 0xD0, 0xC8, ...rising.slice(0, i), ...falling.slice(i));
	for(let i = 16; i < 32; i++) pulse(i < 30 ? 0x81 : 0x80, i, 32);
	for(const width of [8, 7, 6, 5, 4, 3, 2, 2]) pulse(0x80, width, 16);
	const saw = [0x80, 0x80, ...ramp(0x90, 8, 29), 0x7F], shortSaw = [0x80, 0x80, ...ramp(0xA0, 16, 14)];
	const triangle = [0x00, 0x00, 0x40, 0x60, 0x7F, 0x60, 0x40, 0x20, 0x00, 0xE0, 0xC0, 0xA0, 0x80, 0xA0, 0xC0, 0xE0];
	out.push(
		...saw, ...shortSaw,
		0x45, 0x45, 0x79, 0x7D, 0x7A, 0x77, 0x70, 0x66, 0x61, 0x58, 0x53, 0x4D, 0x2C, 0x20, 0x18, 0x12, 0x04, 0xDB, 0xD3, 0xCD, 0xC6, 0xBC, 0xB5, 0xAE, 0xA8, 0xA3, 0x9D, 0x99, 0x93, 0x8E, 0x8B, 0x8A,
		0x45, 0x45, 0x79, 0x7D, 0x7A, 0x77, 0x70, 0x66, 0x5B, 0x4B, 0x43, 0x37, 0x2C, 0x20, 0x18, 0x12, 0x04, 0xF8, 0xE8, 0xDB, 0xCF, 0xC6, 0xBE, 0xB0, 0xA8, 0xA4, 0x9E, 0x9A, 0x95, 0x94, 0x8D, 0x83,
		...triangle, ...triangle, ...saw, ...shortSaw,
	);
	return new Uint8Array(out);
}
/** Built-in waveforms of Future Composer 1.0 - 1.3, which are also used by Puma Tracker. */
export const FC_WAVEFORMS = makeWaveforms();
/** In words. Future Composer 1.4 imports the last sample with a length of 32 instead of 48, causing some older FC files to be detuned. */
const FC_WAVEFORM_LENGTHS = new Uint8Array([...new Array<number>(32).fill(16), 8, 8, 8, 8, 8, 8, 8, 8, 16, 8, 16, 16, 8, 8, 24]);

function translateScript(events: SynthEvent[], script: Uint8Array, isFC14: boolean, startSequence?: number): void {
	const file = new FileReader(script);
	const isVolume = startSequence === undefined;
	const volScriptSpeed = script[0] || 0xFF;
	if(isVolume) events.push(Event.SetStepSpeed(volScriptSpeed, true));

	const sequencesToParse = [startSequence ?? 0], parsedSequences = new Set(sequencesToParse);
	const entryFromByte = new Map<number, number>();
	events.push(Event.JumpMarker(0));
	while(sequencesToParse.length) {
		const currentSequenceOffset = sequencesToParse.pop()! * 64;
		file.seek(currentSequenceOffset);
		if(isVolume) file.skip(5);

		// Due to an underflow bug in the volume command E0, it can jump up to 260 bytes from the start of the chosen volume sequence.
		// Luckily this is not possible with frequency sequences - as multiple frequency sequences can be chained using command E7,
		// not having to care for that bug there makes the book-keeping a bit easier for us, as jumps will always be "local" within the currently selected sequence,
		// and a jump target address cannot belong to two parsed sequences.
		const maxScriptJumpPos = currentSequenceOffset + (isVolume ? 260 : 63);
		let maxJump = 0;
		let nextByteIsPitch = false;
		while(file.canRead(1)) {
			const scriptPos = file.position;
			if(scriptPos <= maxScriptJumpPos) entryFromByte.set(scriptPos, events.length);
			const b = file.u8();

			// After several pitch Ex commands, the next byte is always interpreted as Set Pitch
			if(nextByteIsPitch) {
				events.push(Event.FC_SetPitch(b));
				nextByteIsPitch = false;
				continue;
			}

			if(b === 0xE0) { // Loop (position)
				let target = file.u8() & 0x3F;
				if(isVolume && target < 5) target += 256; // Volume sequence offset is relative to first volume command at offset 5, so FC subtracts 5 from the jump target and happily underflows the byte value
				target += currentSequenceOffset;
				if(!isVolume && (script[target] === 0xE0 || script[target] === 0xE1)) {
					// The first byte that is executed after an E0 jump is never interpreted as command E0 or E1.
					events.push(Event.FC_SetPitch(script[target]));
					target++;
					if(target < script.length && script[target - 1] === 0xE0) {
						events.push(Event.FC_SetPitch(script[target]));
						target++;
					}
				}
				maxJump = Math.max(maxJump, target);
				events.push(Event.Jump(target));
			} else if(b === 0xE1) { // End (none)
				events.push(Event.StopScript());
			} else if(b === 0xE8) { // Sustain (time)
				const delay = file.u8();
				if(isVolume && volScriptSpeed > 1) {
					events.push(Event.SetStepSpeed(1, true), Event.Delay(delay + volScriptSpeed - 2), Event.SetStepSpeed(volScriptSpeed, true));
				} else if(delay) {
					events.push(Event.Delay(delay - 1));
				}
			} else if(b === 0xEA && isFC14) { // Volume slide / Pitch bend (step, time)
				const [speed, time] = file.exact(2);
				events.push(isVolume ? Event.FC_VolumeSlide(speed, time) : Event.FC_PitchSlide(speed, time));
			} else if(isVolume) {
				events.push(Event.MED_SetVolume(Math.min(b & 0x7F, 64)));
			} else if(b === 0xE2 || b === 0xE4) { // Set waveform / Change waveform (waveform)
				if(b === 0xE2) events.push(Event.MED_JumpScript(1, 0));
				events.push(Event.FC_SetWaveform(b, file.u8(), 0));
			} else if(b === 0xE3) { // Set new vibrato (speed, amplitude)
				const [speed, depth] = file.exact(2);
				events.push(Event.FC_SetVibrato(speed, depth, 0));
			} else if(b === 0xE7) { // Jump to freq. sequence (sequence)
				const sequence = file.u8();
				events.push(Event.Jump(sequence * 64));
				if(!parsedSequences.has(sequence)) {
					parsedSequences.add(sequence);
					sequencesToParse.push(sequence);
				}
			} else if(b === 0xE9 && isFC14) { // Set waveform (waveform, number)
				const [waveform, subSample] = file.exact(2);
				events.push(Event.MED_JumpScript(1, 0), Event.FC_SetWaveform(b, subSample, waveform));
			} else {
				events.push(Event.FC_SetPitch(b));
			}
			if(!isVolume) nextByteIsPitch = (b >= 0xE2 && b <= 0xE4) || (isFC14 && (b === 0xE9 || b === 0xEA));

			// If a sequence doesn't end with an E0/E1/E7 command, execution will continue in the next sequence.
			// In the general case, we cannot stop translating the script at an E0/E1 command because we might jump beyond it with an E0 command.
			// However, E0 commands cannot jump beyond the end of the initial sequence (modulo underflow, see above), so we can stop translating additonal sequences when we hit command E0/E1 there.
			if((b === 0xE0 || b === 0xE1 || (b === 0xE7 && !isVolume)) && (maxJump <= scriptPos || scriptPos >= maxScriptJumpPos)) break;
		}
	}

	const offsetToIndex = [...entryFromByte].sort((a, b) => a[0] - b[0]);
	for(const e of events) fixupJumpTarget(e, offsetToIndex);
}

/** Lengths are in words, the loop start is in bytes. */
interface FCSampleInfo { length: number; loopStart: number; loopLength: number }
const readSampleInfo = (file: FileReader): FCSampleInfo => ({ length: file.u16be(), loopStart: file.u16be(), loopLength: file.u16be() });

function convertSample({ length, loopStart, loopLength }: FCSampleInfo, file: FileReader, isFC14: boolean): ModSample {
	const smp = new ModSample(D.MOD_TYPE_MOD);
	smp.nLength = length * 2;
	if(isFC14 && smp.nLength) smp.nLength += 2;
	smp.nLoopStart = loopStart;
	smp.nLoopEnd = loopStart + loopLength * 2;
	const nextSampleStart = file.position + smp.nLength;
	if(loopLength > 1) {
		smp.uFlags |= D.CHN_LOOP;
		// Fix for axel foley remix.smod (loop extends into next sample)
		smp.nLength = Math.max(smp.nLength, smp.nLoopEnd);
	}
	readSample(smp, file, FORMAT);
	file.seek(nextSampleStart);
	return smp;
}

export function loadFC(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE)) return null;
	const magic = file.str(4), isFC14 = magic === 'FC14';
	if(!isFC14 && magic !== 'SMOD') return null;
	let sequenceSize = file.u32be();
	const patternsOffset = file.u32be(), patternsSize = file.u32be();
	const freqSequenceOffset = file.u32be(), freqSequenceSize = file.u32be();
	const volSequenceOffset = file.u32be(), volSequenceSize = file.u32be();
	const sampleDataOffset = file.u32be();
	const waveTableOffset = file.u32be(); // or sample data size if version < 1.4
	const sampleInfo = Array.from({ length: 10 }, () => readSampleInfo(file));

	// A broken copy of cult.smod has a sequence size of 0 but the sequence data is actually in the place where it's supposed to be
	if(!sequenceSize) sequenceSize = Math.max(patternsOffset - (isFC14 ? 180 : 100), 0);
	if(sequenceSize % PLAYLIST_ENTRY_SIZE > 1 // Some files have a mysterious extra byte
		|| sequenceSize < PLAYLIST_ENTRY_SIZE || sequenceSize > 256 * PLAYLIST_ENTRY_SIZE) return null;
	const isValidSize = (size: number): boolean => size % 64 === 0 && size > 0 && size <= 64 * 256;
	if(!isValidSize(patternsSize) || !isValidSize(freqSequenceSize) || !isValidSize(volSequenceSize)) return null;
	if(Math.max(patternsOffset, freqSequenceOffset, volSequenceOffset, sampleDataOffset, waveTableOffset) > MAX_FC_SIZE) return null;
	if(!file.canRead(sequenceSize + (isFC14 ? 80 : 0))) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	setupMODPanning(snd);
	snd.m_SongFlags |= D.SONG_IMPORTED | D.SONG_ISAMIGA;
	snd.setNumSamples(isFC14 ? 90 : 57);
	const numInstruments = snd.m_nInstruments = Math.min(volSequenceSize / 64 + 1, D.MAX_INSTRUMENTS - 1);
	snd.m_playBehaviour[D.kMODSampleSwap] = snd.m_playBehaviour[D.kApplyUpperPeriodLimit] = 1;
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 3424 * 4;

	snd.formatName = snd.trackerName = isFC14 ? 'Future Composer 1.4' : 'Future Composer 1.0 - 1.3';
	snd.formatType = isFC14 ? 'fc' : 'smod';
	snd.charset = 'amiga_no_c1'; // No strings in this format...

	const waveTableLengths = isFC14 ? file.bytes(80) : FC_WAVEFORM_LENGTHS;

	const numOrders = Math.floor(sequenceSize / PLAYLIST_ENTRY_SIZE);
	const orders = Array.from({ length: numOrders }, () => ({
		channels: Array.from({ length: 4 }, () => ({ pattern: file.u8(), noteTranspose: file.i8(), instrTranspose: file.i8() })),
		speed: file.u8(),
	}));

	file.seek(patternsOffset);
	if(!file.canRead(patternsSize)) return null;
	const patternData = file.bytes(patternsSize);

	snd.Order.setDefaultSpeed(3);
	const prevNote = [0, 0, 0, 0], m = new ModCommand();
	orders.forEach(({ channels, speed }, ord) => {
		snd.Order.orders.push(ord);
		const pattern = snd.insertPattern(ord, NUM_ROWS);
		let lastRow = NUM_ROWS;
		channels.forEach((info, chn) => {
			const offset = info.pattern * NUM_ROWS * 2;
			if(offset >= patternData.length) return;
			for(let row = 0; row < NUM_ROWS; row++) {
				const p0 = patternData[offset + row * 2], p1 = patternData[offset + row * 2 + 1];
				m.clear();
				// Channels should be broken independently, but no tune in the wild relies on it, I think.
				// (Vim's blue-funk has inconsistent pattern lengths in the very last order item but that's all I could find)
				if(p0 === PATTERN_END) lastRow = Math.min(lastRow, row);

				if(p0 > 0 && p0 !== PATTERN_END) {
					prevNote[chn] = p0;
					m.note = D.NOTE_MIN + ((info.noteTranspose + p0) & 0x7F);
					const instr = (p1 & 0x3F) + info.instrTranspose + 1;
					m.instr = instr >= 1 && instr <= numInstruments ? instr : numInstruments;
				} else if(row === 0 && ord > 0 && orders[ord - 1].channels[chn].noteTranspose !== info.noteTranspose && prevNote[chn] > 0) {
					m.note = D.NOTE_MIN + ((info.noteTranspose + prevNote[chn]) & 0x7F);
					if(p1 & 0xC0) m.setVolume(D.VOLCMD_TONEPORTAMENTO, 9);
					else m.setEffect(D.CMD_TONEPORTA_DURATION, 0);
				}
				if(p1 & 0xC0) m.setEffect(D.CMD_AUTO_PORTAMENTO_FC, 0);
				if(p1 & 0x80) {
					const next = patternData[offset + row * 2 + 3] ?? 0;
					const param = (next & 0x1F) * (isFC14 ? 1 : 2);
					m.param = (next > 0x1F ? -param : param) & 0xFF;
				}
				pattern.set(row, chn, m);
			}
		});
		if(speed) pattern.writeEffect(0, D.CMD_SPEED, speed, { retryRow: 'next', module: snd });
		if(lastRow < NUM_ROWS) pattern.writeEffect(Math.max(lastRow, 1) - 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
	});

	if(!file.seek(freqSequenceOffset) || !file.canRead(freqSequenceSize)) return null;
	const freqSequences = new Uint8Array(64 * 256);
	freqSequences.set(file.bytes(freqSequenceSize));
	if(!file.seek(volSequenceOffset) || !file.canRead(volSequenceSize)) return null;
	// Add an empty instrument for out-of-range instrument numbers
	const volSequences = new Uint8Array([...file.bytes(volSequenceSize), 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xE1]);

	for(let ins = 1; ins <= numInstruments; ins++) {
		const volSeq = volSequences.subarray((ins - 1) * 64);
		const freqSeq = freqSequences.subarray(volSeq[1] * 64);
		let defaultSample = freqSeq[1];
		if(freqSeq[0] === 0xE9) defaultSample = (90 + defaultSample * 10 + freqSeq[2]) & 0xFF;

		const instr = snd.Instruments[ins] = new ModInstrument(defaultSample + 1);
		for(let note = 0; note < instr.NoteMap.length; note++) {
			if(note < 48) instr.NoteMap[note] = note + D.NOTE_MIDDLEC - 24;
			else if(note < 60 || note >= 120) instr.NoteMap[note] = D.NOTE_MIDDLEC + 23;
			else instr.NoteMap[note] = note + D.NOTE_MIDDLEC - 36 - 60;
		}

		const freqScript = [Event.FC_SetVibrato(volSeq[2], volSeq[3], volSeq[4])], volScript: SynthEvent[] = [];
		translateScript(freqScript, freqSequences, isFC14, volSeq[1]);
		translateScript(volScript, volSeq, isFC14);
		instr.synthScripts = [freqScript, volScript];
	}

	if(!file.seek(sampleDataOffset)) return null;
	for(let smp = 0; smp < 10; smp++) {
		if(!sampleInfo[smp].length) continue;
		if(isFC14 && file.magic('SSMP')) {
			snd.setNumSamples(190);
			const sampleHeaders = file.chunk(160);
			for(let subSmp = 0; subSmp < 10; subSmp++) {
				sampleHeaders.skip(4);
				const info = readSampleInfo(sampleHeaders);
				sampleHeaders.skip(6);
				snd.Samples[91 + smp * 10 + subSmp] = convertSample(info, file, true);
			}
		} else {
			snd.Samples[smp + 1] = convertSample(sampleInfo[smp], file, isFC14);
		}
	}

	if(isFC14 && !file.seek(waveTableOffset)) return null;
	const waveFile = isFC14 ? file : new FileReader(FC_WAVEFORMS);
	waveTableLengths.forEach((length, i) => {
		const smp = snd.Samples[i + 11] = new ModSample(D.MOD_TYPE_MOD);
		smp.nLength = smp.nLoopEnd = length * 2;
		smp.uFlags |= D.CHN_LOOP;
		readSample(smp, waveFile, FORMAT);
	});
	return snd;
}
