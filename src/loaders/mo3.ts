// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mo3.cpp.

import { decodeText } from '../charset.ts';
import { parseMPEGFrame } from '../codecs/mp3.ts';
import { VorbisDecoder } from '../codecs/vorbis.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { MixPluginSlot } from '../mixplugin.ts';
import { isNote, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { AutoVibratoIT2XM, ImpulseTrackerPortaVolCmd } from '../tables.ts';
import { clamp, FileReader, hex, saturateRoundUint32, spacePadded, toInt8 } from '../util.ts';
import { loadExtendedInstrumentProperties, loadExtendedSongProperties, readMixPluginChunk, readName } from './extensions.ts';
import { readMP3Waveform, readVorbisWaveform } from './lossy.ts';
import { loadMPTMProperties } from './mptm.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';
import { openMPTVersion } from './versions.ts';

const HEADER_SIZE = 422, INSTRUMENT_SIZE = 826, SAMPLE_SIZE = 41;

const LINEAR_SLIDES = 0x01, IS_S3M = 0x02, S3M_FAST_SLIDES = 0x04, IS_MTM = 0x08, S3M_AMIGA_LIMITS = 0x10, IS_MOD = 0x80, IS_IT = 0x100,
	INSTRUMENT_MODE = 0x200, IT_COMPAT_GXX = 0x400, IT_OLD_FX = 0x800, MODPLUG_MODE = 0x10000, MOD_VBLANK = 0x80000,
	HAS_PLUGINS = 0x100000, EXT_FILTER_RANGE = 0x200000;

const SMP_16BIT = 0x01, SMP_LOOP = 0x10, SMP_PINGPONG_LOOP = 0x20, SMP_SUSTAIN = 0x100, SMP_SUSTAIN_PINGPONG = 0x200, SMP_STEREO = 0x400,
	COMPRESSION_MPEG = 0x1000, COMPRESSION_DELTA = 0x2000, COMPRESSION_OGG = 0x3000, COMPRESSION_PREDICTION = 0x4000,
	/** Ogg sample that shares its Vorbis headers with another sample */
	COMPRESSION_SHARED_OGG = 0x7000,
	COMPRESSION_OPL = 0x8000, COMPRESSION_MASK = 0xF000;

/** The pattern commands that are translated without any special treatment */
const EFFECTS: readonly number[] = [
	0, 0, 0, D.CMD_ARPEGGIO, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO, D.CMD_VIBRATO,
	D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO, D.CMD_PANNING8, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_POSITIONJUMP, D.CMD_VOLUME,
	D.CMD_PATTERNBREAK, D.CMD_MODCMDEX, D.CMD_TEMPO, D.CMD_TREMOR, 0, 0, D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE,
	D.CMD_KEYOFF, D.CMD_SETENVPOSITION, D.CMD_PANNINGSLIDE, 0, D.CMD_RETRIG, D.CMD_XFINEPORTAUPDOWN, D.CMD_XFINEPORTAUPDOWN, 0,
	0, D.CMD_SPEED, D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTODOWN, D.CMD_PORTAMENTOUP, D.CMD_TREMOR, D.CMD_RETRIG, D.CMD_FINEVIBRATO,
	D.CMD_CHANNELVOLUME, D.CMD_CHANNELVOLSLIDE, D.CMD_PANNINGSLIDE, D.CMD_S3MCMDEX, D.CMD_TEMPO, D.CMD_GLOBALVOLSLIDE, D.CMD_PANBRELLO, D.CMD_MIDI,
	0, 0, 0, D.CMD_DUMMY, 0, D.CMD_XPARAM, D.CMD_SMOOTHMIDI, D.CMD_DELAYCUT, D.CMD_FINETUNE, D.CMD_FINETUNE_SMOOTH,
];

/** Reads the control bits, which are interleaved with other data: A new control byte is taken from the stream as soon as all bits are used up. */
class BitStream {
	readonly file: FileReader;
	private data = 0;

	constructor(file: FileReader) {
		this.file = file;
	}
	/** Returns -1 at the end of the stream. */
	bit(): number {
		this.data <<= 1;
		let carry = this.data >> 8;
		this.data &= 0xFF;
		if(this.data === 0) {
			if(!this.file.canRead(1)) return -1;
			this.data = (this.file.u8() << 1) | 1;
			carry = this.data >> 8;
			this.data &= 0xFF;
		}
		return carry;
	}
	/** Appends bits to a number. Each group of bits is followed by a bit that tells if there is another one. */
	number(value: number, groupSize = 1): number {
		for(;;) {
			for(let i = 0; i < groupSize; i++) {
				const bit = this.bit();
				if(bit < 0) return value;
				value = (value << 1) | bit;
			}
			if(this.bit() <= 0) return value;
		}
	}
	/** Appends a fixed number of bits to a number. */
	bits(value: number, count: number): number {
		while(count-- > 0) {
			const bit = this.bit();
			if(bit < 0) break;
			value = (value << 1) | bit;
		}
		return value;
	}
}

/**
 * Unpacks the music data. A control bit of 0 is followed by a literal, 1 by a match. The distance of a match may be that of the previous one,
 * or its upper bits come from the control stream and the lower eight from the data stream.
 */
function unpackMusic(file: FileReader, size: number): { data: Uint8Array; complete: boolean } {
	let out = new Uint8Array(Math.min(size, 0x100000)), pos = 1, offset = 0;
	const reserve = (end: number): void => {
		if(end <= out.length) return;
		const grown = new Uint8Array(Math.min(size, Math.max(end, out.length * 2)));
		grown.set(out);
		out = grown;
	};
	// First byte is always read verbatim
	out[0] = file.u8();
	const stream = new BitStream(file);
	while(pos < size) {
		const control = stream.bit();
		if(control < 0) break;
		if(!control) {
			if(!file.canRead(1)) break;
			reserve(pos + 1);
			out[pos++] = file.u8();
			continue;
		}
		let lengthAdjust = 0;
		const high = stream.number(1) - 3;
		if(high >= 0) {
			if(!file.canRead(1)) break;
			offset = ~((high << 8) | file.u8());
			lengthAdjust = offset < -32000 ? 3 : offset < -1280 ? 2 : 1;
		}
		if(offset >= 0 || pos + offset < 0) break;
		// The length is stored in two bits or, if they are not sufficient, with a variable size.
		const upper = stream.bit();
		if(upper < 0) break;
		const lower = stream.bit();
		if(lower < 0) break;
		let length = (upper << 1) | lower;
		if(length === 0) length = (stream.number(1) + 2) | 0;
		length += lengthAdjust;
		if(length <= 0 || size - pos < length) break;
		reserve(pos + length);
		for(const end = pos + length; pos < end; pos++) out[pos] = out[pos + offset];
	}
	return { data: out.subarray(0, pos), complete: pos === size };
}

/**
 * Unpacks a losslessly compressed sample. The number of bits of a delta value adapts to the previous ones.
 * With prediction, the deltas are relative to a value that is extrapolated from the previous two sample points.
 */
function unpackDelta(file: FileReader, smp: ModSample, prediction: boolean): void {
	const stream = new BitStream(file), out = smp.data!, numChannels = smp.numChannels, is16Bit = smp.is16Bit;
	const mask = is16Bit ? 0xFFFF : 0xFF, unusedBits = is16Bit ? 16 : 24, highestBit = is16Bit ? 15 : 7, limit = is16Bit ? 0x8000 : 0x80;
	let numBits = is16Bit ? 8 : 4, previous = 0, next = 0;
	for(let chn = 0; chn < numChannels; chn++) {
		for(let i = smp.start + chn, end = i + smp.nLength * numChannels; i < end; i += numChannels) {
			let value = stream.bits(stream.number(0, is16Bit && numBits < 5 ? 2 : 1), numBits) & mask;
			const usedBits = value >= 4 ? Math.min(31 - Math.clz32(value), highestBit) : 1;
			numBits = (numBits + usedBits) >> 1;
			// The lowest bit is the sign of the delta value: 1 = positive
			value = value & 1 ? value >> 1 : ~(value >> 1);
			const delta = (value << unusedBits) >> unusedBits;
			const point = ((delta + next) << unusedBits) >> unusedBits;
			out[i] = point;
			next = prediction ? clamp(point * 2 + (delta >> 1) - previous, -limit, limit - 1) : point;
			previous = point;
		}
	}
}

function readEnvelope(file: FileReader, env: InstrumentEnvelope, shift: number, isXM: boolean): void {
	const [flags, numNodes, sustainStart, sustainEnd, loopStart, loopEnd] = file.bytes(6);
	if(flags & 0x01) env.setFlag(D.ENV_ENABLED);
	if(flags & 0x02) env.setFlag(D.ENV_SUSTAIN);
	if(flags & 0x04) env.setFlag(D.ENV_LOOP);
	if(flags & 0x10) env.setFlag(D.ENV_FILTER);
	if(flags & 0x20) env.setFlag(D.ENV_CARRY);
	env.nSustainStart = sustainStart;
	env.nSustainEnd = isXM ? sustainStart : sustainEnd;
	env.nLoopStart = loopStart;
	env.nLoopEnd = loopEnd;
	for(let i = 0; i < 25; i++) {
		let tick = file.u16();
		const value = clamp(file.i16() >> shift, 0, 64);
		if(i >= numNodes) continue;
		if(i > 0 && tick < env.nodes[i - 1].tick) tick = (env.nodes[i - 1].tick + 1) & 0xFFFF;
		env.nodes.push({ tick, value });
	}
}

/** Returns the auto-vibrato settings (type, sweep, depth and rate) of all samples of an XM instrument. */
function readInstrument(file: FileReader, ins: ModInstrument, type: number): Uint8Array {
	const isXM = type === D.MOD_TYPE_XM;
	const flags = file.u32();
	for(let i = 0; i < 120; i++) {
		const note = file.u16(), smp = file.u16();
		if(!isXM) {
			ins.NoteMap[i] = note + D.NOTE_MIN;
			ins.Keyboard[i] = smp + 1;
		} else if(i < 96) {
			ins.Keyboard[i + 12] = smp + 1;
		}
	}
	readEnvelope(file, ins.VolEnv, 0, isXM);
	readEnvelope(file, ins.PanEnv, 0, isXM);
	readEnvelope(file, ins.PitchEnv, 5, isXM);
	const vibrato = file.bytes(4);
	ins.nFadeOut = file.u16();
	const [midiChannel, midiBank, midiPatch, midiBend, globalVol] = file.bytes(5), panning = file.u16();
	const [nna, pps, ppc, dct, dna] = file.bytes(5), volSwing = file.u16(), panSwing = file.u16();

	if(midiChannel >= 128) {
		// Plugin
		ins.nMixPlug = midiChannel - 127;
	} else if(midiChannel < 17 && (midiChannel > 0 || (flags & 1))) {
		// Channel 0 is only recognized if MIDI playback is enabled. MO3 versions prior to 2.4.1 store it in the same way as "no channel" for IT.
		ins.nMidiChannel = midiChannel + 1;
	}
	if(ins.nMidiChannel !== 0) {
		if(isXM) {
			ins.nMidiProgram = (midiPatch + 1) & 0xFF;
		} else {
			if(midiBank < 128) ins.wMidiBank = midiBank + 1;
			if(midiPatch < 128) ins.nMidiProgram = midiPatch + 1;
		}
		ins.midiPWD = toInt8(midiBend);
	}
	if(type === D.MOD_TYPE_IT) ins.nGlobalVol = Math.min(globalVol, 128) >> 1;
	if(panning <= 256) {
		ins.nPan = panning;
		ins.dwFlags |= D.INS_SETPANNING;
	}
	ins.nNNA = nna;
	ins.nPPS = toInt8(pps);
	ins.nPPC = ppc;
	ins.nDCT = dct;
	ins.nDNA = dna;
	ins.nVolSwing = Math.min(volSwing, 100);
	ins.nPanSwing = Math.min(panSwing, 256) >> 2;
	ins.nIFC = file.u8();
	ins.nIFR = file.u8();
	return vibrato;
}

interface SampleInfo {
	length: number;
	flags: number;
	/** 0: not compressed, negative: relative index of a sample with the same waveform */
	compressedSize: number;
	/** MP3: number of decoded bytes to be ignored. Ogg: size of the shared headers */
	encoderDelay: number;
	/** Relative index of the sample that contains the Vorbis headers */
	sharedHeader: number;
	chunk: FileReader | null;
}

function readSampleHeader(file: FileReader, smp: ModSample, type: number, frequencyIsHertz: boolean): SampleInfo {
	// Frequency in S3M and IT, finetune (0...255) in MOD, MTM and XM
	const freqFinetune = file.u32(), transpose = file.i8(), volume = file.u8(), panning = file.u16();
	const length = file.u32(), loopStart = file.u32(), loopEnd = file.u32(), flags = file.u16();
	const vibType = file.u8(), vibSweep = file.u8(), vibDepth = file.u8(), vibRate = file.u8(), globalVol = file.u8();
	const sustainStart = file.u32(), sustainEnd = file.u32(), compressedSize = file.i32(), encoderDelay = file.u16();
	smp.setDefaultCuePoints();
	if(type & (D.MOD_TYPE_IT | D.MOD_TYPE_S3M)) {
		smp.nC5Speed = frequencyIsHertz ? freqFinetune : saturateRoundUint32(8363 * Math.pow(2, ((freqFinetune + 1408) | 0) / 1536));
	} else {
		smp.nFineTune = toInt8(type === D.MOD_TYPE_MTM ? freqFinetune : freqFinetune - 128);
		smp.RelativeTone = transpose;
	}
	smp.nVolume = Math.min(volume, 64) * 4;
	if(panning <= 256) {
		smp.nPan = panning;
		smp.setFlag(D.CHN_PANNING);
	}
	smp.nLength = length;
	smp.nLoopStart = loopStart;
	smp.nLoopEnd = loopEnd;
	if(flags & SMP_LOOP) smp.setFlag(D.CHN_LOOP);
	if(flags & SMP_PINGPONG_LOOP) smp.setFlag(D.CHN_PINGPONGLOOP);
	if(flags & SMP_SUSTAIN) smp.setFlag(D.CHN_SUSTAINLOOP);
	if(flags & SMP_SUSTAIN_PINGPONG) smp.setFlag(D.CHN_PINGPONGSUSTAIN);
	smp.nVibType = AutoVibratoIT2XM[vibType & 7];
	smp.nVibSweep = vibSweep;
	smp.nVibDepth = vibDepth;
	smp.nVibRate = vibRate;
	if(type === D.MOD_TYPE_IT) smp.nGlobalVol = Math.min(globalVol, 64);
	smp.nSustainStart = sustainStart;
	smp.nSustainEnd = sustainEnd;
	return { length, flags, compressedSize, encoderDelay, sharedHeader: 0, chunk: null };
}

function convertCommand(m: ModCommand, type: number, command: number, param: number, noteOffset: number): void {
	const isIT = type === D.MOD_TYPE_IT, isXM = type === D.MOD_TYPE_XM, isVolumeFree = m.volcmd === D.VOLCMD_NONE;
	switch(command) {
	case 0x01:
		m.note = param < 120 ? param + noteOffset : param === 0xFF ? D.NOTE_KEYOFF : param === 0xFE ? D.NOTE_NOTECUT : D.NOTE_FADE;
		break;
	case 0x02:
		m.instr = param + 1;
		break;
	case 0x06: {
		// Tone portamento
		const volParam = !isVolumeFree ? -1 : isXM && !(param & 0x0F) ? param >> 4 : isIT ? ImpulseTrackerPortaVolCmd.subarray(0, 10).indexOf(param) : -1;
		if(volParam >= 0) m.setVolume(D.VOLCMD_TONEPORTAMENTO, volParam);
		else m.setEffect(D.CMD_TONEPORTAMENTO, param);
		break;
	}
	case 0x07:
		// Vibrato
		if(isVolumeFree && param < 10 && isIT) m.setVolume(D.VOLCMD_VIBRATODEPTH, param);
		else m.setEffect(D.CMD_VIBRATO, param);
		break;
	case 0x0B:
		// Panning
		if(isVolumeFree && isIT && param === 0xFF) m.setVolume(D.VOLCMD_PANNING, 64);
		else if(isVolumeFree && ((isIT && !(param & 0x03)) || (isXM && !(param & 0x0F)))) m.setVolume(D.VOLCMD_PANNING, param >> 2);
		else m.setEffect(D.CMD_PANNING8, param);
		break;
	case 0x0F:
		// Volume
		if(type !== D.MOD_TYPE_MOD && isVolumeFree && param <= 64) m.setVolume(D.VOLCMD_VOLUME, param);
		else m.setEffect(D.CMD_VOLUME, param);
		break;
	case 0x10:
		// Pattern break, BCD-encoded in all formats except for IT
		m.setEffect(D.CMD_PATTERNBREAK, isIT ? param : (param >> 4) * 10 + (param & 0x0F));
		break;
	case 0x12:
		// Combined tempo / speed command
		m.setEffect(param < 0x20 ? D.CMD_SPEED : D.CMD_TEMPO, param);
		break;
	case 0x14:
	case 0x15:
		// XM volume column volume slides
		if(param & 0xF0) m.setVolume(command === 0x14 ? D.VOLCMD_VOLSLIDEUP : D.VOLCMD_FINEVOLUP, param >> 4);
		else m.setVolume(command === 0x14 ? D.VOLCMD_VOLSLIDEDOWN : D.VOLCMD_FINEVOLDOWN, param);
		break;
	case 0x1B:
		// XM volume column panning slides
		if(param & 0xF0) m.setVolume(D.VOLCMD_PANSLIDERIGHT, param >> 4);
		else m.setVolume(D.VOLCMD_PANSLIDELEFT, param);
		break;
	case 0x1D:
	case 0x1E:
		// XM extra fine portamento up / down
		m.setEffect(D.CMD_XFINEPORTAUPDOWN, (command === 0x1D ? 0x10 : 0x20) | param);
		break;
	case 0x1F:
	case 0x20:
		// XM volume column vibrato
		m.setVolume(command === 0x1F ? D.VOLCMD_VIBRATOSPEED : D.VOLCMD_VIBRATODEPTH, param);
		break;
	case 0x22:
		// IT / S3M volume slide. The combined commands Kxx and Lxx are stored as a vibrato or tone portamento command followed by a volume slide.
		m.setEffect(m.command === D.CMD_TONEPORTAMENTO ? D.CMD_TONEPORTAVOL : m.command === D.CMD_VIBRATO ? D.CMD_VIBRATOVOL : D.CMD_VOLUMESLIDE, param);
		break;
	case 0x30:
		// IT volume column volume slides
		m.vol = param % 10;
		if(param < 40) m.volcmd = [D.VOLCMD_FINEVOLUP, D.VOLCMD_FINEVOLDOWN, D.VOLCMD_VOLSLIDEUP, D.VOLCMD_VOLSLIDEDOWN][Math.trunc(param / 10)];
		break;
	case 0x31:
	case 0x32:
		// IT volume column portamento
		m.setVolume(command === 0x31 ? D.VOLCMD_PORTADOWN : D.VOLCMD_PORTAUP, param);
		break;
	case 0x34:
		// Any unrecognized IT volume command
		if(param >= 223 && param <= 232) m.setVolume(D.VOLCMD_OFFSET, param - 223);
		break;
	default:
		if(command < EFFECTS.length) m.setEffect(EFFECTS[command], param);
		break;
	}
}

/** Patterns consist of tracks, which are shared if they are identical. Returns false if a track is too long. */
function readPatterns(file: FileReader, snd: SoundFile, numPatterns: number, numTracks: number): boolean {
	const type = snd.m_nType, numChannels = snd.GetNumChannels();
	const assignment = file.chunk(numPatterns * numChannels * 2), lengths = file.chunk(numPatterns * 2);
	const tracks: FileReader[] = [];
	for(let i = 0; i < numTracks; i++) {
		const length = file.u32();
		// A pattern can be at most 65535 rows long, one row can contain at most 15 events (with the status bytes, that 31 bytes per row).
		// Leaving some margin for error, that gives us an upper limit of 2MB per track.
		if(length >= 0x200000) return false;
		tracks.push(file.chunk(length));
	}

	const noteOffset = D.NOTE_MIN + (type === D.MOD_TYPE_MTM ? 13 : type !== D.MOD_TYPE_IT ? 12 : 0);
	let onlyAmigaNotes = true;
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const numRows = lengths.u16();
		if(pat >= D.MAX_PATTERNS || !numRows || numRows > D.MAX_PATTERN_ROWS) continue;
		const pattern = snd.insertPattern(pat, numRows);
		for(let chn = 0; chn < numChannels; chn++) {
			const track = tracks[assignment.u16()];
			if(!track) continue;
			track.seek(0);
			for(let row = 0; row < numRows;) {
				// Number of commands and how often the row is repeated
				const b = track.u8();
				if(!b) break;
				m.clear();
				for(let i = b & 0x0F; i > 0; i--) {
					const isComplete = track.canRead(2), command = isComplete ? track.u8() : 0, param = isComplete ? track.u8() : 0;
					convertCommand(m, type, command, param, noteOffset);
					if(command === 0x01 && isNote(m.note) && (m.note < D.NOTE_MIDDLEC - 12 || m.note >= D.NOTE_MIDDLEC + 24)) onlyAmigaNotes = false;
				}
				for(const end = Math.min(row + (b >> 4), numRows); row < end; row++) pattern.set(row, chn, m);
			}
		}
	}
	if(type === D.MOD_TYPE_MOD && numChannels === 4 && onlyAmigaNotes) snd.m_SongFlags |= D.SONG_AMIGALIMITS | D.SONG_ISAMIGA;
	return true;
}

function readCompressedSample(snd: SoundFile, index: number, infos: readonly SampleInfo[]): void {
	const smp = snd.Samples[index], info = infos[index], chunk = info.chunk;
	const source = index + info.compressedSize;
	if(info.compressedSize < 0 && source > 0) {
		smp.copyWaveform(snd.Samples[source]);
		return;
	}
	// Not a compressed sample?
	if(!info.length || !chunk) return;
	if(info.flags & SMP_16BIT) smp.setFlag(D.CHN_16BIT);
	if(info.flags & SMP_STEREO) smp.setFlag(D.CHN_STEREO);

	const compression = info.flags & COMPRESSION_MASK;
	switch(compression) {
	case COMPRESSION_DELTA:
	case COMPRESSION_PREDICTION:
		// In the best case, MO3 compression represents each sample point as two bits.
		// As a result, if we have a file length of n, we know that the sample can be at most n*4 sample points long.
		smp.nLength = Math.min(smp.nLength, chunk.length * (4 / smp.numChannels));
		if(smp.allocate()) unpackDelta(chunk, smp, compression === COMPRESSION_PREDICTION);
		break;

	case COMPRESSION_OGG:
	case COMPRESSION_SHARED_OGG: {
		let decoder: VorbisDecoder | null;
		const headerIndex = index + info.sharedHeader;
		if(headerIndex !== index && headerIndex > 0 && headerIndex <= snd.m_nSamples && info.encoderDelay > 0) {
			const header = infos[headerIndex].chunk;
			if(!header || header.length < info.encoderDelay) return;
			// The bitstream serial number is different, but this does not matter for the decoder.
			decoder = VorbisDecoder.open(header.data.subarray(0, info.encoderDelay));
			header.seek(decoder?.position ?? 0);
			decoder?.setData(chunk.data.subarray(chunk.position));
		} else {
			decoder = VorbisDecoder.open(chunk.data);
		}
		if(decoder) readVorbisWaveform(smp, decoder);
		break;
	}

	case COMPRESSION_MPEG: {
		// Old MO3 encoders didn't remove LAME info frames. This is unfortunate since the encoder delay specified in the sample header
		// does not take the gapless information from the LAME info frame into account. So we just play safe and remove such frames.
		let data = chunk.data, encoderDelay = info.encoderDelay;
		const frame = parseMPEGFrame(data.subarray(chunk.position));
		if(frame?.isLAME && encoderDelay >= frame.numSamples * 2) {
			// The info frame does not produce any output, but still counts towards the encoder delay.
			encoderDelay -= frame.numSamples * 2;
			data = data.subarray(frame.frameSize);
		}
		if(!readMP3Waveform(smp, data)) break;
		const wave = smp.data!, frameSize = smp.numChannels * 2, size = smp.nLength * frameSize;
		if(encoderDelay > 0 && encoderDelay < size) {
			new Uint8Array(wave.buffer, wave.byteOffset + smp.start * 2, size).copyWithin(0, encoderDelay);
			smp.nLength -= Math.floor(encoderDelay / frameSize);
		}
		smp.nLength = Math.min(smp.nLength, info.length);
		break;
	}

	case COMPRESSION_OPL:
		if(chunk.canRead(12)) smp.SetAdlib(true, chunk.bytes(12));
		break;
	}
}

export function loadMO3(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(8) || !file.magic('MO3')) return null;
	const version = file.u8(), musicSize = file.u32();
	// Due to the LZ algorithm's unbounded back window, we could reach gigantic sizes with just a few dozen bytes.
	// 512 MB of music data (not samples) is chosen as a safeguard that is probably (hopefully) *way* beyond anything a real-world module will ever reach.
	if(musicSize <= HEADER_SIZE || musicSize >= 0x20000000 || version > 5) return null;
	let compressedSize = 0;
	if(version >= 5) {
		// Size of compressed music chunk
		compressedSize = file.u32();
		if(!file.canRead(compressedSize)) return null;
	}
	const unpacked = unpackMusic(file, musicSize), music = new FileReader(unpacked.data);

	const songName = music.cstr(), songMessage = music.cstr();
	if(!music.canRead(HEADER_SIZE)) return null;
	const numChannels = music.u8(), numOrders = music.u16(), restartPos = music.u16(), numPatterns = music.u16(), numTracks = music.u16(),
		numInstruments = music.u16(), numSamples = music.u16(), speed = music.u8(), tempo = music.u8(), flags = music.u32(),
		globalVol = music.u8();
	music.skip(1); // Pan separation
	const sampleVolume = music.i8(), channelVolume = music.bytes(64), channelPan = music.bytes(64), sfxMacros = music.bytes(16), fixedMacros = music.bytes(256);
	if(numChannels === 0 || numChannels > D.MAX_BASECHANNELS || restartPos > numOrders || numInstruments >= D.MAX_INSTRUMENTS || numSamples >= D.MAX_SAMPLES) return null;

	const type = flags & IS_IT ? D.MOD_TYPE_IT : flags & IS_S3M ? D.MOD_TYPE_S3M : flags & IS_MOD ? D.MOD_TYPE_MOD : flags & IS_MTM ? D.MOD_TYPE_MTM : D.MOD_TYPE_XM;
	const isIT = type === D.MOD_TYPE_IT, isS3M = type === D.MOD_TYPE_S3M, isMOD = type === D.MOD_TYPE_MOD, isXM = type === D.MOD_TYPE_XM;
	const snd = create(type, numChannels), behaviour = snd.m_playBehaviour;
	snd.m_songName = songName;
	snd.m_songMessage = songMessage.replace(/\r/g, '\n');
	snd.Order.restartPos = restartPos;
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(tempo);
	snd.m_nInstruments = numInstruments;

	snd.m_SongFlags |= D.SONG_IMPORTED;
	if(flags & LINEAR_SLIDES) snd.m_SongFlags |= D.SONG_LINEARSLIDES;
	if((flags & S3M_AMIGA_LIMITS) && isS3M) snd.m_SongFlags |= D.SONG_AMIGALIMITS;
	if((flags & S3M_FAST_SLIDES) && isS3M) snd.m_SongFlags |= D.SONG_FASTVOLSLIDES;
	if(!(flags & IT_OLD_FX) && isIT) snd.m_SongFlags |= D.SONG_ITOLDEFFECTS;
	if(!(flags & IT_COMPAT_GXX) && isIT) snd.m_SongFlags |= D.SONG_ITCOMPATGXX;
	if(flags & EXT_FILTER_RANGE) snd.m_SongFlags |= D.SONG_EXFILTERRANGE;
	if(isMOD) snd.m_SongFlags |= D.SONG_FORMAT_NO_VOLCOL;
	if(flags & MOD_VBLANK) behaviour[D.kMODVBlankTiming] = 1;

	if(isIT) snd.m_nDefaultGlobalVolume = Math.min(globalVol, 128) * 2;
	else if(isS3M) snd.m_nDefaultGlobalVolume = Math.min(globalVol, 64) * 4;
	snd.m_nSamplePreAmp = sampleVolume < 0 ? (sampleVolume + 52) >>> 0 : Math.trunc(Math.exp(sampleVolume * 3.1 / 20)) + 51;

	// Header only has room for 64 channels, like in IT
	for(let i = 0; i < Math.min(numChannels, 64); i++) {
		const chn = snd.ChnSettings[i];
		if(isIT) chn.nVolume = Math.min(channelVolume[i], 64);
		if(isXM) continue;
		if(channelPan[i] === 127) chn.dwFlags = D.CHN_SURROUND;
		else chn.nPan = channelPan[i] === 255 ? 256 : channelPan[i];
	}

	if(sfxMacros.some(v => v) || fixedMacros.some((v, i) => i & 1 && v)) {
		for(let i = 0; i < 16; i++) snd.m_MidiCfg.SFx[i] = sfxMacros[i] ? `F0F0${hex(sfxMacros[i] - 1, 2)}z` : '';
		for(let i = 0; i < 128; i++) {
			const value = fixedMacros[i * 2], controller = fixedMacros[i * 2 + 1];
			snd.m_MidiCfg.Zxx[i] = controller ? `F0F0${hex(controller - 1, 2)}${hex(value, 2)}` : '';
		}
	}

	if(music.canRead(numOrders)) {
		const orders = music.bytes(numOrders).subarray(0, D.MAX_ORDERS);
		if(isMOD || isXM) snd.Order.assignBytes(orders);
		else snd.Order.assignBytes(orders, 0xFF, 0xFE);
	}
	if(!readPatterns(music, snd, numPatterns, numTracks)) return null;

	const isSampleMode = !isXM && !(flags & INSTRUMENT_MODE);
	const vibratos: Uint8Array[] = [];
	for(let i = 1; i <= numInstruments; i++) {
		const name = music.cstr(), filename = version >= 5 ? music.cstr() : '';
		if(!music.canRead(INSTRUMENT_SIZE)) return null;
		const header = music.chunk(INSTRUMENT_SIZE);
		// Even in IT sample mode, instrument headers are still stored....
		if(isSampleMode) continue;
		const ins = (snd.Instruments[i] = new ModInstrument());
		ins.name = name.slice(0, 31);
		ins.filename = filename.slice(0, 31);
		vibratos[i] = readInstrument(header, ins, type);
	}
	if(isSampleMode) snd.m_nInstruments = 0;

	const infos: SampleInfo[] = [];
	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const name = music.cstr(), filename = version >= 5 ? music.cstr() : '';
		if(!music.canRead(SAMPLE_SIZE)) return null;
		const smp = (snd.Samples[i] = new ModSample());
		const info = (infos[i] = readSampleHeader(music, smp, type, version >= 5 || !(flags & LINEAR_SLIDES)));
		smp.name = name.slice(0, D.MAX_SAMPLENAME - 1);
		smp.filename = filename.slice(0, 21);
		if(version >= 5 && (info.flags & COMPRESSION_MASK) === COMPRESSION_SHARED_OGG) info.sharedHeader = music.i16();
	}

	if(isXM) {
		// Transfer XM instrument vibrato to samples
		for(let i = 1; i <= numInstruments; i++) {
			for(const index of snd.Instruments[i]!.Keyboard) {
				if(!index || index > numSamples) continue;
				const smp = snd.Samples[index];
				[smp.nVibType, smp.nVibSweep, smp.nVibDepth, smp.nVibRate] = vibratos[i];
			}
		}
	}

	/** Reads a chunk whose size is not allowed to exceed the size of the file according to its header. */
	const readChunk = (): FileReader | null => {
		const length = music.u32();
		return length >= musicSize || musicSize - length < music.position ? null : music.chunk(length);
	};
	if((flags & HAS_PLUGINS) && music.canRead(1)) {
		if(music.u8() & 1) {
			for(const chn of snd.ChnSettings) chn.nMixPlugin = music.u32() & 0xFF;
		}
		while(music.canRead(1)) {
			const slot = music.u8();
			if(!slot) break;
			const chunk = readChunk();
			if(!chunk) return null;
			if(slot > D.MAX_MIXPLUGINS) continue;
			while(snd.m_MixPlugins.length < slot) snd.m_MixPlugins.push(null);
			readMixPluginChunk(chunk, (snd.m_MixPlugins[slot - 1] ??= new MixPluginSlot()));
		}
	}

	let tracker = '', cwtv = 0, cmwt = 0;
	while(music.canRead(8)) {
		const id = music.str(4), chunk = readChunk();
		if(!chunk) return null;
		if(id === 'VERS') {
			// Tracker magic bytes (depending on format)
			if(snd.m_nType === D.MOD_TYPE_IT) {
				cwtv = chunk.u16();
				cmwt = chunk.u16();
			} else if(isS3M) {
				cwtv = chunk.u16();
			} else if(isXM) {
				tracker = decodeText(spacePadded(chunk.str(Math.min(32, chunk.length))), 'cp437');
			} else if(type === D.MOD_TYPE_MTM) {
				const mtmVersion = chunk.u8();
				tracker = `MultiTracker ${mtmVersion >> 4}.${mtmVersion & 0x0F}`;
			}
		} else if(id === 'PRHI') {
			snd.m_nDefaultRowsPerBeat = chunk.u8();
			snd.m_nDefaultRowsPerMeasure = chunk.u8();
		} else if(id === 'MIDI') {
			// Full MIDI config
			snd.m_MidiCfg.load(chunk.exact(4896));
		} else if(id === 'OMPT') {
			if(chunk.magic('PNAM')) {
				const names = chunk.chunk(chunk.u32()), count = Math.min((names.length >>> 5) & 0xFFFF, numPatterns);
				for(let i = 0; i < count; i++) {
					const name = readName(names, D.MAX_PATTERNNAME), pattern = snd.Patterns[i];
					if(pattern) pattern.name = name;
				}
			}
			if(chunk.magic('CNAM')) {
				const names = chunk.chunk(chunk.u32()), count = Math.min(Math.floor(names.length / D.MAX_CHANNELNAME) & 0xFFFF, numChannels);
				for(let i = 0; i < count; i++) snd.ChnSettings[i].szName = readName(names, D.MAX_CHANNELNAME);
			}
			loadExtendedInstrumentProperties(snd, chunk);
			loadExtendedSongProperties(snd, chunk, true);
			if(cwtv > 0x0889 && cwtv <= 0x08FF) {
				snd.m_nType = D.MOD_TYPE_MPT;
				loadMPTMProperties(chunk.data.subarray(chunk.position), snd, cwtv, 'utf-8');
			}
			if(snd.m_dwLastSavedWithVersion) tracker = `OpenMPT ${openMPTVersion(snd.m_dwLastSavedWithVersion)}`;
		}
	}

	if((snd.m_nType === D.MOD_TYPE_IT && cwtv >= 0x0100 && cwtv < 0x0214) || (isS3M && ((cwtv >= 0x3100 && cwtv < 0x3214) || (cwtv >= 0x1300 && cwtv < 0x1320)))) {
		// Ignore MIDI data in files made with IT older than version 2.14 and old ST3 versions.
		snd.m_MidiCfg.clearZxxMacros();
	}

	const savedWith = snd.m_dwLastSavedWithVersion;
	if(flags & MODPLUG_MODE) {
		// Apply some old ModPlug (mis-)behaviour
		if(!savedWith) {
			// These fixes are only applied when the OpenMPT version number is not known, as otherwise the song upgrade feature will take care of it.
			for(let i = 1; i <= snd.m_nInstruments; i++) {
				const ins = snd.Instruments[i];
				if(!ins) continue;
				// Fix pitch / filter envelope being shortened by one tick (for files before v1.20)
				ins.PitchEnv.convert(D.MOD_TYPE_XM, snd.m_nType);
				// Fix excessive pan swing range (for files before v1.26)
				ins.nPanSwing = (ins.nPanSwing + 3) >> 2;
			}
		}
		if(savedWith < 0x01180000) behaviour[D.kITOffset] = behaviour[D.kFT2ST3OffsetOutOfRange] = 0;
		if(savedWith < 0x01230000) behaviour[D.kFT2Periods] = 0;
		if(savedWith < 0x01260000) behaviour[D.kITInstrWithNoteOff] = 0;
	}

	snd.formatType = 'mo3';
	snd.formatName = `Un4seen MO3 v${version}`;
	snd.trackerName = tracker ? `MO3 v${version} (${tracker})` : `MO3 v${version}`;
	[snd.originalFormatType, snd.originalFormatName] = snd.m_nType === D.MOD_TYPE_MPT ? ['mptm', 'OpenMPT MPTM']
		: isIT ? ['it', cmwt ? `Impulse Tracker ${cmwt >> 8}.${hex(cmwt & 0xFF, 2).toLowerCase()}` : 'Impulse Tracker']
		: isS3M ? ['s3m', 'Scream Tracker 3'] : isMOD ? ['mod', 'Generic MOD'] : isXM ? ['xm', 'FastTracker 2'] : ['mtm', 'MultiTracker'];
	snd.charset = savedWith ? 'windows-1252' : isMOD ? 'amiga_no_c1' : 'cp437';

	if(version >= 5) {
		file.seek(12 + compressedSize);
	} else if(!unpacked.complete) {
		// As we don't know where the compressed data ends, we don't know where the sample data starts, either.
		return null;
	}
	for(let i = 1; i <= numSamples; i++) {
		const info = infos[i];
		if(!(info.flags & COMPRESSION_MASK) && info.compressedSize === 0) {
			readSample(snd.Samples[i], file, { bits: info.flags & SMP_16BIT ? 16 : 8, stereo: (info.flags & SMP_STEREO) !== 0, encoding: 'signed' });
		} else if(info.compressedSize > 0) {
			// We read compressed samples in a second pass because Ogg samples with shared headers may reference a later sample's header
			const chunk = file.chunk(info.compressedSize);
			if(chunk.length) info.chunk = chunk;
		}
	}
	for(let i = 1; i <= numSamples; i++) readCompressedSample(snd, i, infos);
	return snd;
}
