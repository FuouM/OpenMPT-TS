// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_symmod.cpp.

import { defaultPlayBehaviour } from '../behaviour.ts';
import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { interpolate } from '../mixer.ts';
import { MixPluginSlot, PluginRouting } from '../mixplugin.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, hex, idiv, muldivr, nullTerminated, roundHalfAway, saturateRoundUint32, toInt8, toInt16 } from '../util.ts';
import { readMessage } from './extensions.ts';
import { readAIFFSample, readIFFSample, readWAVSample } from './sampleformats.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const f32 = Math.fround;
const saturateRoundUint8 = (v: number): number => clamp(roundHalfAway(v), 0, 255);
const truncUint32 = (v: number): number => clamp(Math.trunc(v), 0, 0xFFFFFFFF);

const Chunk = {
	NumChannels: -1,
	TrackLength: -2,
	PatternSize: -3,
	NumInstruments: -4,
	EventSize: -5,
	Tempo: -6,
	ExternalSamples: -7,
	PositionList: -10,
	SampleFile: -11,
	EmptySample: -12,
	PatternEvents: -13,
	InstrumentList: -14,
	Sequences: -15,
	InfoText: -16,
	SamplePacked: -17,
	SamplePacked16: -18,
	InfoType: -19,
	InfoBinary: -20,
	InfoString: -21,

	SampleBoost: 10, // All samples will be normalized to this value
	StereoDetune: 11, // Note: Not affected by no-DSP flag in instrument!
	StereoPhase: 12,
} as const;

const Cmd = {
	KeyOn: 0,
	VolSlideUp: 1,
	VolSlideDown: 2,
	PitchSlideUp: 3,
	PitchSlideDown: 4,
	ReplayFrom: 5,
	FromAndPitch: 6,
	SetFromAdd: 7,
	FromAdd: 8,
	SetSpeed: 9,
	AddPitch: 10,
	AddVolume: 11,
	Tremolo: 12,
	Vibrato: 13,
	SampleVib: 14,
	PitchSlideTo: 15,
	Retrig: 16,
	Emphasis: 17,
	AddHalfTone: 18,
	CV: 19,
	CVAdd: 20,

	Filter: 23,
	DSPEcho: 24,
	DSPDelay: 25,
} as const;

/** Special values of the volume parameter */
const Vol = {
	Command: 200,
	StopSample: 254,
	ContSample: 253,
	KeyOff: 251,
	SpeedDown: 250,
	SpeedUp: 249,
	SetPitch: 248,
	PitchUp: 247,
	PitchDown: 246,
	PitchUp2: 245,
	PitchDown2: 244,
	PitchUp3: 243,
	PitchDown3: 242,
} as const;

interface SymEvent {
	command: number;
	note: number;
	/** Volume if <= 100, see {@link Vol} otherwise */
	param: number;
	inst: number;
}
const EMPTY_EVENT: SymEvent = { command: 0, note: 0, param: 0, inst: 0 };
const readEvent = (f: FileReader): SymEvent => ({ command: f.u8(), note: f.i8(), param: f.u8(), inst: f.u8() });

const isGlobalEvent = ({ command, param }: SymEvent): boolean =>
	command === Cmd.SetSpeed || command === Cmd.DSPEcho || command === Cmd.DSPDelay
	|| (command === Cmd.KeyOn && (param === Vol.SpeedUp || param === Vol.SpeedDown));

/** Header of virtual instruments, which mix or join other instruments, and transwave instruments, which blend between two sample loops. */
interface VirtualHeader {
	isTranswave: boolean;
	/** The header makes sense and the instrument can be rendered. */
	isSupported: boolean;
	numEvents: number;
}

function readVirtualHeader(f: FileReader): VirtualHeader | null {
	if(!f.magic('ViRT') || f.u8() !== 0) return null;
	f.skip(1);
	const version = f.u16be();
	f.skip(4); // Mix info (not 0 in all modules) and filler
	const [eos, numEvents, maxEvents, eventSize] = f.array(4, 'u16be');
	if(version > 1 || eos !== 0 || maxEvents !== 20) return null;
	const isTranswave = version === 1;
	return { isTranswave, isSupported: isTranswave ? numEvents === 2 && eventSize === 10 : numEvents <= 20 && eventSize === 4, numEvents };
}

/** Part of a sample that is used by a transwave instrument */
interface Transwave {
	sourceIns: number;
	loopStart: number;
	loopLen: number;
}

// Negative instrument types are silent.
const TYPE_LOOP = 4, TYPE_SUSTAIN = 8;
const CHANNEL_STEREO_L = 1, CHANNEL_STEREO_R = 2;

const PLAY_REVERSE = 1;
/** "Queue" virtual instrument: Samples are rendered one after another rather than simultaneously */
const AS_QUEUE = 2;
/** Invert sample phase */
const MIRROR_X = 4;
/** Use fine loop start / length values */
const NEW_LOOP_SYSTEM = 16;

/** Don't apply sequence / position transpose */
const NO_TRANSPOSE = 1;
const NO_DSP = 2;
/** Play a stereo instrument pair (or two copies of the same mono instrument) on consecutive channels */
const SYNC_PLAY = 4;

function readInstrument(f: FileReader) {
	const nameOrHeader = f.sub(0, 128), noteEvents = f.sub(20, 80), transwave = f.sub(20, 32);
	f.seek(128);
	const instr = {
		name: nullTerminated(nameOrHeader.str(128)),
		virt: readVirtualHeader(f.sub(0, 128)),
		noteEvents: Array.from({ length: 20 }, () => readEvent(noteEvents)),
		transwaves: Array.from({ length: 2 }, (): Transwave => {
			const sourceIns = transwave.u16be();
			transwave.skip(2); // Volume according to source label, but appears to be unused
			const [loopStart, loopLen] = transwave.array(3, 'u32be');
			return { sourceIns, loopStart, loopLen };
		}),
		type: f.i8(),
		loopStartHigh: f.u8(),
		loopLenHigh: f.u8(),
		/** For "sustain" instruments */
		numRepetitions: f.u8(),
		channel: f.u8(),
		dummy1: f.skip(1),
		/** 0...199 */
		volume: f.u8(),
		dummy2: f.skip(3),
		/** -128...127 ~= 2 semitones */
		finetune: f.i8(),
		transpose: f.i8(),
		sampleFlags: f.u8(),
		/** Negative: highpass, positive: lowpass */
		filter: f.i8(),
		instFlags: f.u8(),
		/** Affects sample tuning */
		downsample: f.u8(),
		dummy3: f.skip(6),
		loopStartFine: f.u16be(),
		loopLenFine: f.u16be(),
		dummy4: f.skip(6),
		/** Bit 0 = enable, bit 1 = highpass */
		filterFlags: f.u8(),
		/** Up to 4, but possibly only 1-2 are ever actually used */
		numFilterPoints: f.u8(),
		filterPoints: Array.from({ length: 4 }, () => ({ cutoff: f.u8(), resonance: f.u8() })),
		volFadeFlag: f.u8(),
		volFadeFrom: f.u8(),
		volFadeTo: f.u8(),
	};
	return instr;
}
type SymInstrument = ReturnType<typeof readInstrument>;

/** A valid instrument is either virtual or has a name. */
const isEmptyInstrument = (ins: SymInstrument): boolean => ins.name === '' || ins.type < 0;

const readSequence = (f: FileReader) => ({ start: f.u16be(), length: f.u16be(), loop: f.u16be(), info: f.i16be(), transpose: f.i16be() });

const readPosition = (f: FileReader) => ({
	dummy: f.skip(4), loopNum: f.u16be(), loopCount: f.u16be(), pattern: f.u16be(), start: f.u16be(), length: f.u16be(), speed: f.u16be(), transpose: f.i16be(),
});

/** Chunks can be compressed with a run-length encoding. */
function decodeChunk(file: FileReader): Uint8Array {
	const EMPTY = new Uint8Array(0);
	const packedLength = file.u32be();
	if(!file.canRead(packedLength)) {
		file.skip(file.bytesLeft);
		return EMPTY;
	}
	const chunk = file.chunk(packedLength);
	if(packedLength < 10 || !chunk.magic('PACK\xFF\xFF')) return chunk.data;

	// The best compression ratio can be achieved with type 1, where six bytes turn into up to 255*4 bytes, a ratio of 1:170.
	const data = new Uint8Array(Math.min(chunk.u32be(), (packedLength - 10) * 170));
	let offset = 0;
	while(chunk.bytesLeft) {
		const type = chunk.i8();
		if(type < 0 || type > 3) break;
		const len = type === 2 ? 2 : chunk.u8();
		const size = type === 1 || type === 2 ? len * 4 : len;
		if(size > data.length - offset) break;
		if(type === 0) {
			// Copy raw bytes
			if(!chunk.canRead(len)) break;
			data.set(chunk.bytes(len), offset);
		} else if(type !== 3) {
			// Copy a dword multiple times
			if(!chunk.canRead(4)) break;
			const dword = chunk.bytes(4);
			for(let i = 0; i < len; i++) data.set(dword, offset + i * 4);
		}
		offset += size;
	}
	return offset === data.length ? data : EMPTY;
}

function decodeArray<T>(file: FileReader, size: number, read: (f: FileReader) => T): T[] {
	const chunk = new FileReader(decodeChunk(file));
	return Array.from({ length: Math.floor(chunk.length / size) }, () => read(chunk.chunk(size)));
}

function decodeSample8(file: FileReader): Uint8Array {
	const data = decodeChunk(file).slice();
	for(let i = 1; i < data.length; i++) data[i] += data[i - 1];
	return data;
}

/** Blocks of 2048 sample points, with the LSBs being stored before the MSBs */
function decodeSample16(file: FileReader): Uint8Array {
	const data = decodeChunk(file).slice(), buf = new Uint8Array(4096);
	for(let offset = 0; offset + buf.length <= data.length; offset += buf.length) {
		let lastVal = 0;
		for(let i = 0; i < 4096; i++) {
			lastVal = (lastVal + data[offset + i]) & 0xFF;
			buf[i < 2048 ? i * 2 + 1 : (i - 2048) * 2] = lastVal;
		}
		data.set(buf, offset);
	}
	return data;
}

function readRawSample(data: Uint8Array): ModSample {
	const file = new FileReader(data), smp = new ModSample();
	const format: SampleFormat = { bits: 16, stereo: false, interleaved: true, encoding: 'signed', bigEndian: true };
	let nullSamples = 0;
	if(file.magic('MAESTRO')) {
		file.seek(12);
		format.stereo = file.u32be() === 0;
		file.seek(24);
	} else if(file.magic('16BT')) {
		file.seek(0);
		nullSamples = 2; // In Symphonie, the anti-click would take care of those...
	} else {
		format.bits = 8;
	}
	smp.nLength = Math.floor(file.bytesLeft / ((format.stereo ? 2 : 1) * (format.bits / 8)));
	readSample(smp, file, format);
	if(smp.HasSampleData()) smp.data!.fill(0, smp.start, smp.start + Math.min(nullSamples, smp.nLength));
	return smp;
}

/** Re-initializes a sample, but keeps its name and format. */
const resetSample = (smp: ModSample): void => {
	Object.assign(smp, new ModSample(D.MOD_TYPE_IT), { name: smp.name, uFlags: smp.uFlags & (D.CHN_16BIT | D.CHN_STEREO) });
};

const precomputeLoops = (snd: SoundFile, smp: ModSample): void => smp.precomputeLoops(!!snd.m_playBehaviour[D.kITPingPongMode]);

/** Splits a stereo sample: `right` is turned into its right half, and the left half is returned. */
function splitStereo(snd: SoundFile, right: ModSample): ModSample {
	const left = new ModSample(D.MOD_TYPE_IT);
	if(!right.HasSampleData()) return left;
	Object.assign(left, right, { cues: right.cues.slice(), name: '' });
	left.uFlags &= ~D.CHN_STEREO;
	left.allocate();
	const source = right.data!, start = right.start;
	for(let i = 0; i < right.nLength; i++) {
		left.data![start + i] = source[start + i * 2];
		source[start + i] = source[start + i * 2 + 1];
	}
	right.uFlags &= ~D.CHN_STEREO;
	precomputeLoops(snd, left);
	precomputeLoops(snd, right);
	return left;
}

/**
 * Renders a virtual instrument, which is a mix of other instruments. Returns false if this is not possible.
 * The target may also be one of the sources.
 */
function renderVirtual(snd: SoundFile, { virt, noteEvents, sampleFlags }: SymInstrument, target: ModSample, sampleBoost: number): boolean {
	const { numEvents } = virt!, events = noteEvents.slice(0, numEvents), asQueue = (sampleFlags & AS_QUEUE) !== 0;
	if(numEvents < 1 || events[0].inst >= snd.m_nSamples) return false;

	resetSample(target);
	target.uFlags = D.CHN_16BIT;
	const rateFactor = 1 / Math.max(snd.Samples[events[0].inst + 1].nC5Speed, 1);
	for(const { inst, note } of asQueue ? events : events.slice(0, 1)) {
		if(inst >= snd.m_nSamples || note < 0) continue;
		const source = snd.Samples[inst + 1];
		target.nLength = (target.nLength + saturateRoundUint32(source.nLength * Math.pow(2, (note - events[0].note) / -12) * source.nC5Speed * rateFactor)) >>> 0;
	}
	if(!target.allocate()) return false;

	interface Voice { data: Int8Array | Int16Array; start: number; length: number; position: bigint; increment: bigint; delay: number }
	const voices: Voice[] = [];
	const toDouble = (pos: bigint): number => Number(pos) / 2 ** 32;
	let lastSampleOffset = 0;
	for(const { inst, note, param } of events) {
		if(inst >= snd.m_nSamples || note < 0) continue;
		const finetune = param >= Vol.PitchDown3 && param <= Vol.PitchUp ? [-4, 4, -2, 2, -1, 1][param - Vol.PitchDown3] : 0;
		const source = snd.Samples[inst + 1];
		const increment = Math.pow(2, (note - events[0].note) / 12 + finetune / 96) * source.nC5Speed * rateFactor;
		if(increment <= 0) continue;
		const voice = { data: source.data!, start: source.start, length: source.nLength, position: 0n, increment: BigInt(Math.trunc(increment * 2 ** 32)), delay: 0 };
		if(asQueue) {
			// This determines when the queued sample will be played
			voice.delay = lastSampleOffset;
			lastSampleOffset = (lastSampleOffset + saturateRoundUint32(voice.length / toDouble(voice.increment))) >>> 0;
		}
		if(source.data) voices.push(voice);
	}
	// Avoid clipping the filters if the virtual sample is later also filtered (see e.g. 303 emulator.symmod)
	let volume = idiv(4096 * sampleBoost, 10000);
	if(!asQueue) volume = idiv(volume, numEvents);

	const mix = new Int32Array(D.MIXBUFFERSIZE), chunk = new Int32Array(D.MIXBUFFERSIZE), out = target.data!;
	for(let writeOffset = 0; writeOffset < target.nLength; writeOffset += mix.length) {
		const writeCount = Math.min(mix.length, target.nLength - writeOffset);
		mix.fill(0);
		for(let v = 0; v < voices.length; v++) {
			const voice = voices[v];
			// Should queued sample be played yet?
			if(voice.delay >= writeCount) {
				voice.delay -= writeCount;
				continue;
			}
			const count = Math.min(writeCount - voice.delay, saturateRoundUint32((voice.length - toDouble(voice.position)) / toDouble(voice.increment)));
			interpolate(chunk, count, D.SRCMODE_LINEAR, voice.data, voice.start, 1, voice.position, voice.increment);
			for(let i = 0; i < count; i++) mix[voice.delay + i] += Math.imul(chunk[i], volume);
			voice.position += voice.increment * BigInt(count);
			voice.delay = 0;
			if((voice.position >> 32n) >= BigInt(voice.length)) voices.splice(v--, 1);
		}
		for(let i = 0; i < writeCount; i++) out[target.start + writeOffset + i] = clamp((mix[i] + 2048) >> 12, -32768, 32767);
	}
	return true;
}

/** Renders a transwave instrument by morphing between two sample loops. */
function renderTranswave([trans1, trans2]: Transwave[], smp1: ModSample, smp2: ModSample, target: ModSample): boolean {
	resetSample(target);
	const convertLoop = (smp: ModSample, trans: Transwave): [start: number, length: number] => {
		const scale = smp.nLength / (100 << 16);
		const start = truncUint32(scale * Math.min(100 << 16, trans.loopStart)), length = truncUint32(scale * Math.min(100 << 16, trans.loopLen));
		return [start, Math.min(smp.nLength - start, length)];
	};
	const [start1, length1] = convertLoop(smp1, trans1), [start2, length2] = convertLoop(smp2, trans2);
	if(length1 < 1 || length1 > Math.floor(D.MAX_SAMPLE_LENGTH / (4 * 80))) return false;

	const cycleLength = length1 * 4, factor1 = length1 / cycleLength, factor2 = length2 / cycleLength;
	target.uFlags = D.CHN_16BIT;
	target.nLength = cycleLength * 80;
	if(!target.allocate()) return false;

	const read = (smp: ModSample, offset: number): number => {
		if(!smp.HasSampleData()) return 0;
		const pos = Math.floor(offset), fract = offset - pos, scale = smp.is16Bit ? 1 : 256;
		return smp.data![smp.start + pos] * scale * (1 - fract) + smp.data![smp.start + pos + 1] * scale * fract;
	};
	const ampFactor = 1 / target.nLength, out = target.data!;
	for(let i = 0; i < cycleLength; i++) {
		const v1 = read(smp1, start1 + i * factor1), v2 = read(smp2, start2 + i * factor2);
		for(let offset = i; offset < target.nLength; offset += cycleLength) {
			const amp = offset * ampFactor;
			out[target.start + offset] = clamp(roundHalfAway(v1 * (1 - amp) + v2 * amp), -32768, 32767);
		}
	}
	return true;
}

function getSampleLoop(ins: SymInstrument, smp: ModSample): [start: number, length: number] {
	if(ins.type !== TYPE_LOOP && ins.type !== TYPE_SUSTAIN) return [0, 0];
	const { nLength } = smp;
	let start = Math.min(ins.loopStartHigh, 100), length = Math.min(ins.loopLenHigh, 100);
	if(ins.sampleFlags & NEW_LOOP_SYSTEM) {
		const scale = nLength / (100 << 16);
		start = Math.min(nLength, truncUint32(((start << 16) + ins.loopStartFine) * scale));
		length = Math.min(nLength - start, truncUint32(((length << 16) + ins.loopLenFine) * scale));
	} else if(smp.HasSampleData()) {
		// The order of operations here may seem weird as it reduces precision, but it's taken directly from the original assembly source (UpdateRecalcLoop)
		start = idiv(start << 7, 100) * (nLength >>> 7);
		length = Math.min(nLength - start, idiv(length << 7, 100) * (nLength >>> 7));

		const data = smp.data!, first = smp.start + start, valueAtStart = data[first], threshold = smp.is16Bit ? 6 * 256 : 6;
		while(length && Math.abs(data[first + length] - valueAtStart) >= threshold) length--;
	}
	return [start, length];
}

/** All samples are mono at this point, as stereo samples were split. */
function convertInstrument(ins: SymInstrument, instr: ModInstrument, smp: ModSample, snd: SoundFile): void {
	if(!ins.virt) instr.name = ins.name.slice(0, D.MAX_INSTRUMENTNAME - 1);

	smp.uFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP | D.CHN_SUSTAINLOOP | D.CHN_PANNING); // Avoid these coming in from sample files

	const [loopStart, loopLen] = getSampleLoop(ins, smp);
	if(ins.type === TYPE_LOOP && loopLen > 0) {
		smp.uFlags |= D.CHN_LOOP;
		smp.nLoopStart = loopStart;
		smp.nLoopEnd = loopStart + loopLen;
	}

	// Symphonie actually compresses the sample data if the volume is above 100 (see end of function).
	// We spread the volume between sample and instrument global volume if it's below 100 for the best possible resolution.
	const { volume, filter } = ins;
	const effectiveVolume = volume > 0 && volume < 200 ? idiv(Math.min(volume, 100) * 128, 100) : 128;
	smp.nGlobalVol = Math.max(effectiveVolume, 64) >> 1;
	instr.nGlobalVol = Math.min(effectiveVolume, 64);

	// Tuning info (we'll let our own mixer take care of the downsampling instead of doing it at load time)
	smp.nC5Speed = 40460;
	smp.Transpose(-ins.downsample + ins.transpose / 12 + ins.finetune / (128 * 12));

	// DSP settings
	instr.nMixPlug = ins.instFlags & NO_DSP ? 2 : 1;
	if(ins.instFlags & NO_DSP) {
		// This is not 100% correct: An instrument playing after this one should pick up previous filter settings.
		instr.nIFC = 0x80 | 127;
		instr.nIFR = 0x80;
	}

	// Various sample processing follows
	if(!smp.HasSampleData()) return;
	const waveform = (): Int8Array | Int16Array => smp.data!.subarray(smp.start, smp.start + smp.nLength);

	if(ins.sampleFlags & PLAY_REVERSE && smp.nLength >= 2) {
		waveform().reverse();
		precomputeLoops(snd, smp);
	}
	if(ins.sampleFlags & MIRROR_X) {
		const data = waveform();
		for(let i = 0; i < data.length; i++) data[i] = ~data[i];
		precomputeLoops(snd, smp);
	}

	// Always use 16-bit data to help with heavily filtered 8-bit samples (like in Future_Dream.SymMOD)
	const doVolFade = ins.volFadeFlag === 2 && ins.volFadeFrom <= 100 && ins.volFadeTo <= 100;
	if(!smp.is16Bit && (ins.filterFlags || doVolFade || filter)) {
		const source = waveform();
		smp.uFlags |= D.CHN_16BIT;
		smp.allocate();
		waveform().set(Int16Array.from(source, v => v * 256));
	}
	const data = waveform(), size = data.length;

	// Highpass
	for(let i = 0; i < -filter; i++) {
		let mix = data[0];
		for(let j = 0; j < size; j++) data[j] = mix = (data[j] - (mix >> 1)) >> 1;
	}

	// Volume Fade
	if(doVolFade) {
		const inc = muldivr(ins.volFadeTo - ins.volFadeFrom, 1 << 24, size);
		for(let i = 0, amp = ins.volFadeFrom << 24; i < size; i++, amp += inc) data[i] = muldivr(data[i], amp, 100 << 24);
	}

	// Resonant Filter Sweep
	if(ins.filterFlags) {
		const [from, to] = ins.filterPoints, isSweep = ins.numFilterPoints > 1;
		let cutoff = from.cutoff << 23, resonance = from.resonance << 23;
		const cutoffStep = isSweep ? muldivr(to.cutoff - from.cutoff, 1 << 23, size) : 0;
		const resoStep = isSweep ? muldivr(to.resonance - from.resonance, 1 << 23, size) : 0;
		const highpass = (ins.filterFlags & 2) !== 0;
		let state0 = 0, state1 = 0, state2 = 0;
		for(let i = 0; i < size; i++) {
			const currentCutoff = idiv(cutoff, 1 << 23), currentReso = idiv(resonance, 1 << 23);
			cutoff = (cutoff + cutoffStep) | 0;
			resonance = (resonance + resoStep) | 0;

			state2 = ((data[i] >> 1) - state0) | 0;
			state1 = (state1 + (Math.imul(currentCutoff, state2) >> 8)) | 0;
			state0 = (state0 + (Math.imul(currentCutoff, state1) >> 6)) | 0;
			state0 = (state0 + (Math.imul(currentReso, state0) >> 6)) | 0;
			state0 >>= 2;
			data[i] = clamp(highpass ? state2 : state0, -32768, 32767);
		}
	}

	// Lowpass
	for(let i = 0; i < filter; i++) {
		let mix = data[0];
		for(let j = 0; j < size; j++) data[j] = mix = idiv(data[j] * 2 + mix, 3);
	}

	// Symphonie normalizes samples at load time (it normalizes them to the sample boost value - but we will use the full 16-bit range)
	// Indeed, the left and right channel instruments are normalized separately.
	const fullScale = smp.is16Bit ? 32767 : 127;
	let max = 0;
	for(const v of data) max = Math.max(max, Math.abs(v));
	if(max < fullScale && max !== 0) {
		for(let i = 0; i < size; i++) data[i] = idiv(data[i] * fullScale, max);
	}

	// "Non-destructive" over-amplification with hard knee compression
	if(volume > 100 && volume < 200) {
		const knee = idiv(16384 * (200 - volume), 100), kneeInv = 32768 - knee;
		const scale = smp.is16Bit ? 1 : 256;
		for(let i = 0; i < size; i++) {
			let v = data[i] * scale;
			if(v > knee) v = idiv((v - knee) * knee, kneeInv) + kneeInv;
			else if(v < -knee) v = idiv((v + knee) * knee, kneeInv) - kneeInv;
			else v = idiv(v * kneeInv, knee);
			data[i] = clamp(idiv(v, scale), -fullScale - 1, fullScale);
		}
	}

	// This must be applied last because some sample processors are time-dependent and Symphonie would be doing this during playback instead
	smp.cues.fill(D.MAX_SAMPLE_LENGTH);
	const { numRepetitions } = ins;
	if(ins.type === TYPE_SUSTAIN && numRepetitions > 0 && loopLen > 0) {
		const loopEnd = loopStart + loopLen, oldLength = smp.nLength;
		smp.cues[0] = (loopStart + loopLen * (numRepetitions + 1)) >>> 0;
		smp.nSustainStart = loopStart; // This is of purely informative value and not used for playback
		smp.nSustainEnd = loopEnd;

		const added = numRepetitions * loopLen;
		if(Math.floor(D.MAX_SAMPLE_LENGTH / numRepetitions) < loopLen || D.MAX_SAMPLE_LENGTH - added < oldLength) return;
		smp.nLength += added;
		smp.allocate();
		const newData = waveform();
		newData.set(data.subarray(0, loopEnd));
		for(let i = 1; i <= numRepetitions; i++) newData.set(data.subarray(loopStart, loopEnd), loopStart + loopLen * i);
		newData.set(data.subarray(loopEnd), loopEnd + added);
	}
}

function convertInstruments(snd: SoundFile, instruments: SymInstrument[], sampleBoost: number): void {
	// First load all regular instruments, and when we have the required information, render the virtual ones
	for(const virtualPass of [false, true]) {
		instruments.forEach((ins, index) => {
			if(isEmptyInstrument(ins) || (ins.virt !== null) !== virtualPass) return;
			let sample = index + 1;
			const target = snd.Samples[sample];
			if(ins.virt?.isSupported && !ins.virt.isTranswave) {
				const firstSource = ins.noteEvents[0].inst;
				if(renderVirtual(snd, ins, target, sampleBoost)) {
					target.name = 'Virtual';
					if(firstSource < instruments.length) ins.downsample = (ins.downsample + instruments[firstSource].downsample) & 0xFF;
				} else {
					sample = firstSource + 1;
				}
			} else if(ins.virt?.isSupported) {
				const [source1, source2] = ins.transwaves.map(t => (t.sourceIns < snd.m_nSamples ? snd.Samples[t.sourceIns + 1] : null));
				if(source1 && renderTranswave(ins.transwaves, source1, source2 ?? new ModSample(), target)) {
					target.name = 'Transwave';
					// Transwave instruments play an octave lower than the original source sample, but are 4x oversampled,
					// so effectively they play an octave higher
					ins.transpose = toInt8(ins.transpose + 12);
				}
			}
			const instr = snd.Instruments[index + 1] = new ModInstrument(sample);
			if(sample <= snd.m_nSamples) convertInstrument(ins, instr, snd.Samples[sample], snd);
		});
	}
}

/** Maps DSP commands to MIDI macros. */
class MacroMap {
	private readonly snd: SoundFile;
	private readonly entries = new Map<string, { event: SymEvent; param: number }>();
	usesDSP = false;

	constructor(snd: SoundFile) {
		this.snd = snd;
	}

	/** Returns the parameter of the MIDI macro command, or 0 if there is none for this event. */
	get(event: SymEvent): number {
		const key = Object.values(event).join(), index = this.entries.size;
		const param = this.entries.get(key)?.param;
		if(param) return param;
		if(index < this.snd.m_MidiCfg.Zxx.length) {
			const macro = this.convertDSP(event);
			if(!macro) return 0;
			this.snd.m_MidiCfg.Zxx[index] = macro;
			if(event.command === Cmd.DSPEcho) this.usesDSP = true;
			this.entries.set(key, { event, param: 0x80 | index });
			return 0x80 | index;
		}
		if(event.command === Cmd.DSPDelay) return 0;
		const closest = this.findClosest(event);
		this.entries.set(key, { event, param: closest });
		return closest;
	}

	private convertDSP({ command, note, param, inst }: SymEvent): string | null {
		if(command === Cmd.Filter) {
			// Symphonie practically uses the same filter for this as for the sample processing.
			// The cutoff and resonance are an approximation.
			const type = (note >>> 0) % 5;
			const cutoff = roundHalfAway(clamp((Math.log(param * 10000 / 240) - 4.8737671609324025) * (20 / Math.LN2), 0, 127));
			const reso = Math.min(127, idiv(inst * 127, 185));
			if(type === 1) return `F0F000${hex(cutoff, 2)} F0F001${hex(reso, 2)} F0F00200`; // lowpass filter
			if(type === 2) return `F0F000${hex(cutoff, 2)} F0F001${hex(reso, 2)} F0F00210`; // highpass filter
			return 'F0F0007F F0F00100'; // no filter or unsupported filter type
		}
		if(command === Cmd.DSPEcho) {
			const type = note < 5 ? note & 0xFF : 0;
			return `F0F080${hex(type, 2)} F0F081${hex(Math.min(param, 127), 2)} F0F082${hex(Math.min(inst, 127), 2)}`;
		}
		// The delay DSP first has to be turned on from the Symphonie GUI before it can be used in a track (unlike Echo),
		// so it's not implemented for now.
		return null;
	}

	private findClosest(event: SymEvent): number {
		let bestMatch = 0, bestDistance = Infinity, bestOrder = 0;
		for(const { event: { command, note, param, inst }, param: macro } of this.entries.values()) {
			if(event.command !== command || event.note !== note) continue;
			const distance = (event.param - param) ** 2 + (event.inst - inst) ** 2, order = param * 256 + inst;
			if(distance > bestDistance || (distance === bestDistance && order > bestOrder)) continue;
			bestMatch = macro;
			bestDistance = distance;
			bestOrder = order;
		}
		return bestMatch;
	}
}

class ChannelState {
	/** Volume slide factor and cumulative amount (single precision) */
	curVolSlide = 0;
	curVolSlideAmt = 0;
	/** Pitch slide factor and cumulative amount (single precision) */
	curPitchSlide = 0;
	curPitchSlideAmt = 0;
	/** Sample paused or not (affects volume and pitch slides) */
	stopped = false;
	lastNote = 0;
	lastInst = 0;
	/** Last specified volume (to avoid excessive Mxx commands) */
	lastVol = 64;
	/** Volume multiplier, 0...100 */
	channelVol = 100;
	/** Final channel volume */
	calculatedVol = 64;
	/** Base sample offset for FROM and FR&P effects */
	fromAdd = 0;
	retrigVibrato = false;
	curVibrato = 0;
	retrigTremolo = false;
	curTremolo = 0;
	sampleVibSpeed = 0;
	sampleVibDepth = 0;
	tonePortaAmt = 0;
	sampleVibPhase = 0;
	retriggerRemain = 0;
	tonePortaRemain = 0;

	scaledVolume(): number { return idiv(this.lastVol * this.channelVol + 50, 100); }
}

/** Handles fractional volume slides. */
function applyVolumeSlide(state: ChannelState, m: ModCommand, speed: number): void {
	state.curVolSlideAmt = f32(state.curVolSlideAmt + f32(state.curVolSlide * speed));
	if(m.command !== D.CMD_NONE) return;
	const amount = state.curVolSlideAmt, absolute = Math.abs(amount), up = amount > 0, ticks = speed - 1;
	if(speed > 1 && absolute >= ticks) {
		// normal slide
		const slide = Math.min(15, saturateRoundUint8(f32(absolute / ticks)));
		state.curVolSlideAmt = f32(amount - (up ? slide * ticks : -slide * ticks));
		m.setEffect(D.CMD_CHANNELVOLSLIDE, up ? slide << 4 : slide);
	} else if(absolute >= 1) {
		// fine slide
		const slide = Math.min(up ? 15 : 14, saturateRoundUint8(absolute));
		state.curVolSlideAmt = f32(amount - (up ? slide : -slide));
		m.setEffect(D.CMD_CHANNELVOLSLIDE, up ? (slide << 4) | 0x0F : slide | 0xF0);
	}
}

/** Handles fractional pitch slides. */
function applyPitchSlide(state: ChannelState, m: ModCommand, speed: number): void {
	state.curPitchSlideAmt = f32(state.curPitchSlideAmt + f32(state.curPitchSlide * speed));
	const amount = state.curPitchSlideAmt, absolute = Math.abs(amount), up = amount > 0, ticks = speed - 1;
	const effect = up ? D.CMD_PORTAMENTOUP : D.CMD_PORTAMENTODOWN;
	if(m.command === D.CMD_NONE) {
		if(speed > 1 && absolute >= ticks) {
			// normal slide
			const slide = Math.min(0xDF, saturateRoundUint8(f32(absolute / ticks)));
			state.curPitchSlideAmt = f32(amount - (up ? slide * ticks : -slide * ticks));
			m.setEffect(effect, slide);
		} else if(absolute >= 1) {
			// fine slide
			const slide = Math.min(up ? 15 : 14, saturateRoundUint8(absolute));
			state.curPitchSlideAmt = f32(amount - (up ? slide : -slide));
			m.setEffect(effect, slide | 0xF0);
		}
	} else if(m.volcmd === D.VOLCMD_NONE && speed > 1 && absolute / 4 >= ticks) {
		// Use volume column if effect column is occupied
		const slide = Math.min(9, saturateRoundUint8(f32(absolute / ticks)) >> 2);
		state.curPitchSlideAmt = f32(amount - (up ? slide * ticks * 4 : -slide * ticks * 4));
		m.setVolume(up ? D.VOLCMD_PORTAUP : D.VOLCMD_PORTADOWN, slide);
	}
}

/** In Symphonie, sequences represent the structure of a song, and not separate songs like in OpenMPT. Hence they are all loaded into the same order list. */
class PatternConverter {
	private readonly snd: SoundFile;
	private readonly numFileChannels: number;
	private readonly trackLen: number;
	private readonly events: SymEvent[];
	private readonly instruments: SymInstrument[];
	private readonly states: ChannelState[];
	private readonly macros: MacroMap;
	private cells: ModCommand[];
	private patternSpeed = 0;

	constructor(snd: SoundFile, numFileChannels: number, trackLen: number, events: SymEvent[], instruments: SymInstrument[], macros: MacroMap) {
		this.snd = snd;
		this.numFileChannels = numFileChannels;
		this.trackLen = trackLen;
		this.events = events;
		this.instruments = instruments;
		this.macros = macros;
		this.states = snd.ChnSettings.map(() => new ChannelState());
		this.cells = snd.ChnSettings.map(() => new ModCommand());
	}

	convert(sequences: ReturnType<typeof readSequence>[], positions: ReturnType<typeof readPosition>[]): void {
		const { snd, trackLen, events, numFileChannels } = this, { orders } = snd.Order;
		const numPatterns = Math.min(Math.floor(events.length / (numFileChannels * trackLen)), 0xFFFF);
		while(snd.Patterns.length < numPatterns) snd.Patterns.push(null);
		orders.length = 0;
		const patternMap = new Map<string, number>();
		for(const seq of sequences) {
			if(seq.info === 1) continue;
			if(seq.info === -1) break;
			if(!seq.length || seq.start + seq.length > positions.length) continue;

			// Sequences are all part of the same song, just add a skip index as a divider
			if(orders.length) orders.push(D.PATTERNINDEX_SKIP);

			for(const pos of positions.slice(seq.start, seq.start + seq.length)) {
				const transpose = toInt16(pos.transpose + seq.transpose);
				// Pattern already converted?
				const key = [pos.pattern, pos.start, pos.length, transpose, pos.speed].join();
				let pattern = patternMap.get(key);
				if(pattern === undefined) {
					if(pos.length < 1 || pos.length > D.MAX_PATTERN_ROWS) {
						pos.transpose = transpose;
						break;
					}
					pattern = snd.insertAnyPattern(pos.length);
					patternMap.set(key, pattern);
					if(pos.pattern >= numPatterns || pos.start >= trackLen) continue;
					this.convertPattern(pattern, pos, transpose);
				}
				const count = Math.min(Math.max(pos.loopNum, 1), D.MAX_ORDERS - orders.length);
				for(let i = 0; i < count; i++) orders.push(pattern);
			}
		}
	}

	private convertPattern(index: number, pos: ReturnType<typeof readPosition>, transpose: number): void {
		const { snd, events, cells, states, instruments } = this, pattern = snd.Patterns[index]!;
		this.patternSpeed = pos.speed & 0xFF;
		// This may intentionally read into the next pattern
		let source = (pos.pattern * this.trackLen + pos.start) * this.numFileChannels;
		const syncPlayCommand = new ModCommand();
		for(let row = 0; row < pos.length; row++) {
			let applySyncPlay = false;
			cells.forEach(m => m.clear());
			for(let chn = 0; chn < this.numFileChannels; chn++) {
				const event = events[source++] ?? EMPTY_EVENT;
				if(chn >= cells.length) continue;
				const m = cells[chn], state = states[chn];

				// If we duplicated a stereo channel to this cell but the event is non-empty, remove it again.
				if(m.note !== D.NOTE_NONE && (event.command !== Cmd.KeyOn || event.note !== -1 || event.inst !== 0 || event.param !== 0)
					&& instruments[m.instr - 1]?.channel === CHANNEL_STEREO_R) m.clear();

				if(applySyncPlay) {
					applySyncPlay = false;
					m.assign(syncPlayCommand);
					const { calculatedVol } = states[chn - 1];
					if(m.command === D.CMD_NONE && state.calculatedVol !== calculatedVol) {
						state.calculatedVol = calculatedVol;
						m.setEffect(D.CMD_CHANNELVOLUME, calculatedVol);
					}
					if(!isGlobalEvent(event)) continue;
				}

				this.convertEvent(event, chn, transpose);

				// Any event which plays a note should re-enable continuous effects
				if(m.note !== D.NOTE_NONE) state.stopped = false;
				else if(state.stopped) continue;
				this.continueEffects(state, m);

				const lastInst = instruments[state.lastInst - 1];
				if(!(chn % 2) && lastInst && lastInst.instFlags & SYNC_PLAY) {
					syncPlayCommand.assign(m);
					applySyncPlay = true;
					if(m.instr && lastInst.channel === CHANNEL_STEREO_L) syncPlayCommand.instr = (m.instr + 1) & 0xFF;
				}
			}
			cells.forEach((m, chn) => pattern.set(row, chn, m));
		}
		pattern.writeEffect(0, D.CMD_SPEED, pos.speed & 0xFF, { retryRow: 'next', module: snd });
	}

	private convertEvent(event: SymEvent, chn: number, transpose: number): void {
		const { cells, states, instruments } = this, { command, param, inst } = event;
		const m = cells[chn], state = states[chn], next = cells.at(chn + 1), nextState = states.at(chn + 1);
		const instrument = instruments[inst], mappedInst = instrument ? inst + 1 : 0;
		let note = event.note >= 0 && event.note <= 84 ? event.note + 25 : -1;
		if(instrument && !(instrument.instFlags & NO_TRANSPOSE) && note >= 0) note = clamp(toInt8(note + transpose), D.NOTE_MIN, D.NOTE_MAX);

		switch(command) {
		case Cmd.KeyOn: {
			let applyVolume = false;
			if(param > Vol.Command) {
				this.convertVolumeCommand(param, m, state, note, mappedInst);
			} else if(event.note >= 0 || param < 100) {
				if(event.note >= 0) {
					m.note = state.lastNote = note & 0xFF;
					m.instr = state.lastInst = mappedInst;
					state.curPitchSlide = 0;
					state.tonePortaRemain = 0;
					state.retrigVibrato = state.retrigTremolo = true;
				}
				if(param > 0) {
					state.lastVol = saturateRoundUint8(param * 0.64);
					if(state.curVolSlide !== 0) applyVolume = true;
					state.curVolSlide = 0;
				}
			}

			const newVol = state.scaledVolume();
			if(applyVolume || state.calculatedVol !== newVol) {
				state.calculatedVol = newVol;
				m.setEffect(D.CMD_CHANNELVOLUME, newVol);
			}

			// Key-On commands with stereo instruments are played on both channels - unless there's already some sort of event
			if(event.note > 0 && next && nextState && !(chn % 2) && instrument?.channel === CHANNEL_STEREO_L) {
				next.assign(m);
				next.instr = (next.instr + 1) & 0xFF;
				nextState.lastVol = state.lastVol;
				nextState.curVolSlide = state.curVolSlide;
				nextState.curVolSlideAmt = state.curVolSlideAmt;
				nextState.curPitchSlide = state.curPitchSlide;
				nextState.curPitchSlideAmt = state.curPitchSlideAmt;
				nextState.retriggerRemain = state.retriggerRemain;
			}
			break;
		}

		// Volume effects
		// Symphonie has very fine fractional volume slides which are applied at the output sample rate, rather than per tick or per row,
		// so instead let's simulate it based on the pattern speed by keeping track of the volume and using normal volume commands.
		// The math here is an approximation which works fine for most songs.
		case Cmd.VolSlideUp:
		case Cmd.VolSlideDown:
			state.curVolSlideAmt = 0;
			state.curVolSlide = f32(param * f32(command === Cmd.VolSlideUp ? 0.0333 : -0.0333));
			break;

		case Cmd.Tremolo:
			// Both tremolo speed and depth can go much higher than OpenMPT supports, but modules will probably use pretty sane, supportable values anyway
			state.curTremolo = (Math.min(15, inst >> 3) << 4) | Math.min(15, param >> 3);
			if(state.curTremolo) state.retrigTremolo = true;
			else m.setEffect(D.CMD_TREMOLO, 0);
			break;

		// Pitch effects
		// Pitch slides have a similar granularity to volume slides, and are approximated the same way here based on a rough comparison
		// against Exx/Fxx slides
		case Cmd.PitchSlideUp:
		case Cmd.PitchSlideDown:
			state.curPitchSlideAmt = 0;
			state.curPitchSlide = f32(param * f32(command === Cmd.PitchSlideUp ? 0.0333 : -0.0333));
			state.tonePortaRemain = 0;
			break;

		case Cmd.PitchSlideTo:
			if(note >= 0 && param > 0) {
				const distance = Math.abs((note - state.lastNote) * 32);
				state.curPitchSlide = 0;
				m.note = state.lastNote = note;
				state.tonePortaAmt = Math.min(idiv(distance, 2 * param), 255);
				m.setEffect(D.CMD_TONEPORTAMENTO, state.tonePortaAmt);
				state.tonePortaRemain = (distance - Math.min(distance, state.tonePortaAmt * (this.patternSpeed - 1))) & 0xFFFF;
			}
			break;

		case Cmd.Vibrato:
			// Both vibrato speed and depth can go much higher than OpenMPT supports, but modules will probably use pretty sane, supportable values anyway
			state.curVibrato = (Math.min(15, inst >> 3) << 4) | Math.min(15, param);
			if(state.curVibrato) state.retrigVibrato = true;
			else m.setEffect(D.CMD_VIBRATO, 0);
			break;

		case Cmd.AddHalfTone:
			m.note = state.lastNote = clamp((state.lastNote + param) & 0xFF, D.NOTE_MIN, D.NOTE_MAX);
			m.setEffect(D.CMD_TONEPORTA_DURATION, 0);
			state.tonePortaRemain = 0;
			break;

		// DSP effects
		case Cmd.Filter:
		case Cmd.DSPEcho:
		case Cmd.DSPDelay: {
			const macro = this.macros.get(event);
			if(macro) m.setEffect(D.CMD_MIDI, macro);
			break;
		}

		// Other effects
		case Cmd.Retrig:
			// This plays the note <param> times every <inst>+1 ticks.
			// The effect continues on the following rows until the correct amount is reached.
			if(param < 1) break;
			m.setEffect(D.CMD_RETRIG, Math.min(15, inst + 1));
			state.retriggerRemain = (param * (inst + 1)) & 0xFFFF;
			break;

		case Cmd.SetSpeed:
			this.patternSpeed = param || 4;
			m.setEffect(D.CMD_SPEED, this.patternSpeed);
			break;

		case Cmd.AddVolume:
		case Cmd.AddPitch: // "The range (-128...127) is about 4 half notes."
		case Cmd.Emphasis: // Applies a fade on the sample level
		case Cmd.CVAdd: // Effect doesn't seem to exist in UI and code looks like a no-op
			m.command = D.CMD_NONE;
			break;

		case Cmd.CV:
			if(event.note === 0 || event.note === 4) {
				const pan = event.note === 4 ? inst : 128, vol = Math.min(param, 100);
				const volL = idiv(vol * Math.min(128, 256 - pan), 128), volR = idiv(vol * Math.min(128, pan), 128);
				if(volL !== state.channelVol) {
					state.channelVol = volL;
					state.calculatedVol = state.scaledVolume();
					m.setEffect(D.CMD_CHANNELVOLUME, state.calculatedVol);
				}
				if(event.note === 4 && next && nextState && nextState.channelVol !== volR) {
					nextState.channelVol = volR;
					state.calculatedVol = state.scaledVolume();
					next.setEffect(D.CMD_CHANNELVOLUME, state.calculatedVol);
				}
			}
			break;

		case Cmd.SetFromAdd:
			state.fromAdd = param;
			state.sampleVibSpeed = 0;
			state.sampleVibDepth = 0;
			break;
		case Cmd.FromAdd:
			state.fromAdd = (state.fromAdd + param) & 0xFF;
			break;

		case Cmd.SampleVib:
			state.sampleVibSpeed = inst;
			state.sampleVibDepth = param;
			break;

		// Sample effects
		case Cmd.FromAndPitch:
		case Cmd.ReplayFrom:
			if(command === Cmd.FromAndPitch) state.lastNote = note & 0xFF;
			m.note = state.lastNote;
			if(command === Cmd.FromAndPitch || note >= 0) m.instr = state.lastInst = mappedInst;
			if(command === Cmd.ReplayFrom) m.setVolume(D.VOLCMD_TONEPORTAMENTO, 1);
			// Don't always add the command, because often FromAndPitch is used with offset 0 to act as a key-on which doesn't cancel volume slides, etc
			if(param || state.fromAdd || state.sampleVibDepth) {
				const sampleVib = state.sampleVibDepth
					? state.sampleVibDepth * (Math.sin(state.sampleVibPhase * (Math.PI * 2 / 1024) + 1.5 * Math.PI) - 1) / 4
					: 0;
				m.setEffect(D.CMD_OFFSETPERCENTAGE, saturateRoundUint8(param + state.fromAdd + sampleVib));
			}
			state.tonePortaRemain = 0;
			break;
		}
	}

	private convertVolumeCommand(param: number, m: ModCommand, state: ChannelState, note: number, mappedInst: number): void {
		switch(param) {
		case Vol.StopSample:
			m.setVolume(D.VOLCMD_PLAYCONTROL, 0);
			state.stopped = true;
			break;
		case Vol.ContSample:
			m.setVolume(D.VOLCMD_PLAYCONTROL, 1);
			state.stopped = false;
			break;
		case Vol.KeyOff:
			if(m.note === D.NOTE_NONE) m.note = state.lastNote;
			m.setVolume(D.VOLCMD_OFFSET, 1);
			break;
		case Vol.SpeedDown:
			if(this.patternSpeed > 1) m.setEffect(D.CMD_SPEED, --this.patternSpeed);
			break;
		case Vol.SpeedUp:
			if(this.patternSpeed < 0xFF) m.setEffect(D.CMD_SPEED, ++this.patternSpeed);
			break;
		case Vol.SetPitch:
			state.lastNote = note & 0xFF;
			if(mappedInst !== state.lastInst) break;
			m.note = state.lastNote;
			m.setEffect(D.CMD_TONEPORTA_DURATION, 0);
			state.curPitchSlide = 0;
			state.tonePortaRemain = 0;
			state.retrigVibrato = state.retrigTremolo = true;
			break;
		// Fine portamentos with range up to half a semitone
		case Vol.PitchUp: m.setEffect(D.CMD_PORTAMENTOUP, 0xF2); break;
		case Vol.PitchDown: m.setEffect(D.CMD_PORTAMENTODOWN, 0xF2); break;
		case Vol.PitchUp2: m.setEffect(D.CMD_PORTAMENTOUP, 0xF4); break;
		case Vol.PitchDown2: m.setEffect(D.CMD_PORTAMENTODOWN, 0xF4); break;
		case Vol.PitchUp3: m.setEffect(D.CMD_PORTAMENTOUP, 0xF8); break;
		case Vol.PitchDown3: m.setEffect(D.CMD_PORTAMENTODOWN, 0xF8); break;
		}
	}

	/** Applies the effects that continue on the following rows. */
	private continueEffects(state: ChannelState, m: ModCommand): void {
		const speed = this.patternSpeed;
		if(state.retriggerRemain) {
			state.retriggerRemain = Math.max(state.retriggerRemain, speed) - speed;
			if(m.command === D.CMD_NONE) m.setEffect(D.CMD_RETRIG, 0);
		}
		if(state.curVolSlide !== 0) applyVolumeSlide(state, m, speed);
		if(state.curPitchSlide !== 0) applyPitchSlide(state, m, speed);
		// Vibrato and Tremolo
		if(m.command === D.CMD_NONE && state.curVibrato && state.retrigVibrato) {
			m.setEffect(D.CMD_VIBRATO, state.curVibrato);
			state.retrigVibrato = false;
		}
		if(m.command === D.CMD_NONE && state.curTremolo && state.retrigTremolo) {
			m.setEffect(D.CMD_TREMOLO, state.curTremolo);
			state.retrigTremolo = false;
		}
		// Tone Portamento
		if(m.command !== D.CMD_TONEPORTAMENTO && state.tonePortaRemain) {
			if(m.command === D.CMD_NONE) m.command = D.CMD_TONEPORTAMENTO;
			else m.volcmd = D.VOLCMD_TONEPORTAMENTO;
			state.tonePortaRemain -= Math.min(state.tonePortaRemain, (state.tonePortaAmt * (speed - 1)) & 0xFFFF);
		}
		state.sampleVibPhase = (state.sampleVibPhase + state.sampleVibSpeed * speed) & 1023;
	}
}

export function loadSymMOD(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(16) || !file.magic('SymM') || file.u32be() !== 1) return null;
	// Technically this is already the first chunk; for simplicity we always assume that the channel count comes first (which in practice it does)
	if(file.i32be() !== Chunk.NumChannels) return null;
	const numFileChannels = file.u32be();
	if(numFileChannels < 1 || numFileChannels > 256) return null;

	const snd = create(D.MOD_TYPE_MPT, numFileChannels), numChannels = snd.GetNumChannels();
	snd.m_SongFlags |= D.SONG_LINEARSLIDES | D.SONG_EXFILTERRANGE | D.SONG_AUTO_VIBRATO | D.SONG_AUTO_TREMOLO | D.SONG_IMPORTED;
	snd.m_playBehaviour = defaultPlayBehaviour(D.MOD_TYPE_IT);
	snd.m_playBehaviour[D.kITShortSampleRetrig] = 0;
	snd.m_nSamplePreAmp = clamp(idiv(512, numChannels), 16, 128);

	let trackLen = 0, sampleBoost = 2500, isSymphoniePro = false, externalSamples = false;
	let positions: ReturnType<typeof readPosition>[] = [], sequences: ReturnType<typeof readSequence>[] = [];
	let patternData: SymEvent[] = [], instruments: SymInstrument[] = [];
	const canAddMoreSamples = (): boolean => snd.m_nSamples < D.MAX_SAMPLES - 1;

	while(file.canRead(4)) {
		const chunkType = file.i32be();
		switch(chunkType) {
		// Simple values
		case Chunk.NumChannels: // Already handled
		case Chunk.NumInstruments: // Determined from number of instrument headers instead
		case Chunk.PatternSize:
			file.skip(4);
			break;

		case Chunk.TrackLength:
			trackLen = file.u32be();
			if(trackLen > 1024) return null;
			break;

		case Chunk.EventSize:
			if((file.u32be() & 0xFFFF) !== 4) return null;
			break;

		case Chunk.Tempo:
			snd.Order.setDefaultTempo(roundHalfAway(1.24 * Math.min(file.u32be(), 800) * D.TEMPO_FRACT));
			break;

		case Chunk.SampleBoost:
			sampleBoost = Math.min(file.u32be(), 10000);
			isSymphoniePro = true;
			break;

		case Chunk.StereoDetune: // Not supported
		case Chunk.StereoPhase:
			isSymphoniePro = true;
			file.skip(4);
			break;

		case Chunk.ExternalSamples:
			file.skip(4);
			if(!snd.m_nSamples) externalSamples = true;
			break;

		// Binary chunk types
		case Chunk.PositionList:
			if(!positions.length) positions = decodeArray(file, 32, readPosition);
			else file.skip(file.u32be());
			break;

		case Chunk.SampleFile:
		case Chunk.SamplePacked:
		case Chunk.SamplePacked16:
			if(!externalSamples && canAddMoreSamples() && snd.m_nSamples < instruments.length) {
				const sample = snd.m_nSamples + 1;
				const chunk = chunkType === Chunk.SampleFile ? file.chunk(file.u32be()).data : chunkType === Chunk.SamplePacked ? decodeSample8(file) : decodeSample16(file);
				const known = readIFFSample(chunk, false) ?? readWAVSample(chunk, 'utf-8') ?? readAIFFSample(chunk);
				if(known) precomputeLoops(snd, known);
				const smp = known ?? readRawSample(chunk);
				snd.setNumSamples(sample);
				snd.Samples[sample] = smp;

				// Symphonie represents stereo instruments as two consecutive mono instruments which are automatically played at the same time.
				// If this one uses a stereo sample, split it and map two OpenMPT instruments to the stereo halves to ensure correct playback
				if(smp.uFlags & D.CHN_STEREO && canAddMoreSamples()) {
					snd.setNumSamples(sample + 1);
					const left = snd.Samples[sample + 1] = splitStereo(snd, smp);
					left.filename = 'Left';
					smp.filename = 'Right';
				} else if(instruments[sample]?.channel === CHANNEL_STEREO_R && canAddMoreSamples()) {
					// Prevent misalignment of samples in exit.symmod (see condition in MoveNextMonoInstrument in Symphonie source)
					snd.setNumSamples(sample + 1);
				}
			} else {
				file.skip(file.u32be());
			}
			break;

		case Chunk.EmptySample:
			if(canAddMoreSamples()) snd.setNumSamples(snd.m_nSamples + 1);
			break;

		case Chunk.PatternEvents:
			if(!patternData.length) patternData = decodeArray(file, 4, readEvent);
			else file.skip(file.u32be());
			break;

		case Chunk.InstrumentList:
			if(!instruments.length) instruments = decodeArray(file, 256, readInstrument);
			else file.skip(file.u32be());
			break;

		case Chunk.Sequences:
			if(!sequences.length) sequences = decodeArray(file, 16, readSequence);
			else file.skip(file.u32be());
			break;

		case Chunk.InfoText: {
			const text = decodeChunk(file);
			if(text.length) snd.m_songMessage = readMessage(new FileReader(text), text.length, 'lf');
			break;
		}

		// Unused binary chunks
		case Chunk.InfoType:
		case Chunk.InfoBinary:
		case Chunk.InfoString:
			file.skip(file.u32be());
			break;

		// Unrecognized values (e.g. garbage at the end of Natsh1.SymMOD) are skipped.
		}
	}
	if(!trackLen || !instruments.length || !positions.length || !patternData.length || !sequences.length) return null;

	// Let's hope noone is going to use the 256th instrument ;)
	if(instruments.length >= D.MAX_INSTRUMENTS) instruments.length = D.MAX_INSTRUMENTS - 1;
	snd.m_nInstruments = instruments.length;
	for(let ins = 1; ins <= instruments.length; ins++) snd.Instruments[ins] = null;
	snd.setNumSamples(Math.max(snd.m_nSamples, instruments.length));
	convertInstruments(snd, instruments, sampleBoost);

	const macros = new MacroMap(snd);
	new PatternConverter(snd, numFileChannels, trackLen, patternData, instruments, macros).convert(sequences, positions);

	if(macros.usesDSP) {
		const echo = snd.m_MixPlugins[0] = new MixPluginSlot();
		echo.pluginId1 = 0x4D6D7953; // "SymM"
		echo.pluginId2 = 0x6F686345; // "Echo"
		echo.routingFlags = PluginRouting.AutoSuspend;
		echo.gain = 10;
		echo.name = 'Echo';
		echo.libraryName = 'SymMOD Echo';
		const noEcho = snd.m_MixPlugins[1] = new MixPluginSlot();
		noEcho.name = 'No Echo';
	}

	snd.ChnSettings.forEach((chn, i) => {
		chn.nPan = i & 1 ? 256 : 0;
		chn.nMixPlugin = macros.usesDSP ? 1 : 0; // For MIDI macros controlling the echo DSP
	});

	snd.formatType = 'symmod';
	snd.formatName = 'Symphonie';
	snd.trackerName = !isSymphoniePro ? 'Symphonie' : instruments.length <= 128 ? 'Symphonie Pro' : 'Symphonie Pro 256';
	snd.charset = 'amiga_no_c1';
	return snd;
}
