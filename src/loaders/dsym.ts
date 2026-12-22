// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_dsym.cpp. Based on information from the DSym_Info file and sigma-delta decompression code
// from TimPlayer.

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated, spacePadded } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertModCommand } from './modtools.ts';
import { BitReader, readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const LZW_NODES = 1 << 13, LZW_RESET = 256, LZW_END = 257;

/** Compressed blocks are aligned to four bytes. */
const skipBlock = (file: FileReader, bits: BitReader): boolean => file.seek(file.position + ((bits.position + 3) & ~3));

/** The result can be longer or shorter than `size`. Returns null if the data ends prematurely. */
function decompressLZW(file: FileReader, size: number): Uint8Array | null {
	const bits = new BitReader(file.data.subarray(file.position));
	const output: number[] = [];
	const prev = new Uint16Array(LZW_NODES), value = new Uint8Array(LZW_NODES), match = new Uint8Array(LZW_NODES);
	for(let i = 0; i < 256; i++) {
		prev[i] = LZW_NODES;
		value[i] = i;
	}
	let codeSize = 9, prevCode = 0, nextIndex = 257;
	while(true) {
		const newCode = bits.read(codeSize);
		if(bits.eof) return null;
		if(newCode === LZW_END || newCode > nextIndex || output.length >= size) break;
		if(newCode === LZW_RESET) {
			codeSize = 9;
			prevCode = 0;
			nextIndex = 257;
			continue;
		}

		let code = newCode < nextIndex ? newCode : prevCode, start = LZW_NODES;
		do {
			match[--start] = value[code];
			code = prev[code];
		} while(code < LZW_NODES);
		for(let i = start; i < LZW_NODES; i++) output.push(match[i]);
		if(newCode === nextIndex) output.push(match[start]); // Handling for KwKwK problem

		if(nextIndex < LZW_NODES) {
			// Special case for FULLEFFECT, NARCOSIS and NEWDANCE, which end with a dictionary size of 512
			// right before the end-of-stream token, but the code size is expected to be 9
			if(output.length >= size) continue;
			value[nextIndex] = match[start];
			prev[nextIndex] = prevCode;
			nextIndex++;
			if(nextIndex !== LZW_NODES && nextIndex === 1 << codeSize) codeSize++;
		}
		prevCode = newCode;
	}
	skipBlock(file, bits);
	return Uint8Array.from(output);
}

function decompressSigmaDelta(file: FileReader, size: number): Uint8Array | null {
	const maxRunLength = Math.max(file.u8(), 1);
	const bits = new BitReader(file.data.subarray(file.position));
	// In the best case, sigma-delta compression represents each sample point as one bit.
	const output = new Uint8Array(Math.min(size, file.bytesLeft * 8));
	let pos = 0, runLength = maxRunLength, numBits = 8;
	let accum = bits.read(numBits);
	if(bits.eof) return null;
	output[pos++] = accum;
	while(pos < output.length) {
		const value = bits.read(numBits);
		if(bits.eof) return null;
		// Increase bit width
		if(value === 0) {
			if(numBits >= 9) break;
			numBits++;
			runLength = maxRunLength;
			continue;
		}
		accum = (value & 1 ? accum - (value >> 1) : accum + (value >> 1)) & 0xFF;
		output[pos++] = accum;
		if(value >> (numBits - 1)) {
			// Reset run length if high bit is set
			runLength = maxRunLength;
		} else if(--runLength === 0) {
			// Decrease bit width
			if(numBits > 1) numBits--;
			runLength = maxRunLength;
		}
	}
	skipBlock(file, bits);
	return output;
}

function readChunk(file: FileReader, size: number): Uint8Array | null {
	const packingType = file.u8();
	if(packingType > 1 || (!packingType && !file.canRead(size))) return null;
	const chunk = packingType ? decompressLZW(file, size) : file.bytes(size);
	return chunk && chunk.length >= size ? chunk : null;
}

const PANNING = [0x00, 0x00, 0x2B, 0x56, 0x80, 0xAA, 0xD4, 0xFF];

/** Converts an effect with a 12-bit parameter. Line jumps still require a position jump to the pattern in another channel. */
function convertEffect(m: ModCommand, command: number, param: number): void {
	const lo = param & 0xFF, hi = param >> 8;
	m.param = lo;
	m.vol = hi;
	switch(command) {
	case 0x00: // 00 xyz Normal play or Arpeggio + Volume Slide Up
	case 0x01: // 01 xyy Slide Up + Volume Slide Up
	case 0x02: // 02 xyy Slide Down + Volume Slide Up
	case 0x20: // 20 xyz Normal play or Arpeggio + Volume Slide Down
	case 0x21: // 21 xyy Slide Up + Volume Slide Down
	case 0x22: // 22 xyy Slide Down + Volume Slide Down
		convertModCommand(m, command & 0x0F, lo);
		if(hi) m.volcmd = command < 0x20 ? D.VOLCMD_VOLSLIDEUP : D.VOLCMD_VOLSLIDEDOWN;
		break;
	case 0x03: // 03 xyy Tone Portamento
	case 0x04: // 04 xyz Vibrato
	case 0x05: // 05 xyz Tone Portamento + Volume Slide
	case 0x06: // 06 xyz Vibrato + Volume Slide
	case 0x07: // 07 xyz Tremolo
	case 0x0C: // 0C xyy Set Volume
		convertModCommand(m, command, lo);
		break;
	case 0x09: // 09 xxx Set Sample Offset
		m.setEffect(D.CMD_OFFSET, (param >> 1) & 0xFF);
		if(param >= 0x200) m.setVolume(D.VOLCMD_OFFSET, hi >> 1);
		break;
	case 0x0A: // 0A xyz Volume Slide + Fine Slide Up
	case 0x2A: // 2A xyz Volume Slide + Fine Slide Down
		if(param < 0xFF) {
			convertModCommand(m, command & 0x0F, lo);
		} else {
			m.setEffect(D.CMD_MODCMDEX, (command < 0x20 ? 0x10 : 0x20) | hi);
			if(param & 0xF0) m.setVolume(D.VOLCMD_VOLSLIDEUP, lo >> 4);
			else m.setVolume(D.VOLCMD_VOLSLIDEDOWN, lo & 0x0F);
		}
		break;
	case 0x0B: // 0B xxx Position Jump
	case 0x0F: // 0F xxx Set Speed
		m.setEffect(command === 0x0B ? D.CMD_POSITIONJUMP : D.CMD_SPEED, Math.min(param, 255));
		break;
	case 0x0D: // 0D xyy Pattern Break (not BCD-encoded like in MOD)
		m.setEffect(D.CMD_PATTERNBREAK, lo > 63 ? 0 : lo);
		break;
	case 0x10: // 10 xxy Filter Control (not implemented in Digital Symphony)
	case 0x13: // 13 xxy Glissando Control
	case 0x14: // 14 xxy Set Vibrato Waveform
	case 0x15: // 15 xxy Set Fine Tune
	case 0x17: // 17 xxy Set Tremolo Waveform
	case 0x1F: // 1F xxy Invert Loop
		m.setEffect(D.CMD_MODCMDEX, ((command & 0x0F) << 4) | (lo & 0x0F));
		break;
	case 0x16: // 16 xxx Jump to Loop
	case 0x19: // 19 xxx Retrig Note
	case 0x1C: // 1C xxx Note Cut
	case 0x1D: // 1D xxx Note Delay
	case 0x1E: // 1E xxx Pattern Delay
		m.setEffect(D.CMD_MODCMDEX, ((command & 0x0F) << 4) | Math.min(param, 0x0F));
		break;
	case 0x11: // 11 xyy Fine Slide Up + Fine Volume Slide Up
	case 0x12: // 12 xyy Fine Slide Down + Fine Volume Slide Up
	case 0x1A: // 1A xyy Fine Slide Up + Fine Volume Slide Down
	case 0x1B: // 1B xyy Fine Slide Down + Fine Volume Slide Down
		if(lo) {
			m.setEffect(D.CMD_MODCMDEX, (command === 0x11 || command === 0x1A ? 0x10 : 0x20) | (lo & 0x0F));
			if(hi) m.volcmd = command >= 0x1A ? D.VOLCMD_FINEVOLDOWN : D.VOLCMD_FINEVOLUP;
		} else {
			m.setEffect(D.CMD_MODCMDEX, (command >= 0x1A ? 0xB0 : 0xA0) | hi);
		}
		break;
	case 0x2F: // 2F xxx Set Tempo
		if(param > 0) m.setEffect(D.CMD_TEMPO, Math.min(Math.max(8, param + 4) >> 3, 255));
		else m.command = D.CMD_NONE;
		break;
	case 0x2B: // 2B xyy Line Jump
		m.command = D.CMD_PATTERNBREAK;
		break;
	case 0x30: { // 30 xxy Set Stereo
		const pan = param >> 4;
		if(param & 7) m.setEffect(D.CMD_PANNING8, PANNING[param & 7]);
		else if(pan !== 0x80) m.setEffect(D.CMD_PANNING8, pan < 0x80 ? pan + 0x80 : 0xFF - pan);
		else m.command = D.CMD_NONE;
		break;
	}
	case 0x32: // 32 xxx Unset Sample Repeat
		m.setEffect(D.CMD_NONE, 0);
		if(m.note === D.NOTE_NONE) m.note = D.NOTE_KEYOFF;
		else m.command = D.CMD_KEYOFF;
		break;
	default: // Includes 31 xxx Song Upcall
		m.command = D.CMD_NONE;
	}
}

export function loadDSym(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(17) || !file.magic('\x02\x01\x13\x13\x14\x12\x01\x0B')) return null;
	const version = file.u8(), numChannels = file.u8(), numOrders = file.u16(), numTracks = file.u16(), infoLen = file.u24();
	if(version > 1 || !numChannels || numChannels > 8 || numOrders > 4096 || numTracks > 4096 || !file.canRead(72)) return null;

	const snd = create(D.MOD_TYPE_MOD, numChannels);
	snd.m_SongFlags = D.SONG_IMPORTED | D.SONG_AMIGALIMITS;
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 64 : 192));

	/** Also contains a flag for unused samples. */
	const nameLengths = [0];
	snd.setNumSamples(63);
	for(let i = 1; i <= 63; i++) {
		nameLengths[i] = file.u8();
		if(!(nameLengths[i] & 0x80)) snd.Samples[i].nLength = file.u24() * 2;
	}
	snd.m_songName = spacePadded(file.str(Math.min(file.u8(), file.bytesLeft)));
	const allowedCommands = file.exact(8);

	let sequence = new FileReader(new Uint8Array(0));
	if(numOrders) {
		const chunk = readChunk(file, numOrders * numChannels * 2);
		if(!chunk) return null;
		sequence = new FileReader(chunk);
	}
	// For some reason, patterns are stored in 512K chunks. Chunks can be longer than announced, which moves all following tracks.
	const chunks: Uint8Array[] = [];
	for(let offset = 0; offset < numTracks; offset += 2000) {
		const chunk = readChunk(file, Math.min(numTracks - offset, 2000) * 256);
		if(!chunk) return null;
		chunks.push(chunk);
	}
	const tracks = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
	let trackPos = 0;
	for(const chunk of chunks) {
		tracks.set(chunk, trackPos);
		trackPos += chunk.length;
	}

	const m = new ModCommand(), cell = new ModCommand();
	for(let pat = 0; pat < numOrders; pat++) {
		snd.Order.orders.push(pat);
		const pattern = snd.insertPattern(pat, 64);
		for(let chn = 0; chn < numChannels; chn++) {
			const track = sequence.u16();
			if(track >= numTracks) continue;
			for(let row = 0; row < 64; row++) {
				const o = track * 256 + row * 4;
				const d0 = tracks[o], d1 = tracks[o + 1], d2 = tracks[o + 2], d3 = tracks[o + 3];
				pattern.get(row, chn, m);
				m.note = d0 & 0x3F ? (d0 & 0x3F) + 47 + D.NOTE_MIN : D.NOTE_NONE;
				m.instr = (d0 >> 6) | ((d1 & 0x0F) << 2);
				const command = (d1 >> 6) | ((d2 & 0x0F) << 2), param = (d2 >> 4) | (d3 << 4);
				if((allowedCommands[command >> 3] & (1 << (command & 7))) && (command || param)) {
					convertEffect(m, command, param);
					if(command === 0x2B) {
						for(let other = 0; other < numChannels; other++) {
							if(other === chn || pattern.get(row, other, cell).command !== D.CMD_NONE) continue;
							cell.setEffect(D.CMD_POSITIONJUMP, Math.min(pat, 255));
							pattern.set(row, other, cell);
						}
					}
				}
				pattern.set(row, chn, m);
			}
		}
	}

	for(let i = 1; i <= 63; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(Math.min(nameLengths[i] & 0x3F, file.bytesLeft))).slice(0, D.MAX_SAMPLENAME - 1);
		if(nameLengths[i] & 0x80) continue;
		smp.nSustainStart = file.u24() * 2;
		const loopLength = file.u24() * 2;
		if(loopLength > 2) {
			smp.nSustainEnd = smp.nSustainStart + loopLength;
			smp.setFlag(D.CHN_SUSTAINLOOP);
		}
		smp.nVolume = Math.min(file.u8(), 64) * 4;
		smp.nFineTune = MOD2XMFineTune(file.u8());
		smp.set16BitCuePoints();
		if(!smp.nLength) continue;

		const packingType = file.u8();
		let unpacked: Uint8Array | null;
		switch(packingType) {
		case 0: // Modified u-Law
			if(!file.canRead(smp.nLength)) return null;
			unpacked = file.bytes(smp.nLength).map(v => (v << 7) | ((~v & 0xFF) >> 1));
			readSample(smp, new FileReader(unpacked), { bits: 16, stereo: false, encoding: 'ulaw' });
			break;
		case 1: // 13-bit LZW applied to linear sample data differences
			unpacked = decompressLZW(file, smp.nLength);
			if(!unpacked) return null;
			readSample(smp, new FileReader(unpacked), { bits: 8, stereo: false, encoding: 'delta' });
			break;
		case 2: // 8-bit signed
		case 3: // 16-bit signed
			readSample(smp, file, { bits: packingType === 2 ? 8 : 16, stereo: false, encoding: 'signed' });
			break;
		case 4: // Sigma-Delta compression applied to linear sample differences
		case 5: // Sigma-Delta compression applied to logarithmic sample differences
			unpacked = decompressSigmaDelta(file, smp.nLength);
			if(!unpacked) return null;
			if(packingType === 5) unpacked = unpacked.map(v => (v & 0x80 ? v ^ 0x7F : v));
			readSample(smp, new FileReader(unpacked), packingType === 5 ? { bits: 16, stereo: false, encoding: 'ulaw' } : { bits: 8, stereo: false, encoding: 'unsigned' });
			break;
		default:
			return null;
		}
	}

	if(infoLen > 0) {
		const info = readChunk(file, infoLen);
		if(!info) return null;
		snd.m_songMessage = readMessage(new FileReader(info), infoLen, 'lf');
	}
	snd.formatName = `Digital Symphony v${version}`;
	snd.formatType = 'dsym'; // RISC OS doesn't use file extensions but this is a common abbreviation used for this tracker
	snd.trackerName = 'Digital Symphony';
	snd.charset = 'risc_os';
	return snd;
}
