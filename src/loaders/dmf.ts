// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_dmf.cpp.
// If it wasn't already outdated when the tracker left beta state, this would be a rather interesting and in some parts even sophisticated format.
// The sample depacker is in sampleio.ts.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type Effect, fillInTwoCommands, isNote, ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, spacePadded, toInt8 } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

/** State of a channel that is kept between patterns */
interface ChannelState {
	noteBuffer: number;
	lastNote: number;
	vibratoType: number;
	tremoloType: number;
	highOffset: number;
	/** Whether the sample is played backwards */
	reversed: boolean;
}

interface PatternSettings {
	channels: ChannelState[];
	/** true = BPM mode, false = tick mode */
	realBPMmode: boolean;
	/** Rows per beat */
	beat: number;
	tempoTicks: number;
	tempoBPM: number;
	/** Ticks per row in final pattern */
	internalTicks: number;
}

/** Converts a portamento value (not very accurate due to X-Tracker's higher granularity, to say the least). */
function convertPorta(val: number, ticks: number, hasFine: boolean): number {
	if(val === 0) return 0;
	if((val <= 0x0F && hasFine) || ticks < 2) return val | 0xF0;
	return Math.max(1, Math.trunc(val / (ticks - 1))); // No porta on first tick!
}
/** Converts a volume or panning slide value. */
function convertSlide(val: number, ticks: number, up: boolean): number {
	val = Math.max(1, val >> 2);
	const isFine = val < 0x0F || ticks < 2;
	if(!isFine) val = Math.max(1, Math.trunc((val + ticks - 2) / (ticks - 1))); // No slides on first tick! "+ ticks - 2" for rounding precision
	return up ? (isFine ? 0x0F : 0x00) | ((val << 4) & 0xFF) : (isFine ? 0xF0 : 0x00) | (val & 0x0F);
}
/** Calculates the tremor on/off parameter. */
function convertTremor(val: number, ticks: number): number {
	const time = (t: number): number => clamp(Math.trunc((t * ticks) / 15), 1, 15);
	return (time(val >> 4) << 4) | time(val & 0x0F);
}
/** Calculates the delay parameter for note cuts / delays. */
const convertDelay = (val: number, ticks: number): number => clamp(Math.trunc((val * ticks) / 255), 0, 15);
/** Converts vibrato-style command parameters. */
function convertVibrato(val: number, ticks: number): number {
	// MPT: 1 vibrato period == 64 ticks... we have internalTicks ticks per row.
	// X-Tracker: Period length specified in rows!
	const period = clamp(Math.trunc(128 / (Math.max(1, val >> 4) * ticks)), 1, 15);
	return (period << 4) | Math.max(1, val & 0x0F);
}

const isPorta = (command: number): boolean => command === D.CMD_PORTAMENTOUP || command === D.CMD_PORTAMENTODOWN || command === D.CMD_TONEPORTAMENTO;
const isVolumeSlide = (command: number): boolean => command === D.CMD_VOLUMESLIDE || command === D.CMD_TONEPORTAVOL || command === D.CMD_VIBRATOVOL;
const PORTA_VOLCMDS: readonly number[] = [D.VOLCMD_PORTAUP, D.VOLCMD_PORTADOWN, D.VOLCMD_TONEPORTAMENTO];
const SLIDE_VOLCMDS: readonly number[] = [D.VOLCMD_FINEVOLUP, D.VOLCMD_FINEVOLDOWN, D.VOLCMD_VOLSLIDEUP, D.VOLCMD_VOLSLIDEDOWN];

/** Tries using effect memory (zero parameter) to give the effect swapper some optimization hints. */
function applyEffectMemory(pattern: Pattern, row: number, chn: number, [effect, param]: Effect): Effect {
	if(effect === D.CMD_NONE || param === 0) return [effect, param];
	const porta = isPorta(effect), slide = isVolumeSlide(effect);
	const m = new ModCommand();
	while(row > 0) {
		pattern.get(--row, chn, m);
		// First, keep some extra rules in mind for portamento, where effect memory is shared between various commands.
		let isSame = effect === m.command;
		if(porta && isPorta(m.command)) {
			// Avoid effect param for fine slides, or else we could accidentally put this command in the volume column, where fine slides won't work!
			if(m.param >= 0xE0) break;
			isSame = true;
		} else if(slide && isVolumeSlide(m.command)) {
			isSame = true;
		}
		// Uuh... Don't even try
		if(m.vol !== 0 && ((porta && PORTA_VOLCMDS.includes(m.volcmd)) || (slide && SLIDE_VOLCMDS.includes(m.volcmd)))) break;
		if(!isSame) continue;
		if(param === m.param) return [effect, 0];
		if(m.param !== 0) break; // No way to optimize this
	}
	return [effect, param];
}

/** Processes the effect of the global track. Returns whether the tempo has to be updated and the pattern delay. */
function readGlobalTrack(info: number, data: number, settings: PatternSettings, tempoChange: boolean): [tempoChange: boolean, delay: number] {
	const slideTempo = (change: number): void => {
		const key = settings.realBPMmode ? 'tempoBPM' : 'tempoTicks';
		settings[key] = clamp(settings[key] + change, 1, 255);
	};
	switch(info) {
	case 1: // Set Tick Frame Speed
		settings.realBPMmode = false;
		settings.tempoTicks = Math.max(1, data); // Tempo in 1/4 rows per second
		settings.tempoBPM = 0; // Automatically updated by X-Tracker
		return [true, 0];
	case 2: // Set BPM Speed (real BPM mode)
		if(!data) break; // DATA = 0 doesn't do anything
		settings.realBPMmode = true;
		settings.tempoBPM = data; // Tempo in real BPM (depends on rows per beat)
		if(settings.beat !== 0) settings.tempoTicks = (data * settings.beat * 15) & 0xFF; // Automatically updated by X-Tracker
		return [true, 0];
	case 3: // Set Beat
		settings.beat = data >> 4;
		// Tempo changes only if we're in real BPM mode
		if(settings.beat !== 0) return [settings.realBPMmode, 0];
		// If beat is 0, change to tick speed mode, but keep current tempo
		settings.realBPMmode = false;
		break;
	case 4: // Tick Delay
		return [tempoChange, data];
	case 6: // Slide Speed Up
	case 7: // Slide Speed Down
		if(!data) break;
		slideTempo(info === 6 ? data : -data);
		return [true, 0];
	}
	return [tempoChange, 0];
}

function convertPattern(file: FileReader, version: number, settings: PatternSettings, snd: SoundFile, index: number): Pattern {
	const h = version < 3 ? file.chunk(9) : file.struct(8);
	const numTracks = h.u8(), beat = h.u8();
	if(version < 3) h.skip(1); // Not sure what this is, later X-Tracker versions just skip over it
	const pattern = snd.insertPattern(index, clamp(h.u16(), 1, D.MAX_PATTERN_ROWS));
	const numChannels = Math.min(snd.GetNumChannels() - 1, numTracks);
	const m = new ModCommand();

	// When breaking to a pattern with less channels that the previous pattern,
	// all voices in the now unused channels are killed:
	for(let chn = numChannels + 1; chn < snd.GetNumChannels(); chn++) {
		m.note = D.NOTE_NOTECUT;
		pattern.set(0, chn, m);
	}

	settings.beat = version < 6 ? 0 : beat >> 4;
	let tempoChange = settings.realBPMmode;
	// Counters for channel packing (including global track)
	const counter = new Uint8Array(numChannels + 1);

	for(let row = 0; row < pattern.numRows && file.canRead(1); row++) {
		let writeDelay = 0;
		if(counter[0] === 0) {
			const info = file.u8();
			if(info & 0x80) counter[0] = file.u8();
			const effect = info & 0x3F;
			if(effect) [tempoChange, writeDelay] = readGlobalTrack(effect, file.u8(), settings, tempoChange);
		} else {
			counter[0]--;
		}

		// These will eventually be written to the pattern
		let speed = 0, tempo = 0;
		if(tempoChange) {
			// Can't do anything if we're in BPM mode and there's no rows per beat set...
			if(!settings.realBPMmode || settings.beat) {
				// My approach to convert X-Tracker's "tick speed" (1/4 rows per second):
				// Tempo * 6 / Speed = Beats per Minute
				// => Tempo * 6 / (Speed * 60) = Beats per Second
				// => Tempo * 24 / (Speed * 60) = Rows per Second (4 rows per beat at tempo 6)
				// => Tempo = 60 * Rows per Second * Speed / 24
				// For some reason, using settings.tempoTicks + 1 gives more accurate results than just settings.tempoTicks...
				const tickSpeed = settings.realBPMmode ? Math.max(1, settings.tempoBPM * settings.beat * 2) : (settings.tempoTicks + 1) * 30;
				// Try to find matching speed - try higher speeds first, so that effects like arpeggio and tremor work better.
				for(speed = 255; speed >= 1; speed--) {
					tempo = Math.trunc((tickSpeed * speed) / 48);
					if(tempo >= 32 && tempo <= 255) break;
				}
				tempo = clamp(tempo, 32, 255);
				settings.internalTicks = Math.max(1, speed);
			} else {
				tempoChange = false;
			}
		}

		// The first channel is reserved for global effects
		for(let chn = 1; chn <= numChannels; chn++) {
			if(counter[chn] !== 0) {
				counter[chn]--;
				continue;
			}
			const info = file.u8();
			if(info & 0x80) counter[chn] = file.u8();
			readCell(file, info, pattern.get(row, chn, m), pattern, row, chn, settings, snd);
			pattern.set(row, chn, m);
		}

		// Now we can try to write tempo information.
		if(tempoChange) {
			tempoChange = false;
			pattern.writeEffect(row, D.CMD_TEMPO, tempo, { channel: 0, retryRow: 'next', module: snd });
			pattern.writeEffect(row, D.CMD_SPEED, speed, { retryRow: 'next', module: snd });
		}
		// Try to put delay effects somewhere as well
		if(writeDelay & 0xF0) pattern.writeEffect(row, D.CMD_S3MCMDEX, 0xE0 | (writeDelay >> 4), { allowMultiple: true, module: snd });
		if(writeDelay & 0x0F) {
			const param = Math.trunc(((writeDelay & 0x0F) * settings.internalTicks) / 15) & 0xFF;
			pattern.writeEffect(row, D.CMD_S3MCMDEX, 0x60 | clamp(param, 1, 15), { allowMultiple: true, module: snd });
		}
	}
	return pattern;
}

function readCell(file: FileReader, info: number, m: ModCommand, pattern: Pattern, row: number, chn: number, settings: PatternSettings, snd: SoundFile): void {
	const state = settings.channels[chn], ticks = settings.internalTicks;
	let slideNote = true; // If there is no instrument number next to a note, the note is not retriggered!
	if(info & 0x40) {
		m.instr = file.u8();
		if(m.instr !== 0) slideNote = false;
	}
	if(info & 0x20) {
		m.note = file.u8();
		if(m.note >= 1 && m.note <= 108) {
			m.note = state.lastNote = clamp(m.note + 24, D.NOTE_MIN, D.NOTE_MAX);
		} else if(m.note >= 129 && m.note <= 236) {
			// "Buffer notes" for portamento (and other effects?) that are actually not played, but just "queued"...
			state.noteBuffer = clamp((m.note & 0x7F) + 24, D.NOTE_MIN, D.NOTE_MAX);
			m.note = D.NOTE_NONE;
		} else if(m.note === 255) {
			m.note = D.NOTE_NOTECUT;
		}
	}
	// If there's just an instrument number, but no note, retrigger sample.
	if(m.note === D.NOTE_NONE && m.instr > 0) {
		m.note = state.lastNote;
		m.instr = 0;
	}
	if(m.isNote()) state.reversed = false;

	/** Puts a command that belongs to an effect on a previous row. */
	const writeBefore = (param: number): boolean => pattern.writeEffect(row - 1, D.CMD_S3MCMDEX, param, { channel: chn, retryRow: 'previous', module: snd });

	let effect1: Effect = [D.CMD_NONE, 0], effect2: Effect = [D.CMD_NONE, 0], effect3: Effect = [D.CMD_NONE, 0];
	// Volume: Should be + 3 instead of + 2, but volume 1 is silent in X-Tracker.
	if(info & 0x10) m.setVolume(D.VOLCMD_VOLUME, (file.u8() + 2) >> 2);

	if(info & 0x08) {
		// Instrument effect
		const command = file.u8(), param = file.u8();
		switch(command) {
		case 1: // Stop Sample
			m.note = D.NOTE_NOTECUT;
			break;
		case 2: // Stop Sample Loop
			m.note = D.NOTE_KEYOFF;
			break;
		case 3: // Instrument Volume Override (aka "Restart")
			m.note = state.lastNote;
			state.reversed = false;
			break;
		case 4: { // Sample Delay
			const delay = convertDelay(param, ticks);
			if(delay) effect1 = [D.CMD_S3MCMDEX, 0xD0 | delay];
			if(m.note === D.NOTE_NONE) {
				m.note = state.lastNote;
				state.reversed = false;
			}
			break;
		}
		case 5: // Tremolo Retrig Sample (who invented those stupid effect names?)
			effect1 = [D.CMD_RETRIG, Math.max(1, convertDelay(param, ticks))];
			state.reversed = false;
			break;
		case 6: // Offset
		case 7: // Offset + 64k
		case 8: // Offset + 128k
		case 9: // Offset + 192k
			// Put high offset on previous row
			if(row > 0 && command !== state.highOffset && writeBefore(0xA0 | (command - 6))) state.highOffset = command;
			effect1 = [D.CMD_OFFSET, param];
			if(m.note === D.NOTE_NONE) m.note = state.lastNote; // Offset without note does also work in DMF.
			state.reversed = false;
			break;
		case 10: // Invert Sample play direction ("Tekkno Invert")
			effect1 = [D.CMD_S3MCMDEX, state.reversed ? 0x9E : 0x9F];
			state.reversed = !state.reversed;
			break;
		}
	}

	// Effects that can use memory if necessary
	let useMem2 = false, useMem3 = false;
	if(info & 0x04) {
		// Note effect
		const command = file.u8(), param = file.u8();
		useMem2 = command >= 2 && command <= 12;
		switch(command) {
		case 1: { // Note Finetune (1/16th of a semitone signed 8-bit value, not 1/128th as the interface claims)
			const fine = toInt8(param) * 8;
			if(m.isNote()) m.note = clamp(m.note + Math.trunc(fine / 128), D.NOTE_MIN, D.NOTE_MAX);
			effect2 = [D.CMD_FINETUNE, ((fine % 128) & 0xFF) ^ 0x80];
			break;
		}
		case 2: { // Note Delay (wtf is the difference to Sample Delay?)
			const delay = convertDelay(param, ticks);
			if(delay) effect2 = [D.CMD_S3MCMDEX, 0xD0 | delay];
			break;
		}
		case 3: // Arpeggio
			effect2 = [D.CMD_ARPEGGIO, param];
			break;
		case 4: // Portamento Up
		case 5: // Portamento Down
			effect2 = [command === 4 ? D.CMD_PORTAMENTOUP : D.CMD_PORTAMENTODOWN, convertPorta(param, ticks, true)];
			break;
		case 6: // Portamento to Note
			if(m.note === D.NOTE_NONE) m.note = state.noteBuffer;
			effect2 = [D.CMD_TONEPORTAMENTO, convertPorta(param, ticks, false)];
			break;
		case 7: // Scratch to Note (neat! but we don't have such an effect...)
			m.note = clamp(param + 25, D.NOTE_MIN, D.NOTE_MAX);
			effect2 = [D.CMD_TONEPORTAMENTO, 0xFF];
			break;
		case 8: // Vibrato Sine
		case 9: // Vibrato Triangle (ramp down should be close enough)
		case 10: // Vibrato Square
			// Put vibrato type on previous row
			if(row > 0 && command !== state.vibratoType && writeBefore(0x30 | (command - 8))) state.vibratoType = command;
			effect2 = [D.CMD_VIBRATO, convertVibrato(param, ticks)];
			break;
		case 11: // Note Tremolo
			effect2 = [D.CMD_TREMOR, convertTremor(param, ticks)];
			break;
		case 12: { // Note Cut
			const delay = convertDelay(param, ticks);
			if(delay) effect2 = [D.CMD_S3MCMDEX, 0xC0 | delay];
			else m.note = D.NOTE_NOTECUT;
			break;
		}
		}
	}

	if(info & 0x02) {
		// Volume effect
		const command = file.u8(), param = file.u8();
		useMem3 = command !== 7;
		switch(command) {
		case 1: // Volume Slide Up
		case 2: // Volume Slide Down
			effect3 = [D.CMD_VOLUMESLIDE, convertSlide(param, ticks, command === 1)];
			break;
		case 3: // Volume Tremolo (actually this is Tremor)
			effect3 = [D.CMD_TREMOR, convertTremor(param, ticks)];
			break;
		case 4: // Tremolo Sine
		case 5: // Tremolo Triangle (ramp down should be close enough)
		case 6: // Tremolo Square
			// Put tremolo type on previous row
			if(row > 0 && command !== state.tremoloType && writeBefore(0x40 | (command - 4))) state.tremoloType = command;
			effect3 = [D.CMD_TREMOLO, convertVibrato(param, ticks)];
			break;
		case 7: // Set Balance
			effect3 = [D.CMD_PANNING8, param];
			break;
		case 8: // Slide Balance Left
		case 9: // Slide Balance Right
			effect3 = [D.CMD_PANNINGSLIDE, convertSlide(param, ticks, command === 8)];
			break;
		case 10: // Balance Vibrato Left/Right (always sine modulated)
			effect3 = [D.CMD_PANBRELLO, convertVibrato(param, ticks)];
			break;
		}
	}

	// Let's see if we can help the effect swapper by reducing some effect parameters to "continue" parameters.
	if(useMem2) effect2 = applyEffectMemory(pattern, row, chn, effect2);
	if(useMem3) effect3 = applyEffectMemory(pattern, row, chn, effect3);

	// I guess this is close enough to "not retriggering the note"
	if(slideNote && isNote(m.note)) {
		if(effect2[0] === D.CMD_NONE) effect2 = [D.CMD_TONEPORTAMENTO, 0xFF];
		else if(effect3[0] === D.CMD_NONE && effect2[0] !== D.CMD_TONEPORTAMENTO) effect3 = [D.CMD_TONEPORTAMENTO, 0xFF]; // Tone portamentos normally go in effect #2
	}
	// If one of the effects is unused, temporarily put volume commands in there
	if(m.volcmd === D.VOLCMD_VOLUME) {
		if(effect2[0] === D.CMD_NONE) {
			effect2 = [D.CMD_VOLUME, m.vol];
			m.volcmd = D.VOLCMD_NONE;
		} else if(effect3[0] === D.CMD_NONE) {
			effect3 = [D.CMD_VOLUME, m.vol];
			m.volcmd = D.VOLCMD_NONE;
		}
	}

	const combined = new ModCommand();
	const useVolume = (): void => {
		if(m.volcmd === D.VOLCMD_NONE && combined.volcmd !== D.VOLCMD_NONE) m.setVolume(combined.volcmd, combined.vol);
	};
	fillInTwoCommands(combined, ...effect2, ...effect3);
	useVolume();
	// Prefer instrument effects over any other effects
	if(effect1[0] !== D.CMD_NONE) {
		fillInTwoCommands(combined, combined.command, combined.param, ...effect1);
		useVolume();
		m.setEffect(combined.command, combined.param);
	} else if(combined.command !== D.CMD_NONE) {
		m.setEffect(combined.command, combined.param);
	}
}

export function loadDMF(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(66) || !file.magic('DDMF')) return null;
	const version = file.u8();
	if(!version || version > 10) return null;
	file.skip(8); // "XTRACKER", or "SCREAM 3" when converting from S3M, etc.
	const songName = file.str(30), composer = file.str(20);
	file.skip(3); // Creation date

	const chunks = new Map<string, FileReader>();
	while(file.canRead(8)) {
		const id = file.str(4);
		let length = file.u32(), skip = 0;
		// When loop start was added to version 3, the chunk size was not updated...
		if(version === 3 && id === 'SEQU') skip = 2;
		// ...and when the loop end was added to version 4, it was also not updated! Luckily they fixed it in version 5.
		else if(version === 4 && id === 'SEQU') skip = 4;
		// Earlier X-Tracker versions also write a garbage length for the SMPD chunk if samples are compressed.
		// I don't know when exactly this stopped, but I have no version 5-7 files to check (and no X-Tracker version that writes those versions).
		// Since this is practically always the last chunk in the file, the following code is safe for those versions, though.
		else if(version < 8 && id === 'SMPD') length = file.bytesLeft;
		const chunk = file.chunk(length);
		if(!chunks.has(id)) chunks.set(id, chunk);
		file.skip(skip);
	}
	const getChunk = (id: string): FileReader => chunks.get(id) ?? new FileReader(new Uint8Array(0));

	// Read pattern chunk first so that we know how many channels there are
	if(!chunks.has('PATT')) return null;
	const patterns = getChunk('PATT');
	const patHeader = patterns.struct(3);
	const patternChunks: FileReader[] = [];
	const headerSize = version < 3 ? 9 : 8;
	for(let numPatterns = patHeader.u16(); numPatterns > 0; numPatterns--) {
		patterns.skip(headerSize - 4);
		const length = patterns.u32();
		if(!patterns.canRead(length)) return null;
		patterns.skipBack(headerSize);
		patternChunks.push(patterns.chunk(headerSize + length));
	}

	const snd = create(D.MOD_TYPE_DMF, clamp(patHeader.u8(), 1, 32) + 1); // + 1 for global track (used for tempo stuff)
	snd.m_songName = spacePadded(songName);
	snd.m_songArtist = decodeText(spacePadded(composer), 'cp437');

	const sequence = getChunk('SEQU'), { orders } = snd.Order;
	let loopStart = version >= 3 ? sequence.u16() : 0;
	let loopEnd = version >= 4 ? sequence.u16() : D.ORDERINDEX_MAX;
	// HIPOMATK.DMF has a loop end of 0, other v4 files have proper loop ends. Later X-Tracker versions import it as-is but it cannot be intentional.
	// We just assume that this feature might have been buggy in early v4 versions and ignore the loop end in that case.
	if(version === 4 && loopEnd === 0) loopEnd = D.ORDERINDEX_MAX;
	while(sequence.canRead(2) && orders.length < D.MAX_ORDERS) orders.push(sequence.u16());
	const lastIndex = Math.max(1, orders.length) - 1;
	loopStart = Math.min(loopStart, lastIndex);
	loopEnd = Math.min(loopEnd, lastIndex);

	const settings: PatternSettings = {
		channels: snd.ChnSettings.map(() => ({ noteBuffer: D.NOTE_NONE, lastNote: D.NOTE_NONE, vibratoType: 8, tremoloType: 4, highOffset: 6, reversed: false })),
		realBPMmode: false, beat: 0, tempoTicks: 32, tempoBPM: 120, internalTicks: 6,
	};
	let numPatterns = 0;
	orders.forEach((pat, i) => {
		// Create one pattern for each order item, as the same pattern can be played with different settings
		if(pat >= patternChunks.length) return;
		patternChunks[pat].seek(0);
		convertPattern(patternChunks[pat], version, settings, snd, numPatterns);
		orders[i] = numPatterns++;
	});
	// Write loop end if necessary
	const lastPattern = snd.Patterns[orders[loopEnd]];
	if(lastPattern && (loopStart > 0 || loopEnd < lastIndex)) {
		lastPattern.writeEffect(lastPattern.numRows - 1, D.CMD_POSITIONJUMP, loopStart & 0xFF, { retryRow: 'previous', module: snd });
	}

	// The song message seems to start at a 1 byte offset.
	// The skipped byte seems to always be 0.
	// This also matches how XT 1.03 itself displays the song message.
	const message = getChunk('CMSG');
	message.skip(1);
	snd.m_songMessage = readFixedLineMessage(message, message.bytesLeft, 40);

	const sampleHeaders = getChunk('SMPI'), sampleData = getChunk('SMPD');
	snd.setNumSamples(sampleHeaders.u8());
	for(const smp of snd.Samples.slice(1)) {
		smp.name = spacePadded(sampleHeaders.str(version < 2 ? 30 : sampleHeaders.u8())).slice(0, D.MAX_SAMPLENAME - 1);
		const h = sampleHeaders.struct(16);
		smp.nLength = h.u32();
		smp.nSustainStart = h.u32();
		smp.nSustainEnd = h.u32();
		smp.nC5Speed = h.u16();
		const volume = h.u8(), flags = h.u8();
		smp.nVolume = volume ? volume + 1 : 256;
		smp.setFlag(D.SMP_NODEFAULTVOLUME, volume === 0);
		smp.setFlag(D.CHN_SUSTAINLOOP, (flags & 0x01) !== 0 && smp.nSustainEnd > smp.nSustainStart);
		if(flags & 0x02) {
			smp.setFlag(D.CHN_16BIT);
			smp.nLength >>>= 1;
			smp.nSustainStart >>>= 1;
			smp.nSustainEnd >>>= 1;
		}
		// Library name in version 8 files
		if(version >= 8) smp.filename = spacePadded(sampleHeaders.str(8));
		// Filler + CRC
		sampleHeaders.skip(version > 1 ? 6 : 2);
		readSample(smp, sampleData.chunk(sampleData.u32()), { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: (flags & 0x0C) === 0x04 ? 'dmf' : 'signed' });
	}

	// SONG_ITOLDEFFECTS is not set because of tremor and vibrato.
	snd.m_SongFlags = D.SONG_LINEARSLIDES | D.SONG_ITCOMPATGXX;
	snd.Order.setDefaultSpeed(6);
	snd.Order.setDefaultTempoInt(120);
	snd.m_nDefaultGlobalVolume = 256;
	snd.m_nSamplePreAmp = snd.m_nVSTiVolume = 48;
	snd.m_playBehaviour[D.kApplyOffsetWithoutNote] = 1;

	snd.formatType = 'dmf';
	snd.formatName = `Delusion Digital Music Format v${version}`;
	snd.trackerName = version === 10 ? 'X-Tracker 32' : 'X-Tracker';
	snd.charset = 'cp437';
	return snd;
}
