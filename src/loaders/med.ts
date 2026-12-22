// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_med.cpp: OctaMED / MED Soundstudio modules (MMD0 to MMD3).

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModInstrument } from '../instrument.ts';
import { MixPluginSlot, PluginRouting } from '../mixplugin.ts';
import { combineEffects, type Effect, fillInTwoCommands, ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSequence } from '../sequence.ts';
import { clamp, FileReader, muldiv, muldivr, nullTerminated, roundHalfAway, saturateRoundUint32 } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertMEDSynthScript } from './medsynth.ts';
import { convertModCommand, setupMODPanning } from './modtools.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const FILE_HEADER_SIZE = 52, SAMPLE_HEADERS_SIZE = 63 * 8, SONG_SIZE = 284, EXP_SIZE = 80, INSTR_HEADER_SIZE = 6, SYNTH_INSTR_SIZE = 272;
// Flags of the song header
const FLAG_VOLHEX = 0x10, FLAG_STSLIDE = 0x20, FLAG_8CHANNEL = 0x40;
const FLAG2_BMASK = 0x1F, FLAG2_BPM = 0x20, FLAG2_MIX = 0x80;
const FLAG3_FREEPAN = 0x02;
// Types of instruments. Positive types other than EXTSAMPLE are samples that cover several octaves.
const TYPE_HYBRID = -2, TYPE_SYNTHETIC = -1, TYPE_SAMPLE = 0, TYPE_EXTSAMPLE = 7;
const TYPE_16BIT = 0x10, TYPE_STEREO = 0x20, TYPE_DELTA = 0x40;
const SAMPLES_PER_TYPE = [1, 5, 3, 2, 4, 6, 7];
// Flags of the extended instrument properties
const SSFLG_LOOP = 0x01, SSFLG_DISABLED = 0x04, SSFLG_PINGPONG = 0x08;
const COMMAND_STOP = 1, COMMAND_JUMP = 2;
const TAG_MASK = 0x1FFFFFFF, TAG_TRK_NAME = 1, TAG_TRK_NAMELEN = 2;

/** Sample and transposition for each octave, for instruments with 2 to 7 samples */
const OCT_SAMPLE_MAP = [
	[1, 1, 0, 0, 0, 0, 0, 0],
	[2, 2, 1, 1, 0, 0, 0, 0],
	[3, 3, 2, 2, 1, 0, 0, 0],
	[4, 3, 2, 1, 1, 0, 0, 0],
	[5, 4, 3, 2, 1, 0, 0, 0],
	[6, 5, 4, 3, 2, 1, 0, 0],
];
const OCT_TRANSPOSE_MAP = [
	[0, 0, -12, -12, -24, -36, -48, -60],
	[0, 0, -12, -12, -24, -36, -48, -60],
	[0, 0, -12, -12, -24, -36, -48, -60],
	[12, 0, -12, -24, -24, -36, -48, -60],
	[12, 0, -12, -24, -36, -48, -48, -60],
	[12, 0, -12, -24, -36, -48, -60, -72],
];

/** The volume column is not available yet when song commands are placed, because the module still counts as MOD-like then. */
const EFFECT_WRITER_MODULE = { m_nType: D.MOD_TYPE_MED, GetBestSaveFormat: (): number => D.MOD_TYPE_MOD };

function readFileHeader(file: FileReader) {
	const h = file.struct(FILE_HEADER_SIZE);
	const magic = h.str(3), version = h.u8() - 0x30;
	h.skip(4);
	const songOffset = h.u32be();
	h.skip(4);
	const blockArrOffset = h.u32be();
	h.skip(4);
	const sampleArrOffset = h.u32be();
	h.skip(4);
	const expDataOffset = h.u32be();
	h.skip(15);
	return { magic, version, songOffset, blockArrOffset, sampleArrOffset, expDataOffset, extraSongs: h.u8() };
}

function readSongHeader(file: FileReader) {
	const h = file.struct(SONG_SIZE);
	return {
		numBlocks: h.u16be(),
		/** Number of orders (MMD0 / MMD1) or sections */
		songLength: h.u16be(),
		/** The part that depends on the version */
		song: h.chunk(256),
		defaultTempo: h.u16be(),
		playTranspose: h.i8(),
		flags: h.u8(),
		flags2: h.u8(),
		/** Timing pulses per line (ticks) */
		tempo2: h.u8(),
		trackVol: h.bytes(16),
		masterVol: h.u8(),
		numSamples: h.u8(),
	};
}

function readExpData(file: FileReader) {
	const h = file.struct(EXP_SIZE);
	const nextModOffset = h.u32be(), instrExtOffset = h.u32be(), instrExtEntries = h.u16be(), instrExtEntrySize = h.u16be();
	const annoText = h.u32be(), annoLength = h.u32be();
	const instrInfoOffset = h.u32be(), instrInfoEntries = h.u16be(), instrInfoEntrySize = h.u16be();
	h.skip(16);
	const songNameOffset = h.u32be(), songNameLength = h.u32be();
	h.skip(4);
	const mmdInfoOffset = h.u32be();
	h.skip(8);
	return {
		nextModOffset, instrExtOffset, instrExtEntries, instrExtEntrySize, annoText, annoLength,
		instrInfoOffset, instrInfoEntries, instrInfoEntrySize, songNameOffset, songNameLength, mmdInfoOffset, trackInfoOffset: h.u32be(),
	};
}
type ExpData = ReturnType<typeof readExpData>;
const readExpDataAt = (file: FileReader, offset: number): ExpData => readExpData(offset && file.seek(offset) ? file : new FileReader(new Uint8Array(0)));

function readNextSong(file: FileReader) {
	const fileHeader = readFileHeader(file);
	file.seek(fileHeader.songOffset + SAMPLE_HEADERS_SIZE);
	const songHeader = readSongHeader(file);
	return { fileHeader, songHeader, expData: readExpDataAt(file, fileHeader.expDataOffset) };
}

const readName = (file: FileReader, length: number): string => nullTerminated(file.str(Math.min(length, file.bytesLeft)));
/** Follows a pointer that is stored at the given offset. */
const seekIndirect = (file: FileReader, offset: number): boolean => file.seek(offset >>> 0) && file.seek(file.u32be());

/** Finds the maximum number of channels and the number of songs. */
function scanNumChannels(file: FileReader, version: number): { numChannels: number; numSongs: number } | null {
	file.seek(0);
	let { fileHeader, expData, songHeader } = readNextSong(file);
	let songOffset = 0, numChannels = 4;
	const maxSongs = Math.min(D.MAX_SEQUENCES, fileHeader.expDataOffset ? fileHeader.extraSongs + 1 : 1);
	for(let song = 0; song < maxSongs; song++) {
		if(songHeader.numSamples > 63 || songHeader.numBlocks > 0x7FFF) return null;
		for(let pat = 0; pat < songHeader.numBlocks; pat++) {
			if(seekIndirect(file, fileHeader.blockArrOffset + pat * 4)) numChannels = Math.max(numChannels, version < 1 ? file.u8() : file.u16be());
		}
		// If song offsets are going backwards, reject the file
		if(expData.nextModOffset <= songOffset || !file.seek(expData.nextModOffset)) return { numChannels, numSongs: song + 1 };
		songOffset = expData.nextModOffset;
		({ fileHeader, expData, songHeader } = readNextSong(file));
	}
	return { numChannels, numSongs: maxSongs };
}

/** Returns the tempo in units of 1 / TEMPO_FRACT BPM. */
function convertTempo(tempo: number, is8Ch: boolean, softwareMixing: boolean, bpmMode: boolean, rowsPerBeat: number): number {
	const raw = (bpm: number): number => saturateRoundUint32(bpm * D.TEMPO_FRACT);
	if(bpmMode && !is8Ch) {
		// Observed in OctaMED 5 and MED SoundStudio 1.03 (bug?)
		if(tempo < 7) return raw(111.5);
		// You would have thought that we could use modern tempo mode here.
		// Alas, the number of ticks per row still influences the tempo. :(
		return raw((tempo * rowsPerBeat) / 4.0);
	}
	// MED Soundstudio uses these tempos when importing old files
	if(is8Ch && tempo > 0) return raw([179, 164, 152, 141, 131, 123, 116, 110, 104, 99][Math.min(tempo, 10) - 1]);
	// SoundTracker compatible tempo
	if(!softwareMixing && tempo > 0 && tempo <= 10) return raw((6.0 * 1773447.0 / 14500.0) / tempo);
	// Observed in MED SoundStudio 1.03 with 1-64ch mixing mode and SPD tempo mode (bug?)
	if(softwareMixing && tempo < 8) return raw(157.86);
	return raw(tempo / 0.264);
}

interface PatternContext {
	transpose: number;
	numTracks: number;
	version: number;
	rowsPerBeat: number;
	is8Ch: boolean;
	softwareMixing: boolean;
	bpmMode: boolean;
	volHex: boolean;
	vol7bit: boolean;
}

/** Converts an effect and returns the low byte of a large tempo that has to be stored in the next row, or null. */
function convertEffect(m: ModCommand, command: number, param: number, param2: number, ctx: PatternContext): number | null {
	const nibbleLo = Math.min(param, 0x0F);
	switch(command) {
	case 0x01: // Portamento Up (avoid effect memory when importing as XM)
		if(param) m.setEffect(D.CMD_PORTAMENTOUP, param);
		break;
	case 0x02: // Portamento Down (avoid effect memory when importing as XM)
		if(param) m.setEffect(D.CMD_PORTAMENTODOWN, param);
		break;
	case 0x04: // Vibrato (twice as deep as in ProTracker)
		m.setEffect(D.CMD_VIBRATO, (param & 0xF0) | Math.min((param & 0x0F) * 2, 0x0F));
		break;
	case 0x05: // Tone Porta + Volume Slide (avoid effect memory when importing as XM)
		m.setEffect(param ? D.CMD_TONEPORTAVOL : D.CMD_TONEPORTAMENTO, param);
		break;
	case 0x06: // Vibrato + Volume Slide (avoid effect memory when importing as XM)
		m.setEffect(param ? D.CMD_VIBRATOVOL : D.CMD_VIBRATO, param);
		break;
	case 0x08: // Hold and decay
		break;
	case 0x09: // Set secondary speed
		if(param > 0 && param <= 0x20) m.setEffect(D.CMD_SPEED, param);
		break;
	case 0x0C: // Set Volume (note: parameters >= 0x80 (only in hex mode?) should set the default instrument volume, which we don't support)
		if(!ctx.volHex) {
			if(param < 0x99) m.setEffect(D.CMD_VOLUME, (param >> 4) * 10 + (param & 0x0F));
		} else {
			m.setEffect(D.CMD_VOLUME, ctx.vol7bit ? ((param & 0x7F) + 1) >> 1 : Math.min(param & 0x7F, 64));
		}
		break;
	case 0x0D:
		if(param) m.setEffect(D.CMD_VOLUMESLIDE, param);
		break;
	case 0x0E: // Synth jump / MIDI panning
		m.setEffect(D.CMD_MED_SYNTH_JUMP, param);
		break;
	case 0x0F: // Misc
		if(param === 0) {
			m.setEffect(D.CMD_PATTERNBREAK, param);
		} else if(param < 0x03) {
			// This appears to be a bug in OctaMED which is not emulated in MED Soundstudio on Windows.
			m.setEffect(D.CMD_TEMPO, 0x70);
		} else if(param <= 0xF0) {
			const tempo = clamp(roundHalfAway(convertTempo(param, ctx.is8Ch, ctx.softwareMixing, ctx.bpmMode, ctx.rowsPerBeat) / D.TEMPO_FRACT), 0, 0xFFFF);
			m.setEffect(D.CMD_TEMPO, tempo <= 0xFF ? tempo : tempo >> 8);
			if(tempo > 0xFF) return tempo & 0xFF;
		} else {
			switch(param) {
			case 0xF1: m.setEffect(D.CMD_MODCMDEX, 0x93); break; // Play note twice
			case 0xF2: m.setEffect(D.CMD_MODCMDEX, 0xD3); break; // Delay note
			case 0xF3: m.setEffect(D.CMD_MODCMDEX, 0x92); break; // Play note three times
			case 0xF8: // Turn filter off
			case 0xF9: // Turn filter on
				m.setEffect(D.CMD_MODCMDEX, 0xF9 - param);
				break;
			case 0xFD: m.setEffect(D.CMD_TONEPORTA_DURATION, 0); break; // Set pitch
			case 0xFA: // MIDI pedal on
			case 0xFB: // MIDI pedal off
			case 0xFE: // End of song
				break;
			case 0xFF: // Turn note off
				if(!m.isNote()) m.note = D.NOTE_NOTECUT;
				break;
			}
		}
		break;
	case 0x10: // MIDI message
		m.setEffect(D.CMD_MIDI, 0x80 | param);
		break;
	case 0x11: // Slide pitch up
		m.setEffect(D.CMD_MODCMDEX, 0x10 | nibbleLo);
		break;
	case 0x12: // Slide pitch down
		m.setEffect(D.CMD_MODCMDEX, 0x20 | nibbleLo);
		break;
	case 0x14: // Vibrato (ProTracker compatible depth, but faster)
		m.setEffect(D.CMD_VIBRATO, param);
		break;
	case 0x15: // Set finetune
		m.setEffect(D.CMD_MODCMDEX, 0x50 | (param & 0x0F));
		break;
	case 0x16: // Loop
		m.setEffect(D.CMD_MODCMDEX, 0x60 | nibbleLo);
		break;
	case 0x18: // Stop note
		m.setEffect(D.CMD_MODCMDEX, 0xC0 | nibbleLo);
		break;
	case 0x19: // Sample Offset
		m.setEffect(D.CMD_OFFSET, param);
		break;
	case 0x1A: // Slide volume up once
		m.setEffect(D.CMD_MODCMDEX, 0xA0 | nibbleLo);
		break;
	case 0x1B: // Slide volume down once
		m.setEffect(D.CMD_MODCMDEX, 0xB0 | nibbleLo);
		break;
	case 0x1C: // MIDI program
		if(param > 0 && param <= 128) m.setEffect(D.CMD_MIDI, param - 1);
		break;
	case 0x1D: // Pattern break (in hex)
		m.setEffect(D.CMD_PATTERNBREAK, param);
		break;
	case 0x1E: // Repeat row
		m.setEffect(D.CMD_MODCMDEX, 0xE0 | nibbleLo);
		break;
	case 0x1F: // Note delay and retrigger
		if(param & 0xF0) m.setEffect(D.CMD_MODCMDEX, 0xD0 | (param >> 4));
		else if(param & 0x0F) m.setEffect(D.CMD_MODCMDEX, 0x90 | param);
		break;
	case 0x20: // Reverse sample + skip given number of samples (not supported)
		if(param === 0 && param2 === 0 && m.isNote()) m.setEffect(D.CMD_XFINEPORTAUPDOWN, 0x9F);
		break;
	case 0x29: // Relative sample offset
		if(param2 > 0) m.setEffect(D.CMD_OFFSETPERCENTAGE, Math.min(muldiv(param, 0x100, param2), 0xFF));
		break;
	case 0x2E: // Set panning
		if(param <= 0x10 || param >= 0xF0) m.setEffect(D.CMD_PANNING8, clamp(((param ^ 0x80) - 0x70) * 8, 0, 0xFF));
		break;
	default:
		if(command < 0x10) convertModCommand(m, command, param);
	}
	return null;
}

/** Reads the notes and first command page of a pattern, or one of its extra command pages. Returns true if the notes require instrument mode. */
function translatePattern(file: FileReader, cmdExt: FileReader, pattern: Pattern, ctx: PatternContext, isExtraPage: boolean): boolean {
	const { numRows } = pattern;
	const m = new ModCommand(), other = new ModCommand();
	let needInstruments = false;
	for(let row = 0; row < numRows; row++) {
		for(let chn = 0; chn < ctx.numTracks; chn++) {
			pattern.get(row, chn, m);
			const oldCmd: Effect = [m.command, m.param];
			let note: number = D.NOTE_NONE, cmd: number, param: number, param2 = 0;
			if(ctx.version < 1) {
				const [noteInstr, instrCmd, p] = file.exact(3);
				if(noteInstr & 0x3F) note = (noteInstr & 0x3F) + ctx.transpose;
				m.instr = (instrCmd >> 4) | ((noteInstr & 0x80) >> 3) | ((noteInstr & 0x40) >> 1);
				cmd = instrCmd & 0x0F;
				param = p;
			} else if(isExtraPage) {
				[cmd, param] = file.exact(2);
				param2 = cmdExt.u8();
			} else {
				let noteVal: number, instr: number;
				[noteVal, instr, cmd, param] = file.exact(4);
				param2 = cmdExt.u8();
				if(noteVal & 0x7F) note = (noteVal & 0x7F) + ctx.transpose;
				else if(noteVal === 0x80) m.note = D.NOTE_NOTECUT;
				if(instr & 0x3F) m.instr = instr & 0x3F;
			}
			// Octave wrapping for 4-channel modules
			if(note >= D.NOTE_MIDDLEC + 2 * 12) needInstruments = true;

			// This doesn't happen in MED SoundStudio for Windows... closest we have to be able to identify it is the usage of 7-bit volume
			if(note > D.NOTE_MIN + 131 && !ctx.vol7bit) note -= 108;
			else if(note > D.NOTE_MAX) note -= Math.trunc((note - (D.NOTE_MAX - 11)) / 12) * 12;
			if(note >= D.NOTE_MIN) m.note = note;

			if(cmd || param) {
				const tempoLo = convertEffect(m, cmd, param, param2, ctx);
				if(oldCmd[0] !== D.CMD_NONE && m.command !== oldCmd[0]) {
					const combined = combineEffects([m.command, m.param], oldCmd);
					if(combined) m.setEffect(...combined);
					else if(m.volcmd === D.VOLCMD_NONE) fillInTwoCommands(m, m.command, m.param, ...oldCmd, true);
					// Reset X-Param to 8-bit value if this cell was overwritten with a "useful" effect
					if(row > 0 && oldCmd[0] === D.CMD_XPARAM && m.command !== D.CMD_XPARAM) {
						pattern.get(row - 1, chn, other).param = 0xFF;
						pattern.set(row - 1, chn, other);
					}
				}
				if(tempoLo !== null) {
					if(row < numRows - 1) {
						pattern.get(row + 1, chn, other).setEffect(D.CMD_XPARAM, tempoLo);
						pattern.set(row + 1, chn, other);
					} else {
						m.param = 0xFF; // No space :(
					}
				}
			}
			pattern.set(row, chn, m);
		}
	}
	return needInstruments;
}

/** Reads the instruments, which are shared between all songs. Returns null if the file is invalid, or whether instrument mode is required. */
function readInstruments(file: FileReader, snd: SoundFile, version: number, songOffset: number, sampleArrOffset: number, numInstruments: number, expData: ExpData, hardwareMixSamples: boolean): boolean | null {
	file.seek(songOffset);
	const sampleHeaderChunk = file.chunk(SAMPLE_HEADERS_SIZE);
	let instrOffsets = new Array<number>(numInstruments).fill(0);
	if(sampleArrOffset) {
		file.seek(sampleArrOffset);
		if(file.canRead(numInstruments * 4)) instrOffsets = file.array(numInstruments, 'u32be');
	} else if(numInstruments > 0) {
		return null;
	}
	snd.m_nInstruments = numInstruments;
	snd.setNumSamples(numInstruments);

	const extSize = expData.instrExtEntrySize, infoSize = expData.instrInfoEntrySize;
	const expDataChunk = expData.instrExtOffset !== 0 && file.seek(expData.instrExtOffset)
		? file.chunk(extSize * Math.min(expData.instrExtEntries, numInstruments)) : null;
	const instrInfoChunk = expData.instrInfoOffset !== 0 && file.seek(expData.instrInfoOffset)
		? file.chunk(infoSize * Math.min(expData.instrInfoEntries, numInstruments)) : null;

	let needInstruments = false;
	for(let ins = 1, smp = 1; ins <= numInstruments; ins++) {
		const instr = snd.Instruments[ins] = new ModInstrument(smp);
		const transpose = (amount: number): void => instr.NoteMap.forEach((note, i) => (instr.NoteMap[i] = clamp(note + amount, D.NOTE_MIN, D.NOTE_MAX)));

		// How many of the extended properties exist depends on the version that saved the file.
		const ext = new FileReader(expDataChunk ? expDataChunk.chunk(extSize).bytes(22) : new Uint8Array(22));
		const hold = ext.u8(), decay = ext.u8();
		ext.skip(1);
		const finetune = ext.i8(), defaultPitch = ext.u8(), instrFlags = ext.u8();
		ext.skip(4);
		const extLoopStart = ext.u32be(), extLoopLength = ext.u32be(), extVolume = ext.u8();
		ext.skip(1);
		const midiBank = ext.u16();

		const instrOffset = instrOffsets[ins - 1];
		let length = 0, type = 0, sampleChunk = new FileReader(new Uint8Array(0));
		if(instrOffset !== 0 && file.seek(instrOffset)) {
			const h = file.struct(INSTR_HEADER_SIZE);
			length = h.u32be();
			type = h.i16be();
			sampleChunk = file.chunk(type > 0 && type & TYPE_STEREO ? (length * 2) >>> 0 : length);
		}
		const isSynth = type < 0;
		let waveformOffsets: number[] = [];
		if(type === TYPE_SYNTHETIC || type === TYPE_HYBRID) {
			needInstruments = true;
			const h = sampleChunk.struct(SYNTH_INSTR_SIZE);
			h.skip(8); // Default decay and loop points, not used in modules
			const volTableLen = h.u16be(), waveTableLen = h.u16be(), volSpeed = h.u8(), waveSpeed = h.u8(), numWaveforms = h.u16be();
			if(volTableLen > 128 || waveTableLen > 128 || (numWaveforms > 64 && numWaveforms !== 0xFFFF)) return null;
			const volTable = h.chunk(128), waveTable = h.chunk(128);
			instr.filename = type === TYPE_SYNTHETIC ? 'Synth' : 'Hybrid';
			if(type === TYPE_SYNTHETIC && version <= 2) transpose(-24);
			instr.synthScripts = [
				convertMEDSynthScript(volTable.chunk(volTableLen), volSpeed, hold, decay, true),
				convertMEDSynthScript(waveTable.chunk(waveTableLen), waveSpeed, hold, decay, false),
			];
			if(numWaveforms <= 64) {
				waveformOffsets = file.canRead(numWaveforms * 4) ? file.array(numWaveforms, 'u32be') : new Array<number>(numWaveforms).fill(0);
			}
		} else if(isSynth) {
			instr.Keyboard.fill(0);
		}

		const h = sampleHeaderChunk.struct(8);
		let loopStart = h.u16be() * 2;
		const loopLength = h.u16be() * 2, midiChannel = h.u8(), midiPreset = h.u8(), volume = h.u8();
		let sampleTranspose = h.i8();

		const maskedType = type & 0x0F;
		const numSamples = isSynth ? Math.max(1, waveformOffsets.length) : SAMPLES_PER_TYPE[maskedType] ?? 1;
		if(numSamples > 1) {
			if(snd.m_nSamples >= D.MAX_SAMPLES - (numSamples - 1)) continue;
			snd.setNumSamples(snd.m_nSamples + numSamples - 1);
			needInstruments = true;
			if(!isSynth) {
				for(let i = 0; i < 128; i++) {
					let note = i + sampleTranspose;
					if(note < 0) note = -note % 12;
					const octave = clamp(Math.trunc(note / 12) - 4, 0, 7);
					instr.Keyboard[i] = smp + OCT_SAMPLE_MAP[numSamples - 2][octave];
					instr.NoteMap[i] = D.NOTE_MIN + note + OCT_TRANSPOSE_MAP[numSamples - 2][octave];
				}
				sampleTranspose = 0;
			}
		} else if(maskedType === TYPE_EXTSAMPLE) {
			needInstruments = true;
			transpose(-24);
		}

		// midiChannel = 0xFF == midi instrument but with invalid channel, midiChannel = 0x00 == sample-based instrument?
		if(midiChannel > 0 && midiChannel <= 16) {
			instr.nMidiChannel = midiChannel;
			needInstruments = true;
		} else {
			const offset = D.NOTE_MIDDLEC + (hardwareMixSamples ? 24 : 36);
			instr.NoteMap.forEach((note, i) => {
				const realNote = note + sampleTranspose;
				if(realNote >= offset) instr.NoteMap[i] = note - Math.trunc((realNote - offset + 12) / 12) * 12;
			});
		}
		if(midiPreset > 0 && midiPreset <= 128) instr.nMidiProgram = midiPreset;

		const samples = snd.Samples.slice(smp, smp + numSamples);
		for(const sample of samples) {
			sample.nVolume = 4 * Math.min(volume, 64);
			sample.RelativeTone = sampleTranspose;
		}
		const format: SampleFormat = { bits: 8, stereo: false, encoding: 'signed', bigEndian: true };
		const hasLoop = loopLength > 2;
		let loopEnd = loopStart + loopLength;
		if(isSynth) {
			waveformOffsets.forEach((offset, i) => {
				if(offset <= INSTR_HEADER_SIZE + SYNTH_INSTR_SIZE || !file.seek((instrOffset + offset) >>> 0)) return;
				const sample = samples[i];
				if(type === TYPE_SYNTHETIC || i > 0) {
					sample.nLength = sample.nLoopEnd = file.u16be() * 2;
					sample.setFlag(D.CHN_LOOP);
					sample.name = 'Synth';
				} else {
					const hybrid = file.struct(INSTR_HEADER_SIZE);
					const hybridLength = hybrid.u32be();
					if(hybrid.i16be() === TYPE_SAMPLE) {
						sample.nLength = hybridLength;
						if(hasLoop) {
							sample.nLoopStart = loopStart;
							sample.nLoopEnd = loopEnd;
							sample.setFlag(D.CHN_LOOP);
						}
					}
					sample.name = 'Hybrid';
				}
				readSample(sample, file, format);
			});
		} else {
			length = sampleChunk.length;
			if(type & TYPE_16BIT) {
				format.bits = 16;
				length >>>= 1;
			}
			if(type & TYPE_STEREO) {
				format.stereo = true;
				length >>>= 1;
				snd.setSongFlag(D.SONG_ISAMIGA, false); // Amiga resampler does not handle stereo samples
			}
			if(type & TYPE_DELTA) format.encoding = 'delta';
			if(numSamples > 1) length = Math.trunc(length / ((1 << numSamples) - 1));
			for(const sample of samples) {
				sample.nLength = length;
				readSample(sample, sampleChunk, format);
				if(hasLoop) {
					sample.nLoopStart = loopStart;
					sample.nLoopEnd = loopEnd;
					sample.setFlag(D.CHN_LOOP);
				}
				length *= 2;
				loopStart *= 2;
				loopEnd *= 2;
			}
		}

		// On to the extended instrument info...
		if(expDataChunk?.length) {
			if(hold && !isSynth) {
				instr.VolEnv.nodes = [
					{ tick: 0, value: D.ENVELOPE_MAX },
					{ tick: hold - 1, value: D.ENVELOPE_MAX },
					{ tick: hold + (decay ? Math.trunc(64 / decay) : 0), value: D.ENVELOPE_MIN },
				];
				if(hold === 1) instr.VolEnv.nodes.shift();
				instr.nFadeOut = decay ? decay * 512 : 32767;
				instr.VolEnv.setFlag(D.ENV_ENABLED);
				needInstruments = true;
			}
			if(extSize > 4 && defaultPitch !== 0) {
				instr.NoteMap[24] = defaultPitch + D.NOTE_MIN + 23;
				needInstruments = true;
			}
			if(extSize > 18) instr.nGlobalVol = (extVolume + 1) >> 1;
			if(extSize > 20) instr.wMidiBank = midiBank;

			let start = extLoopStart, end = (extLoopStart + extLoopLength) >>> 0;
			for(const sample of samples) {
				sample.nFineTune = MOD2XMFineTune(finetune);
				if(!isSynth && extSize > 14) {
					sample.nLoopStart = start;
					sample.nLoopEnd = end;
					start = (start * 2) >>> 0;
					end = (end * 2) >>> 0;
				}
				if(extSize > 5) {
					if(!isSynth) {
						sample.setFlag(D.CHN_LOOP, (instrFlags & SSFLG_LOOP) !== 0);
						sample.setFlag(D.CHN_PINGPONGLOOP, (instrFlags & SSFLG_PINGPONG) !== 0);
					}
					if(instrFlags & SSFLG_DISABLED) sample.nGlobalVol = 0;
				}
			}
		}

		// And even more optional data!
		if(instrInfoChunk?.length) {
			instr.name = nullTerminated(readName(instrInfoChunk.chunk(infoSize), 40)).slice(0, D.MAX_INSTRUMENTNAME - 1);
			for(const sample of samples) sample.name = instr.name;
		}
		smp += numSamples;
	}
	return needInstruments;
}

/** Reads the order list of MMD2 / MMD3 songs, which consists of sections that refer to play sequences. Jump commands are added to `jumpTargets`. */
function readSections(file: FileReader, order: ModSequence, basePattern: number, sections: readonly number[], numPlaySeqs: number, playSeqTableOffset: number, jumpTargets: Map<number, number>): void {
	const { orders } = order;
	for(const section of sections) {
		if(section >= numPlaySeqs) continue;
		file.seek((playSeqTableOffset + section * 4) >>> 0);
		if(!file.seek(file.u32be()) || !file.canRead(42)) continue;
		const name = nullTerminated(file.str(32)), commandTableOffset = file.u32be();
		file.skip(4);
		const length = file.u16be();
		if(orders.length) orders.push(D.PATTERNINDEX_SKIP);
		const orderStart = orders.length;
		const readOrders = Math.min(length, file.canRead(length) ? length : file.bytesLeft, D.ORDERINDEX_MAX);
		for(let i = 0; i < readOrders; i++) {
			const pat = file.u16be();
			if(pat < 0x8000) orders.push((basePattern + pat) & 0xFFFF);
		}
		if(name) order.name = decodeText(name, 'amiga_no_c1');

		if(commandTableOffset > 0 && file.seek(commandTableOffset)) {
			while(file.canRead(4)) {
				const offset = file.u16be(), command = file.u8(), chunk = file.chunk(file.u8());
				const ord = Math.min(orderStart + offset, 0xFFFF);
				if(offset === 0xFFFF || ord >= orders.length) break;
				if(command === COMMAND_STOP) {
					orders[ord] = D.PATTERNINDEX_INVALID;
				} else if(command === COMMAND_JUMP) {
					jumpTargets.set(ord, chunk.u16be());
					orders[ord] = D.PATTERNINDEX_SKIP;
				}
			}
		}
	}
}

/** Reads the volume, panning and echo settings of MMD2 / MMD3 songs. Returns the sample amplification, or -1 if the header is invalid. */
function readMixSettings(file: FileReader, snd: SoundFile, version: number, header: FileReader, hardwareMixSamples: boolean): number {
	header.seek(8);
	const trackVolsOffset = header.u32be(), numTracks = header.u16be();
	header.skip(2);
	const trackPanOffset = header.u32be(), flags3 = header.u32be(), volAdjust = header.u16be();
	header.skip(2);
	const echoType = header.u8(), echoDepth = header.u8(), echoLength = header.u16be();
	if(numTracks < 1 || numTracks > 64 || snd.GetNumChannels() > 64) return -1;

	const freePan = !hardwareMixSamples && (flags3 & FLAG3_FREEPAN) !== 0;
	let preamp = 32;
	if(volAdjust) preamp = muldivr(preamp, Math.min(volAdjust, 800), 100);
	if(freePan) preamp >>= 1;
	if(file.seek(trackVolsOffset)) {
		for(const chn of snd.ChnSettings) chn.nVolume = Math.min(file.u8(), 64);
	}
	if((freePan || version > 2) && trackPanOffset && file.seek(trackPanOffset)) {
		for(const chn of snd.ChnSettings) chn.nPan = (clamp(file.i8(), -16, 16) + 16) * 8;
	} else {
		setupMODPanning(snd);
	}

	if(echoType === 1 || echoType === 2) {
		// Emulating MED echo using the DMO echo requires to compensate for the differences in initial feedback in the latter.
		const feedback = 1 / (1 << clamp(echoDepth, 1, 9)); // The feedback we want
		const initialFeedback = Math.fround(Math.sqrt(Math.fround(1 - feedback * feedback))); // Actual strength of first delay's feedback
		const wetFactor = Math.fround(feedback / initialFeedback); // Factor to compensate for this
		const delay = Math.fround((Math.max(echoLength, 1) - 1) / 1999);
		const plugin = snd.m_MixPlugins[0] = new MixPluginSlot();
		plugin.pluginId1 = 0x44584D4F; // "OMXD"
		plugin.pluginId2 = 0xEF3E932C;
		plugin.routingFlags = PluginRouting.ApplyToMaster | PluginRouting.AutoSuspend;
		plugin.dryRatio = Math.fround(1 - Math.fround(wetFactor / Math.fround(wetFactor + 1)));
		plugin.gain = 10;
		plugin.name = plugin.libraryName = 'Echo';
		const params = new DataView(new ArrayBuffer(24));
		// Program, wet / dry mix, feedback, left delay, right delay, panning delay
		[0, 1, feedback, delay, delay, echoType - 1].forEach((v, i) => params.setFloat32(i * 4, v, true));
		plugin.pluginData = new Uint8Array(params.buffer);
	}
	return preamp;
}

function readTrackNames(file: FileReader, snd: SoundFile, trackInfoOffset: number): void {
	snd.ChnSettings.forEach((chn, i) => {
		if(!seekIndirect(file, trackInfoOffset + i * 4)) return;
		let nameOffset = 0, nameLength = 0;
		while(file.canRead(8)) {
			const type = file.u32be(), data = file.u32be();
			if(type === 0) break;
			if((type & TAG_MASK) === TAG_TRK_NAME) nameOffset = data;
			else if((type & TAG_MASK) === TAG_TRK_NAMELEN) nameLength = data;
		}
		if(nameOffset > 0 && nameLength > 0 && file.seek(nameOffset)) chn.szName = readName(file, nameLength).slice(0, D.MAX_CHANNELNAME - 1);
	});
}

/** Reads a pattern at the current position. Returns true if it requires instrument mode. */
function readPattern(file: FileReader, snd: SoundFile, index: number, playTranspose: number, ctx: PatternContext): boolean {
	const { version } = ctx;
	ctx.transpose = D.NOTE_MIN + 47 + playTranspose - (version > 2 ? 24 : 0);
	ctx.vol7bit = false;
	let numRows: number, name = '', numPages = 0;
	let cmdExt = new FileReader(new Uint8Array(0)), commandPages = cmdExt;
	if(version < 1) {
		const h = file.struct(2);
		ctx.numTracks = h.u8();
		numRows = h.u8() + 1;
	} else {
		const h = file.struct(8);
		ctx.numTracks = h.u16be();
		numRows = h.u16be() + 1;
		const blockInfoOffset = h.u32be();
		if(blockInfoOffset) {
			const offset = file.position;
			file.seek(blockInfoOffset);
			const info = file.struct(36);
			info.skip(4); // Highlighted rows
			const nameOffset = info.u32be(), nameLength = info.u32be(), pageTableOffset = info.u32be(), cmdExtTableOffset = info.u32be();
			// We have now chased four pointers to get this far... lovely format.
			if(nameLength && nameOffset && file.seek(nameOffset)) name = readName(file, nameLength);
			if(pageTableOffset && file.seek(pageTableOffset) && file.canRead(8)) {
				numPages = file.u16be();
				file.skip(2);
				commandPages = file.chunk(4 * numPages);
			}
			if(cmdExtTableOffset && seekIndirect(file, cmdExtTableOffset)) {
				ctx.vol7bit = true;
				cmdExt = file.chunk(ctx.numTracks * numRows * (1 + numPages));
			}
			file.seek(offset);
		}
	}
	if(numRows > D.MAX_PATTERN_ROWS || snd.isPattern(index)) return false;
	const pattern = snd.insertPattern(index, numRows);
	pattern.name = name;
	ctx.numTracks = Math.min(ctx.numTracks, snd.GetNumChannels());
	const needInstruments = translatePattern(file, cmdExt, pattern, ctx, false);
	for(let page = 0; page < numPages; page++) {
		const pageOffset = commandPages.u32be();
		if(pageOffset && file.seek(pageOffset)) translatePattern(file, cmdExt, pattern, ctx, true);
	}
	return needInstruments;
}

/** Makes sure that the pattern of an order is not used anywhere else by duplicating it if necessary, and returns its index. */
export function ensureUnique(snd: SoundFile, order: ModSequence, ord: number): number {
	const pat = order.at(ord);
	if(!snd.isPattern(pat) || !snd.Sequences.some(seq => seq.orders.some((p, o) => p === pat && (o !== ord || seq !== order)))) return pat;
	const source = snd.Patterns[pat]!;
	const copyIndex = snd.insertAnyPattern(source.numRows), copy = snd.Patterns[copyIndex]!;
	copy.name = source.name;
	source.forEach((m, row, chn) => copy.set(row, chn, m));
	return (order.orders[ord] = copyIndex);
}

export function loadMED(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(FILE_HEADER_SIZE)) return null;
	const { magic, version, songOffset, blockArrOffset, sampleArrOffset, expDataOffset } = readFileHeader(file);
	if(magic !== 'MMD' || version < 0 || version > 3 || songOffset < FILE_HEADER_SIZE || blockArrOffset < FILE_HEADER_SIZE
		|| (sampleArrOffset > 0 && sampleArrOffset < FILE_HEADER_SIZE)) return null;
	if(data.length < Math.max(songOffset + SAMPLE_HEADERS_SIZE + SONG_SIZE, blockArrOffset, sampleArrOffset, expDataOffset + EXP_SIZE)) return null;

	file.seek(songOffset + SAMPLE_HEADERS_SIZE);
	const firstSong = readSongHeader(file);
	if(firstSong.numSamples > 63 || firstSong.numBlocks > 0x7FFF) return null;
	const scan = scanNumChannels(file, version);
	if(!scan || scan.numChannels > D.MAX_BASECHANNELS) return null;
	const { numChannels, numSongs } = scan;

	const snd = create(D.MOD_TYPE_MED, numChannels);
	// In MMD0 / MMD1, octave wrapping is not done for synth instruments
	// - It's required e.g. for automatic terminated to.mmd0 and you got to let the music.mmd1
	// - starkelsesirap.mmd0 (synth instruments) on the other hand don't need it
	// In MMD2 / MMD3, the mix flag is used instead.
	const hardwareMixSamples = version < 2 || !(firstSong.flags2 & FLAG2_MIX);
	snd.m_nMinPeriod = hardwareMixSamples ? 113 * 4 : 55 * 4;
	const instrumentResult = readInstruments(file, snd, version, songOffset, sampleArrOffset, firstSong.numSamples, readExpDataAt(file, expDataOffset), hardwareMixSamples);
	if(instrumentResult === null) return null;
	let needInstruments = instrumentResult;

	// Setup a program change macro for command 1C (even if MIDI plugin is disabled, as otherwise these commands may act as filter commands)
	snd.m_MidiCfg.clearZxxMacros();
	snd.m_MidiCfg.SFx[0] = 'Cc z';

	file.seek(0);
	let basePattern = 0;
	for(let song = 0; song < numSongs; song++) {
		const { fileHeader, songHeader, expData } = readNextSong(file);
		if(song !== 0) snd.Sequences.push(new ModSequence());
		const order = snd.Sequences[song];
		const jumpTargets = new Map<number, number>();
		let preamp = 32;
		if(version < 2) {
			if(songHeader.songLength > 256) return null;
			for(const pat of songHeader.song.bytes(songHeader.songLength)) order.orders.push((pat + basePattern) & 0xFFFF);
			setupMODPanning(snd);
			// With MED SoundStudio 1.03 it's possible to create MMD1 files with more than 16 channels.
			for(let chn = 0; chn < Math.min(numChannels, 16); chn++) snd.ChnSettings[chn].nVolume = Math.min(songHeader.trackVol[chn], 64);
		} else {
			const header = songHeader.song;
			const playSeqTableOffset = header.u32be(), sectionTableOffset = header.u32be();
			header.skip(6);
			const numPlaySeqs = header.u16be();
			preamp = readMixSettings(file, snd, version, header, hardwareMixSamples);
			if(preamp < 0) return null;
			if(!file.seek(sectionTableOffset) || !file.canRead(songHeader.songLength * 2)) continue;
			readSections(file, order, basePattern, file.array(songHeader.songLength, 'u16be'), numPlaySeqs, playSeqTableOffset, jumpTargets);
		}

		const { flags, flags2 } = songHeader;
		const rowsPerBeat = 1 + (flags2 & FLAG2_BMASK);
		const ctx: PatternContext = {
			transpose: 0, numTracks: 0, version, rowsPerBeat, vol7bit: false, volHex: (flags & FLAG_VOLHEX) !== 0,
			is8Ch: (flags & FLAG_8CHANNEL) !== 0, bpmMode: (flags2 & FLAG2_BPM) !== 0, softwareMixing: (flags2 & FLAG2_MIX) !== 0,
		};
		order.setDefaultTempo(convertTempo(songHeader.defaultTempo, ctx.is8Ch, ctx.softwareMixing, ctx.bpmMode, rowsPerBeat));
		order.setDefaultSpeed(clamp(songHeader.tempo2, 1, 32));
		if(ctx.bpmMode) {
			snd.m_nDefaultRowsPerBeat = rowsPerBeat;
			snd.m_nDefaultRowsPerMeasure = rowsPerBeat * 4;
		}
		if(songHeader.masterVol) snd.m_nDefaultGlobalVolume = Math.min(songHeader.masterVol, 64) * 4;
		snd.m_nSamplePreAmp = snd.m_nVSTiVolume = preamp;
		snd.setSongFlag(D.SONG_FASTVOLSLIDES | D.SONG_FASTPORTAS, !(flags & FLAG_STSLIDE));
		for(const b of [D.kST3OffsetWithoutInstrument, D.kST3PortaSampleChange, D.kFT2PortaNoNote]) snd.m_playBehaviour[b] = 1;

		if(expData.songNameOffset && file.seek(expData.songNameOffset)) {
			snd.m_songName = readName(file, expData.songNameLength);
			if(numSongs > 1) order.name = decodeText(snd.m_songName, 'amiga_no_c1');
		}
		if(expData.annoLength > 1 && file.seek(expData.annoText)) snd.m_songMessage = readMessage(file, expData.annoLength - 1);
		if(expData.mmdInfoOffset && file.seek(expData.mmdInfoOffset) && file.canRead(12)) {
			file.skip(6); // Next info file (unused) + reserved
			if(file.u16be() === 1) { // ASCII text
				const length = file.u32be();
				if(length && file.canRead(length)) {
					const text = readMessage(file, length);
					snd.m_songMessage = snd.m_songMessage ? `${snd.m_songMessage}\n\n${text}` : text;
				}
			}
		}
		if(version >= 2 && expData.trackInfoOffset) readTrackNames(file, snd, expData.trackInfoOffset);

		let numPatterns = Math.min(songHeader.numBlocks, D.PATTERNINDEX_INVALID - basePattern);
		for(let pat = 0; pat < numPatterns; pat++) {
			if(!seekIndirect(file, fileHeader.blockArrOffset + pat * 4)) continue;
			if(readPattern(file, snd, basePattern + pat, songHeader.playTranspose, ctx)) needInstruments = true;
		}
		const updateNumPatterns = (pat: number): void => {
			if(pat >= basePattern) numPatterns = Math.max(numPatterns, pat - basePattern + 1);
		};

		// Fix jump order commands
		for(const [from, to] of [...jumpTargets].sort((a, b) => a[0] - b[0])) {
			let pat: number;
			if(from > 0 && snd.isPattern(order.at(from - 1))) {
				pat = ensureUnique(snd, order, from - 1);
			} else {
				if(to === from + 1) continue; // No action required
				pat = order.orders[from] = snd.insertAnyPattern(1);
			}
			const pattern = snd.Patterns[pat]!;
			pattern.writeEffect(pattern.numRows - 1, D.CMD_POSITIONJUMP, Math.min(to, 0xFF), { retryRow: 'previous', module: EFFECT_WRITER_MODULE });
			updateNumPatterns(pat);
		}

		if(numSongs > 1) {
			// The channel settings differ between the songs, so they are written to the first pattern.
			const firstOrder = order.orders.findIndex(p => snd.isPattern(p));
			if(firstOrder >= 0) {
				const firstPat = ensureUnique(snd, order, firstOrder);
				snd.ChnSettings.forEach(({ nVolume, nPan }, channel) => {
					const pattern = snd.Patterns[firstPat]!;
					pattern.writeEffect(0, D.CMD_CHANNELVOLUME, nVolume, { channel, retryRow: 'next', module: EFFECT_WRITER_MODULE });
					pattern.writeEffect(0, D.CMD_PANNING8, Math.min(nPan, 0xFF), { channel, retryRow: 'next', module: EFFECT_WRITER_MODULE });
				});
				updateNumPatterns(firstPat);
			}
		}
		basePattern += numPatterns;
		if(!expData.nextModOffset || !file.seek(expData.nextModOffset)) break;
	}

	if(!needInstruments) {
		snd.Instruments.length = 1;
		snd.m_nInstruments = 0;
	}
	snd.formatName = `OctaMED (MMD${version})`;
	snd.formatType = 'med';
	snd.trackerName = [
		numChannels > 4 ? 'OctaMED v2.10 (MMD0)' : 'MED v2 (MMD0)', 'OctaMED v4 (MMD1)', 'OctaMED v5 (MMD2)', 'OctaMED Soundstudio (MMD3)',
	][version];
	snd.charset = 'amiga_no_c1';
	return snd;
}
