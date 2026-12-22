// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mus_km.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { ModSequence } from '../sequence.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SONG_HEADER_SIZE = 32 + 31 * 34 + 14, HEADER_SIZE = 8 + SONG_HEADER_SIZE;
const PATTERN_LENGTH = 64;
/** Sentinel value to check if a sample needs to be duplicated */
const SAMPLE_UNUSED = 255;

/** Checks if a string only contains printable characters and doesn't contain any garbage after the required terminating null. */
const isValidName = (name: string): boolean => /^[\x20-\xFF]*\0+$/.test(name);

interface SongHeader {
	name: string;
	samples: { name: string; finetune: number; volume: number }[];
	unknown: number; // always 0
	numChannels: number;
	restartPos: number;
	musicSize: number;
}

function readSongHeader(file: FileReader): SongHeader | null {
	if(!file.canRead(SONG_HEADER_SIZE)) return null;
	const h: SongHeader = {
		name: file.str(32),
		samples: Array.from({ length: 31 }, () => ({ name: file.str(32), finetune: file.u8(), volume: file.u8() })),
		unknown: file.u16(), numChannels: file.u32(), restartPos: file.u32(), musicSize: file.u32(),
	};
	// The engine rejects anything above 32 channels, channels 5 to 32 are simply ignored
	return h.unknown === 0 && h.numChannels >= 1 && h.numChannels <= 4 ? h : null;
}
const isValidSample = (s: SongHeader['samples'][number]): boolean => s.finetune <= 15 && s.volume <= 64 && isValidName(s.name);

function validateFirstChunk(file: FileReader): boolean {
	if(!file.canRead(HEADER_SIZE) || !file.magic('SONG')) return false;
	const length = file.u32(), h = readSongHeader(file);
	if(!h || length - HEADER_SIZE !== h.musicSize) return false;
	if(length > 0x40000) return false; // That's enough space for 256 crammed 64-row patterns ;)
	// Require room for at least one more sample chunk header
	return isValidName(h.name) && h.samples.every(isValidSample) && file.canRead(h.musicSize + 8);
}

const EFFECTS: readonly (readonly [command: number, mask: number])[] = [
	[D.CMD_VOLUME, 0x00], [D.CMD_MODCMDEX, 0xA0], [D.CMD_MODCMDEX, 0xB0], [D.CMD_MODCMDEX, 0x10],
	[D.CMD_MODCMDEX, 0x20], [D.CMD_MODCMDEX, 0x50], [D.CMD_OFFSET, 0x00], [D.CMD_TONEPORTAMENTO, 0x00],
	[D.CMD_TONEPORTAVOL, 0x00], [D.CMD_VIBRATO, 0x00], [D.CMD_VIBRATOVOL, 0x00], [D.CMD_ARPEGGIO, 0x00],
	[D.CMD_PORTAMENTOUP, 0x00], [D.CMD_PORTAMENTODOWN, 0x00], [D.CMD_VOLUMESLIDE, 0x00], [D.CMD_MODCMDEX, 0x90],
	[D.CMD_TONEPORTAMENTO, 0xFF], [D.CMD_MODCMDEX, 0xC0], [D.CMD_SPEED, 0x00], [D.CMD_TREMOLO, 0x00],
];

export function loadMUS_KM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!validateFirstChunk(file)) return null;

	file.seek(0);
	const songChunks: FileReader[] = [], sampleChunks: FileReader[] = [];
	while(file.canRead(8)) {
		const id = file.str(4), length = file.u32(); // Chunk size including header
		const chunk = file.chunk(Math.max(0, length - 8));
		if(id === 'SONG') songChunks.push(chunk);
		else if(id === 'SMPL') sampleChunks.push(chunk);
	}
	if(!sampleChunks.length) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	// Yes, those were not Amiga games but the format fully conforms to Amiga limits, so allow the Amiga Resampler to be used.
	snd.m_SongFlags = D.SONG_AMIGALIMITS | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL | D.SONG_ISAMIGA;

	for(const chunk of sampleChunks.slice(0, D.MAX_SAMPLES - 1)) {
		if(!chunk.canRead(40)) return null;
		const name = chunk.str(32), loopStart = chunk.u32(), size = chunk.u32();
		if(!isValidName(name)) return null;
		snd.setNumSamples(snd.m_nSamples + 1);
		const smp = snd.Samples[snd.m_nSamples];
		smp.name = nullTerminated(name);
		smp.nLoopEnd = smp.nLength = size;
		smp.nLoopStart = loopStart;
		smp.uFlags |= D.CHN_LOOP;
		smp.nVolume = SAMPLE_UNUSED;
		readSample(smp, chunk, { bits: 8, stereo: false, encoding: 'signed' });
	}

	for(const [index, chunk] of songChunks.slice(0, D.MAX_SEQUENCES).entries()) {
		if(index) snd.Sequences.push(new ModSequence());
		const order = snd.Sequences[index];
		const header = readSongHeader(chunk);
		if(!header) return null;
		order.name = decodeText(nullTerminated(header.name), 'cp437');
		const sampleMap = mapSamples(snd, header);
		if(!sampleMap) return null;
		readSong(snd, order, header, chunk.chunk(header.musicSize), sampleMap);
	}

	snd.formatName = 'Karl Morton Music Format';
	snd.formatType = 'mus';
	snd.charset = 'cp437';
	return snd;
}

/** Finds the samples used by a subsong. They are duplicated if several songs use them with a different finetune or volume. */
function mapSamples(snd: SoundFile, header: SongHeader): number[] | null {
	const sampleMap = new Array<number>(32).fill(0);
	for(let i = 1; i <= 31; i++) {
		const src = header.samples[i - 1], name = nullTerminated(src.name);
		if(!name) continue;
		if(!isValidSample(src)) return null;
		const finetune = MOD2XMFineTune(src.finetune), volume = src.volume * 4;

		let copyFrom = 0;
		for(let s = 1; s <= snd.m_nSamples; s++) {
			const smp = snd.Samples[s];
			if(name !== smp.name) continue;
			sampleMap[i] = s;
			if(smp.nVolume === SAMPLE_UNUSED || (smp.nFineTune === finetune && smp.nVolume === volume)) {
				// Sample was not used yet, or it uses the same finetune and volume
				smp.nFineTune = finetune;
				smp.nVolume = volume;
				copyFrom = 0;
				break;
			}
			copyFrom = s;
		}
		if(copyFrom && snd.m_nSamples < D.MAX_SAMPLES - 1) {
			snd.setNumSamples(snd.m_nSamples + 1);
			sampleMap[i] = snd.m_nSamples;
			snd.Samples[snd.m_nSamples] = Object.assign(new ModSample(), snd.Samples[copyFrom], { nFineTune: finetune, nVolume: volume });
		}
	}
	return sampleMap;
}

function readSong(snd: SoundFile, order: ModSequence, header: SongHeader, music: FileReader, sampleMap: number[]): void {
	const channels = Array.from({ length: header.numChannels }, () => ({ prev: new ModCommand(), repeat: 0 }));
	const m = new ModCommand();
	let pattern = null, row = PATTERN_LENGTH, restartRow = 0, repeatsLeft = 0;
	while(repeatsLeft || music.canRead(1)) {
		row++;
		if(row >= PATTERN_LENGTH) {
			order.orders.push(snd.Patterns.length);
			pattern = snd.insertPattern(snd.Patterns.length, PATTERN_LENGTH);
			row = 0;
		}
		for(const [chn, state] of channels.entries()) {
			if(state.repeat) {
				state.repeat--;
				repeatsLeft--;
				pattern!.set(row, chn, state.prev);
				continue;
			}
			if(!music.canRead(1)) continue;
			if(music.position === header.restartPos) {
				order.restartPos = order.length - 1;
				restartRow = row;
			}

			const note = music.u8();
			if(note & 0x80) {
				state.repeat = note & 0x7F;
				repeatsLeft += state.repeat;
				pattern!.set(row, chn, state.prev);
				continue;
			}

			m.clear();
			if(note > 0 && note <= 3 * 12) m.note = note + D.NOTE_MIDDLEC - 13;
			const instr = music.u8();
			m.instr = sampleMap[instr & 0x1F] & 0xFF;
			if(instr & 0x80) {
				m.setEffect(state.prev.command, state.prev.param);
			} else {
				const [command, param] = music.exact(2);
				if(command < EFFECTS.length) {
					const [effect, mask] = EFFECTS[command];
					m.setEffect(effect, param);
					if(effect === D.CMD_SPEED && param >= 0x20) m.command = D.CMD_TEMPO;
					else if(mask) m.param = mask | (param & 0x0F);
				}
			}
			state.prev.assign(m);
			pattern!.set(row, chn, m);
		}
	}
	if(pattern && (restartRow !== 0 || row < PATTERN_LENGTH - 1)) {
		pattern.writeEffect(row, D.CMD_PATTERNBREAK, restartRow, { retryRow: 'next', module: snd });
	}
}
