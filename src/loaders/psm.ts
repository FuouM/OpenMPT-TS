// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_psm.cpp (Epic MegaGames MASI, new and old version).

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { ModSequence } from '../sequence.ts';
import { clamp, FileReader, nullTerminated, spacePadded } from '../util.ts';
import { readMessage } from './extensions.ts';
import { ensureUnique } from './med.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

////////////////////////////////////////////////////////////
// New PSM format. The old one (PSM16) is below.

interface Chunk {
	id: string;
	/** Length according to the chunk header */
	length: number;
	data: FileReader;
}

function readChunks(file: FileReader): Chunk[] {
	const chunks: Chunk[] = [];
	while(file.canRead(8)) {
		const id = file.str(4), length = file.u32();
		chunks.push({ id, length, data: file.chunk(length) });
	}
	return chunks;
}

interface SubSong {
	panning: number[];
	surround: boolean[];
	volume: number[];
}

interface LoadState {
	subSongs: SubSong[];
	/** Do we have subsongs with different panning positions? */
	panningDiffers: boolean;
	/** The game "Sinaria" uses a slightly modified PSM structure - in some ways it's more like PSM16 (e.g. effects). */
	sinaria: boolean;
}

function setPanning(state: LoadState, song: SubSong, chn: number, type: number, pan?: number): void {
	if(chn >= song.panning.length) return;
	switch(type) {
	case 0: // Use panning
		if(pan !== undefined) song.panning[chn] = pan ^ 128;
		song.surround[chn] = false;
		break;
	case 2: // Surround
	case 4: // Center
		song.panning[chn] = 128;
		song.surround[chn] = type === 2;
		break;
	}
	const last = state.subSongs.at(-1);
	if(last && (last.panning[chn] !== song.panning[chn] || last.surround[chn] !== song.surround[chn])) state.panningDiffers = true;
}

/** Reads a pattern ID (something like "P0  " or "P13 ", or "PATT0   " in Sinaria). */
function readPatternIndex(file: FileReader, state: LoadState): number {
	let id = spacePadded(file.str(4)), offset = 1;
	if(id === 'PATT') {
		id = spacePadded(file.str(4));
		state.sinaria = true;
		offset = 0;
	}
	const number = /^\s*([+-]?\d+)/.exec(id.slice(offset));
	return number ? Number(number[1]) & 0xFFFF : 0;
}

/** Reads the order list and the channel and module settings. Returns false if they are invalid. */
function readSongSettings(file: FileReader, order: ModSequence, song: SubSong, state: LoadState): boolean {
	file.skip(2); // Number of chunks that follow
	let chunkCount = 0, firstOrderChunk = 0xFFFF;
	// Note: This is more like a playlist than a collection of global values.
	// In theory, a tempo item inbetween two order items should modify the tempo when switching patterns.
	// No module uses this feature in practice though, so we can keep our loader simple.
	for(let opcode = file.u8(); opcode; opcode = file.u8(), chunkCount++) {
		switch(opcode) {
		case 0x01: { // Play order list item
			const pat = readPatternIndex(file, state);
			order.orders.push(pat === 0xFF ? D.PATTERNINDEX_INVALID : pat === 0xFE ? D.PATTERNINDEX_SKIP : pat);
			// Decide whether this is the first order chunk or not (for finding out the correct restart position)
			if(firstOrderChunk === 0xFFFF) firstOrderChunk = chunkCount & 0xFFFF;
			break;
		}
		case 0x02: // Play Range (xx from line yy to line zz). Three 16-bit parameters but it seems like the next opcode is parsed at the same position as the third parameter.
			file.skip(4);
			break;
		case 0x03: // Jump Loop (like Jump Line, but with a third, unknown byte following - nope, it does not appear to be a loop count)
		case 0x04: { // Jump Line (Restart position)
			const restartChunk = file.u16();
			if(restartChunk >= firstOrderChunk) order.restartPos = restartChunk - firstOrderChunk; // Close enough - we assume that order list is continuous (like in any real-world PSM)
			if(opcode === 0x03) file.skip(1);
			break;
		}
		case 0x05: { // Channel Flip (changes channel type without changing pan position)
			const h = file.struct(2);
			setPanning(state, song, h.u8(), h.u8());
			break;
		}
		case 0x06: // Transpose (appears to be a no-op in MASI)
			file.skip(1);
			break;
		case 0x07: // Default Speed
			order.setDefaultSpeed(file.u8());
			break;
		case 0x08: // Default Tempo
			order.setDefaultTempoInt(file.u8());
			break;
		case 0x0C: { // Sample map table
			// Never seems to be different, so...
			// This is probably a part of the never-implemented "mini programming language" mentioned in the PSM docs.
			// Output of PLAY.EXE: "SMapTabl from pos 0 to pos -1 starting at 0 and adding 1 to it each time"
			// It appears that this maps e.g. what is "I0" in the file to sample 1.
			// If we were being fancy, we could implement this, but in practice it won't matter.
			if(file.str(6) !== '\x00\xFF\x00\x00\x01\x00') return false;
			break;
		}
		case 0x0D: { // Channel panning table - can be set using CONVERT.EXE /E
			const h = file.struct(3), chn = h.u8(), pan = h.u8();
			setPanning(state, song, chn, h.u8(), pan);
			break;
		}
		case 0x0E: { // Channel volume table (0...255) - can be set using CONVERT.EXE /E, is 255 in all "official" PSMs except for some OMF 2097 tracks
			const h = file.struct(2), chn = h.u8();
			if(chn < song.volume.length) song.volume[chn] = (h.u8() >> 2) + 1;
			break;
		}
		default:
			// Non-existent opcode, MASI would just freeze in this case.
			return false;
		}
	}
	return true;
}

function readSampleChunk(snd: SoundFile, file: FileReader, sinaria: boolean): void {
	if(!file.canRead(96)) return;
	const smp = new ModSample();
	const flags = file.u8();
	smp.filename = nullTerminated(file.str(8)); // Filename of the original module (without extension)
	file.skip(sinaria ? 8 : 4); // Identifier like "INS0" (only last digit of sample ID, i.e. sample 1 and sample 11 are equal) or "I0  "
	smp.name = nullTerminated(file.str(33).slice(0, 32)).slice(0, D.MAX_SAMPLENAME - 1);
	file.skip(6); // 00 00 00 00 00 FF
	const index = (file.u16() + 1) & 0xFFFF;
	smp.nLength = file.u32();
	smp.nLoopStart = file.u32();
	smp.nLoopEnd = file.u32();
	// Note that we shouldn't add + 1 for MTM conversions here (e.g. the OMF 2097 music),
	// but I think there is no way to figure out the original format, and in the case of the OMF 2097 soundtrack
	// it doesn't make a huge audible difference anyway (no chip samples are used).
	// On the other hand, sample 8 of MUSIC_A.PSM from Extreme Pinball will sound detuned if we don't adjust the loop end here.
	if(!sinaria && smp.nLoopEnd) smp.nLoopEnd = (smp.nLoopEnd + 1) >>> 0;
	file.skip(sinaria ? 3 : 2); // Unknown, finetune (appears to be unused)
	smp.nVolume = (file.u8() + 1) * 2;
	file.skip(4);
	smp.nC5Speed = sinaria ? file.u16() : file.u32(); // MASI ignores the high 16 bits
	file.skip(sinaria ? 16 : 19);
	smp.setFlag(D.CHN_LOOP, (flags & 0x80) !== 0);
	smp.nLoopEnd = Math.min(smp.nLoopEnd, smp.nLength);
	smp.nLoopStart = Math.min(smp.nLoopStart, smp.nLoopEnd);
	if(index < 1 || index >= D.MAX_SAMPLES) return;
	snd.setNumSamples(Math.max(snd.m_nSamples, index));
	snd.Samples[index] = smp;
	readSample(smp, file, { bits: 8, stereo: false, encoding: 'delta' });
}

/** Portamento effect conversion (depending on format version) */
const convertPorta = (param: number, sinaria: boolean): number => sinaria ? param : param < 4 ? param | 0xF0 : param >> 2;

// This list is annoyingly similar to PSM16, but not quite identical.
function convertEffect(m: ModCommand, command: number, param: number, sinaria: boolean, file: FileReader): void {
	switch(command) {
	// Volslides
	case 0x01: // Fine volslide up
		m.setEffect(D.CMD_VOLUMESLIDE, (sinaria ? (param << 4) & 0xF0 : (param & 0x1E) << 3) | 0x0F);
		break;
	case 0x02: // Volslide up
		m.setEffect(D.CMD_VOLUMESLIDE, 0xF0 & (param << (sinaria ? 4 : 3)));
		break;
	case 0x03: // Fine volslide down
		m.setEffect(D.CMD_VOLUMESLIDE, 0xF0 | (sinaria ? param : param >> 1));
		break;
	case 0x04: // Volslide down
		m.setEffect(D.CMD_VOLUMESLIDE, sinaria ? param & 0x0F : param < 2 ? param | 0xF0 : (param >> 1) & 0x0F);
		break;

	// Portamento
	case 0x0B: // Fine portamento up
		m.setEffect(D.CMD_PORTAMENTOUP, 0xF0 | convertPorta(param, sinaria));
		break;
	case 0x0C: // Portamento up
		m.setEffect(D.CMD_PORTAMENTOUP, convertPorta(param, sinaria));
		break;
	case 0x0D: // Fine portamento down
		m.setEffect(D.CMD_PORTAMENTODOWN, 0xF0 | convertPorta(param, sinaria));
		break;
	case 0x0E: // Portamento down
		m.setEffect(D.CMD_PORTAMENTODOWN, convertPorta(param, sinaria));
		break;
	case 0x0F: // Tone portamento
		m.setEffect(D.CMD_TONEPORTAMENTO, sinaria ? param : param >> 2);
		break;
	case 0x11: // Glissando control
		m.setEffect(D.CMD_S3MCMDEX, 0x10 | (param & 0x01));
		break;
	case 0x10: // Tone portamento + volslide up
		m.setEffect(D.CMD_TONEPORTAVOL, param & 0xF0);
		break;
	case 0x12: // Tone portamento + volslide down
		m.setEffect(D.CMD_TONEPORTAVOL, (param >> 4) & 0x0F);
		break;
	case 0x13: // ScreamTracker command S - actually hangs / crashes MASI
		m.setEffect(D.CMD_S3MCMDEX, param);
		break;

	// Vibrato
	case 0x15:
		m.setEffect(D.CMD_VIBRATO, param);
		break;
	case 0x16: // Vibrato waveform
		m.setEffect(D.CMD_S3MCMDEX, 0x30 | (param & 0x0F));
		break;
	case 0x17: // Vibrato + volslide up
		m.setEffect(D.CMD_VIBRATOVOL, 0xF0 | param);
		break;
	case 0x18: // Vibrato + volslide down
		m.setEffect(D.CMD_VIBRATOVOL, param);
		break;

	// Tremolo
	case 0x1F:
		m.setEffect(D.CMD_TREMOLO, param);
		break;
	case 0x20: // Tremolo waveform
		m.setEffect(D.CMD_S3MCMDEX, 0x40 | (param & 0x0F));
		break;

	// Sample commands
	case 0x29: // 3-byte offset - we only support the middle byte.
		m.setEffect(D.CMD_OFFSET, file.struct(2).u8());
		break;
	case 0x2A: // Retrigger
		m.setEffect(D.CMD_RETRIG, param);
		break;
	case 0x2B: // Note cut
		m.setEffect(D.CMD_S3MCMDEX, 0xC0 | (param & 0x0F));
		break;
	case 0x2C: // Note delay
		m.setEffect(D.CMD_S3MCMDEX, 0xD0 | (param & 0x0F));
		break;

	// Position change
	case 0x33: // Position jump - MASI seems to ignore this command, and CONVERT.EXE never writes it
		// Parameter actually is probably just an index into the order table
		m.setEffect(D.CMD_POSITIONJUMP, param >> 1);
		file.skip(1);
		break;
	case 0x34: // Pattern break
		// When converting from S3M, the parameter is double-BDC-encoded (wtf!)
		// When converting from MOD, it's in binary.
		// MASI ignores the parameter entirely, and so do we.
		m.setEffect(D.CMD_PATTERNBREAK, 0);
		break;
	case 0x35: // Loop pattern
		m.setEffect(D.CMD_S3MCMDEX, 0xB0 | (param & 0x0F));
		break;
	case 0x36: // Pattern delay
		m.setEffect(D.CMD_S3MCMDEX, 0xE0 | (param & 0x0F));
		break;

	// Speed change
	case 0x3D:
		m.setEffect(D.CMD_SPEED, param);
		break;
	case 0x3E:
		m.setEffect(D.CMD_TEMPO, param);
		break;

	// Misc commands
	case 0x47: // Arpeggio
		m.setEffect(D.CMD_ARPEGGIO, param);
		break;
	case 0x48: // Set finetune
		m.setEffect(D.CMD_S3MCMDEX, 0x20 | (param & 0x0F));
		break;
	case 0x49: // Set balance
		m.setEffect(D.CMD_S3MCMDEX, 0x80 | (param & 0x0F));
		break;

	default:
		m.setEffect(D.CMD_NONE, param);
		break;
	}
}

function readPatternChunk(snd: SoundFile, file: FileReader, state: LoadState): void {
	// Same length value twice
	if(file.length !== file.u32() || file.length < 8) return;
	const pat = readPatternIndex(file, state), numRows = file.u16();
	if(numRows < 1 || numRows > D.MAX_PATTERN_ROWS || snd.isPattern(pat)) return;
	const pattern = snd.insertPattern(pat, numRows), m = new ModCommand();
	for(let row = 0; row < numRows; row++) {
		const rowSize = file.u16();
		if(rowSize <= 2) continue;
		const rowChunk = file.chunk(rowSize - 2);
		while(rowChunk.canRead(3)) {
			const flags = rowChunk.u8(), chn = Math.min(rowChunk.u8(), pattern.numChannels - 1);
			pattern.get(row, chn, m);
			if(flags & 0x80) {
				const note = rowChunk.u8();
				if(state.sinaria) m.note = note < 85 ? note + 36 : note;
				else if(note === 0xFF) m.note = D.NOTE_NOTECUT; // Can be found in a few files but is apparently not supported by MASI
				else m.note = note < 129 ? (note & 0x0F) + 12 * (note >> 4) + 13 : note;
			}
			if(flags & 0x40) m.instr = (rowChunk.u8() + 1) & 0xFF;
			if(flags & 0x20) m.setVolume(D.VOLCMD_VOLUME, (Math.min(rowChunk.u8(), 127) + 1) >> 1);
			if(flags & 0x10) {
				const data = rowChunk.struct(2);
				convertEffect(m, data.u8(), data.u8(), state.sinaria, rowChunk);
			}
			pattern.set(row, chn, m);
		}
	}
}

/** Writes the configuration of the subsongs to their patterns. */
function writeSubSongSettings(snd: SoundFile, { subSongs, panningDiffers }: LoadState): void {
	// Subsongs with different panning setup -> write to pattern (MUSIC_C.PSM)
	// Don't write channel volume for now, as there is no real-world module which needs it.
	subSongs.forEach(({ panning, surround }, i) => {
		const order = snd.Sequences[i], pat = ensureUnique(snd, order, order.orders.findIndex(p => snd.isPattern(p)));
		const pattern = snd.Patterns[pat];
		if(pattern && panningDiffers) panning.forEach((pan, chn) => {
			const options = { channel: chn, retryRow: 'next', module: snd } as const;
			if(surround[chn]) pattern.writeEffect(0, D.CMD_S3MCMDEX, 0x91, options);
			else pattern.writeEffect(0, D.CMD_PANNING8, pan, options);
		});
	});
}

export function loadPSM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(12) || !file.magic('PSM ')) return null;
	file.skip(4); // File size - 12
	if(!file.magic('FILE')) return null;

	const chunks = readChunks(file);
	const getChunks = (id: string): Chunk[] => chunks.filter(c => c.id === id);
	// "SDFT" - Format info (song data starts here)
	if(!getChunks('SDFT')[0]?.data.magic('MAINSONG')) return null;

	// "SONG" - Subsong information (channel count etc)
	const songChunks = getChunks('SONG');
	let numChannels = 0;
	for(const { data: song } of songChunks) {
		const h = song.struct(11);
		h.skip(9); // Mostly "MAINSONG " (But not in Extreme Pinball!)
		if(h.u8() !== 0x01) return null; // No compression for PSM files
		// Subsongs *might* have different channel count
		numChannels = clamp(h.u8(), numChannels, D.MAX_BASECHANNELS);
	}
	if(!numChannels) return null;

	const snd = create(D.MOD_TYPE_PSM, numChannels);
	snd.m_SongFlags = D.SONG_ITOLDEFFECTS | D.SONG_ITCOMPATGXX;
	const title = getChunks('TITL')[0]?.data;
	if(title) snd.m_songName = spacePadded(title.str(title.length));

	const state: LoadState = { subSongs: [], panningDiffers: false, sinaria: false };
	for(const { data: song } of songChunks) {
		song.seek(0);
		const name = nullTerminated(song.str(9).slice(0, 8));
		song.skip(2);
		const subSong: SubSong = {
			panning: new Array<number>(numChannels).fill(128),
			surround: new Array<boolean>(numChannels).fill(false),
			volume: new Array<number>(numChannels).fill(64),
		};
		if(snd.Order.length) {
			// Add a new sequence for this subsong
			if(snd.Sequences.length >= D.MAX_SEQUENCES) break;
			snd.currentSequence = snd.Sequences.push(new ModSequence()) - 1;
		}
		snd.Order.name = decodeText(name, 'cp437');
		for(const { id, length, data: chunk } of readChunks(song)) {
			if(id === 'OPLH') {
				// Order list, channel + module settings
				if(length >= 9 && !readSongSettings(chunk, snd.Order, subSong, state)) return null;
			} else if(id === 'PPAN') {
				// Channel panning table (used in Sinaria)
				// In some Sinaria tunes, this is actually longer than 2 * channels...
				for(let chn = 0; chn < numChannels && chunk.canRead(2); chn++) setPanning(state, subSong, chn, chunk.u8(), chunk.u8());
			}
		}
		if(snd.Order.length) state.subSongs.push(subSong);
	}
	snd.currentSequence = 0;
	const { subSongs } = state;
	if(!subSongs.length) return null;

	for(const { data: chunk } of getChunks('DSMP')) readSampleChunk(snd, chunk, state.sinaria);

	// Make the default variables of the first subsong global
	snd.ChnSettings.forEach((chn, i) => {
		chn.nVolume = subSongs[0].volume[i];
		chn.nPan = subSongs[0].panning[i];
		if(subSongs[0].surround[i]) chn.dwFlags |= D.CHN_SURROUND;
	});

	snd.formatType = 'psm';
	snd.formatName = `Epic MegaGames MASI (New Version${state.sinaria ? ' / Sinaria' : ''})`;
	snd.charset = 'cp437';

	// "PBOD" - Pattern data of a single pattern
	for(const { data: chunk } of getChunks('PBOD')) readPatternChunk(snd, chunk, state);

	if(subSongs.length > 1) writeSubSongSettings(snd, state);
	return snd;
}

////////////////////////////////////////////////////////////
// PSM16

function convertPSM16Effect(m: ModCommand, command: number, param: number, file: FileReader): void {
	switch(command) {
	// Volslides
	case 0x01: // Fine volslide up
		m.setEffect(D.CMD_VOLUMESLIDE, ((param << 4) & 0xFF) | 0x0F);
		break;
	case 0x02: // Volslide up
		m.setEffect(D.CMD_VOLUMESLIDE, (param << 4) & 0xF0);
		break;
	case 0x03: // Fine volslide down
		m.setEffect(D.CMD_VOLUMESLIDE, 0xF0 | param);
		break;
	case 0x04: // Volslide down
		m.setEffect(D.CMD_VOLUMESLIDE, param & 0x0F);
		break;

	// Portamento
	case 0x0A: // Fine portamento up
		m.setEffect(D.CMD_PORTAMENTOUP, 0xF0 | param);
		break;
	case 0x0B: // Portamento up
		m.setEffect(D.CMD_PORTAMENTOUP, param);
		break;
	case 0x0C: // Fine portamento down
		m.setEffect(D.CMD_PORTAMENTODOWN, 0xF0 | param);
		break;
	case 0x0D: // Portamento down
		m.setEffect(D.CMD_PORTAMENTODOWN, param);
		break;
	case 0x0E: // Tone portamento
		m.setEffect(D.CMD_TONEPORTAMENTO, param);
		break;
	case 0x0F: // Glissando control (note: this can be found in the Odyssey music from Silverball but it seems like it was actually a literal translation from MOD effect F)
		m.setEffect(D.CMD_S3MCMDEX, 0x10 | (param & 0x0F));
		break;
	case 0x10: // Tone portamento + volslide up
		m.setEffect(D.CMD_TONEPORTAVOL, (param << 4) & 0xF0);
		break;
	case 0x11: // Tone portamento + volslide down
		m.setEffect(D.CMD_TONEPORTAVOL, param & 0x0F);
		break;

	// Vibrato
	case 0x14:
		m.setEffect(D.CMD_VIBRATO, param);
		break;
	case 0x15: // Vibrato waveform
		m.setEffect(D.CMD_S3MCMDEX, 0x30 | (param & 0x0F));
		break;
	case 0x16: // Vibrato + volslide up
		m.setEffect(D.CMD_VIBRATOVOL, (param << 4) & 0xF0);
		break;
	case 0x17: // Vibrato + volslide down
		m.setEffect(D.CMD_VIBRATOVOL, param & 0x0F);
		break;

	// Tremolo
	case 0x1E:
		m.setEffect(D.CMD_TREMOLO, param);
		break;
	case 0x1F: // Tremolo waveform
		m.setEffect(D.CMD_S3MCMDEX, 0x40 | (param & 0x0F));
		break;

	// Sample commands
	case 0x28: // 3-byte offset - we only support the middle byte.
		m.setEffect(D.CMD_OFFSET, file.struct(2).u8());
		break;
	case 0x29: // Retrigger
		m.setEffect(D.CMD_RETRIG, param & 0x0F);
		break;
	case 0x2A: // Note cut
		m.setEffect(D.CMD_S3MCMDEX, 0xC0 | param);
		break;
	case 0x2B: // Note delay
		m.setEffect(D.CMD_S3MCMDEX, 0xD0 | (param & 0x0F));
		break;

	// Position change
	case 0x32: // Position jump
		m.setEffect(D.CMD_POSITIONJUMP, param);
		break;
	case 0x33: // Pattern break
		m.setEffect(D.CMD_PATTERNBREAK, param);
		break;
	case 0x34: // Loop pattern
		m.setEffect(D.CMD_S3MCMDEX, 0xB0 | (param & 0x0F));
		break;
	case 0x35: // Pattern delay
		m.setEffect(D.CMD_S3MCMDEX, 0xE0 | (param & 0x0F));
		break;

	// Speed change
	case 0x3C:
		m.setEffect(D.CMD_SPEED, param);
		break;
	case 0x3D:
		m.setEffect(D.CMD_TEMPO, param);
		break;

	// Misc commands
	case 0x46: // Arpeggio
		m.setEffect(D.CMD_ARPEGGIO, param);
		break;
	case 0x47: // Set finetune
		m.setEffect(D.CMD_S3MCMDEX, 0x20 | (param & 0x0F));
		break;
	case 0x48: // Set balance (panning?)
		m.setEffect(D.CMD_S3MCMDEX, 0x80 | (param & 0x0F));
		break;

	default:
		m.setEffect(D.CMD_NONE, param);
		break;
	}
}

function readPSM16Samples(snd: SoundFile, file: FileReader, numSamples: number): void {
	const headers = file.chunk(numSamples * 64);
	while(headers.canRead(64)) {
		const smp = new ModSample();
		smp.filename = nullTerminated(headers.str(13).slice(0, 12));
		smp.name = nullTerminated(headers.str(24).slice(0, 23));
		const offset = headers.u32();
		headers.skip(4); // Memory offset, not used
		const index = headers.u16(), flags = headers.u8();
		smp.nLength = headers.u32();
		smp.nLoopStart = headers.u32();
		smp.nLoopEnd = headers.u32();
		const finetune = headers.u8(); // Low nibble = MOD finetune, high nibble = transpose (7 = center)
		smp.nVolume = Math.min(headers.u8(), 64) * 4;
		// It seems like that finetune and transpose are added to the already given c2freq... That's a double WTF!
		// Why on earth would you want to use both systems at the same time?
		smp.nC5Speed = headers.u16();
		smp.Transpose(((finetune ^ 0x08) - 0x78) / (12.0 * 16.0));
		if(flags & 0x04) {
			smp.setFlag(D.CHN_16BIT);
			smp.nLength >>>= 1;
		}
		smp.setFlag(D.CHN_PINGPONGLOOP, (flags & 0x20) !== 0);
		smp.setFlag(D.CHN_LOOP, (flags & 0x80) !== 0);
		if(index < 1 || index >= D.MAX_SAMPLES || snd.Samples[index]?.HasSampleData()) continue;
		snd.setNumSamples(Math.max(snd.m_nSamples, index));
		snd.Samples[index] = smp;
		file.seek(offset);
		readSample(smp, file, {
			bits: flags & 0x04 ? 16 : 8, stereo: false,
			encoding: flags & 0x08 ? 'unsigned' : flags & 0x10 || (flags & 0x7F) === 0 ? 'delta' : 'signed',
		});
	}
}

function readPSM16Patterns(snd: SoundFile, file: FileReader, numPatterns: number): void {
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns && file.canRead(4); pat++) {
		const size = file.u16(), numRows = file.u8(); // Size includes header bytes
		file.skip(1); // Number of channels
		if(size < 4) continue;
		// Patterns are padded to 16 Bytes
		const chunk = file.chunk(((size + 15) & ~15) - 4);
		if(!numRows) continue;
		const pattern = snd.insertPattern(pat, numRows);
		for(let row = 0; row < numRows && chunk.canRead(1);) {
			const flags = chunk.u8();
			if(flags === 0) {
				row++;
				continue;
			}
			const chn = Math.min(flags & 0x1F, pattern.numChannels - 1);
			pattern.get(row, chn, m);
			if(flags & 0x80) {
				const data = chunk.struct(2);
				m.note = (data.u8() + 36) & 0xFF;
				m.instr = data.u8();
			}
			if(flags & 0x40) m.setVolume(D.VOLCMD_VOLUME, Math.min(chunk.u8(), 64));
			if(flags & 0x20) {
				const data = chunk.struct(2);
				convertPSM16Effect(m, data.u8(), data.u8(), chunk);
			}
			pattern.set(row, chn, m);
		}
	}
}

export function loadPSM16(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(146) || !file.magic('PSM\xFE')) return null;
	const songName = file.str(59), lineEnd = file.u8(), songType = file.u8(), formatVersion = file.u8(), patternVersion = file.u8();
	const speed = file.u8(), tempo = file.u8(), masterVolume = file.u8();
	file.skip(2); // Number of patterns to play in the song (same as next value as no subsongs are present)
	const numOrders = file.u16(), numPatterns = file.u16(), numSamples = file.u16(), numChannelsPlay = file.u16(), numChannelsReal = file.u16();
	const orderOffset = file.u32(), panOffset = file.u32(), patOffset = file.u32(), smpOffset = file.u32(), commentsOffset = file.u32();
	if(lineEnd !== 0x1A
		|| (formatVersion !== 0x10 && formatVersion !== 0x01) // Why is this sometimes 0x01?
		|| patternVersion !== 0 // 255ch pattern version not supported (does it actually exist? The pattern format is not documented)
		|| (songType & 3) !== 0
		|| numChannelsPlay > 32
		|| numChannelsReal > 32
		|| Math.max(numChannelsPlay, numChannelsReal) === 0) return null;

	const snd = create(D.MOD_TYPE_PSM, Math.max(numChannelsPlay, numChannelsReal));
	snd.formatType = 'psm';
	snd.formatName = 'Epic MegaGames MASI (Old Version)';
	snd.charset = 'cp437';
	// Most of the time, the master volume value makes sense... Just not when it's 255.
	snd.m_nSamplePreAmp = masterVolume === 255 ? 48 : masterVolume;
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(tempo);
	snd.m_songName = spacePadded(songName);

	/** Offsets point behind the chunk identifier. */
	const seekChunk = (offset: number, id: string): boolean => offset > 4 && file.seek(offset - 4) && file.magic(id);
	if(seekChunk(orderOffset, 'PORD') && file.canRead(numOrders)) snd.Order.assignBytes(file.bytes(numOrders));
	if(seekChunk(panOffset, 'PPAN')) {
		// 15 seems to be left and 0 seems to be right...
		for(const chn of snd.ChnSettings) chn.nPan = Math.trunc(((15 - (file.u8() & 0x0F)) * 256 + 8) / 15);
	}
	if(seekChunk(smpOffset, 'PSAH')) readPSM16Samples(snd, file, numSamples);
	if(seekChunk(patOffset, 'PPAT')) readPSM16Patterns(snd, file, numPatterns);
	if(commentsOffset !== 0) {
		file.seek(commentsOffset);
		const length = file.u16();
		snd.m_songMessage = readMessage(file, length, 'auto');
	}
	return snd;
}
