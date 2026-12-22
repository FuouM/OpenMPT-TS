// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/ModSample.h and soundlib/ModSample.cpp.

import * as D from './defs.ts';
import { clamp, saturateRoundInt32, saturateRoundUint32 } from './util.ts';

/** Number of frames that are precomputed around loop points for the interpolators. */
export const LOOKAHEAD = 16;
const MAX_SAMPLING_POINT_SIZE = 4;

export class ModSample {
	nLength = 0;
	nLoopStart = 0;
	nLoopEnd = 0;
	nSustainStart = 0;
	nSustainEnd = 0;
	nC5Speed = 8363;
	nPan = 128;
	nVolume = 256;
	nGlobalVol = 64;
	uFlags = 0;
	RelativeTone = 0;
	nFineTune = 0;
	nVibType: number = D.VIB_SINE;
	nVibSweep = 0;
	nVibDepth = 0;
	nVibRate = 0;
	name = '';
	filename = '';
	/** Registers of an AdLib instrument (11 of 12 bytes used); only valid with CHN_ADLIB. */
	adlib: Uint8Array = new Uint8Array(12);
	cues: number[] = new Array<number>(9).fill(D.MAX_SAMPLE_LENGTH);

	/** Waveform including the guard areas, or null. The first frame is at index {@link start}. */
	data: Int8Array | Int16Array | null = null;
	/** Element index of the first frame in {@link data}. */
	start = 0;

	constructor(type = 0) {
		if(type === D.MOD_TYPE_XM) this.uFlags = D.CHN_PANNING;
		if(type & (D.MOD_TYPE_DBM | D.MOD_TYPE_IMF | D.MOD_TYPE_MED)) this.cues = this.cues.map((_, i) => Math.trunc(((i + 1) * 255 * 256) / 9));
	}

	get is16Bit(): boolean { return (this.uFlags & D.CHN_16BIT) !== 0; }
	get numChannels(): number { return this.uFlags & D.CHN_STEREO ? 2 : 1; }
	setFlag(flag: number, on = true): void {
		this.uFlags = on ? this.uFlags | flag : this.uFlags & ~flag;
	}
	HasSampleData(): boolean { return this.data !== null && this.nLength !== 0; }

	/** Allocates a zeroed waveform for the current length and sample format. */
	allocate(): boolean {
		this.data = null;
		if(this.nLength === 0 || this.nLength > D.MAX_SAMPLE_LENGTH) return false;
		const elements = (this.nLength + (MAX_SAMPLING_POINT_SIZE + 1 + 4 + 4) * LOOKAHEAD) * this.numChannels;
		if(this.is16Bit) {
			this.data = new Int16Array(elements);
			this.start = (LOOKAHEAD * MAX_SAMPLING_POINT_SIZE) / 2;
		} else {
			this.data = new Int8Array(elements);
			this.start = LOOKAHEAD * MAX_SAMPLING_POINT_SIZE;
		}
		return true;
	}

	/** Copies the waveform of another sample, including its bit depth and number of channels. The length must be set already and is limited to that of the source. */
	copyWaveform(from: ModSample): boolean {
		if(!from.HasSampleData()) return false;
		this.nLength = Math.min(this.nLength, from.nLength);
		this.setFlag(D.CHN_16BIT, from.is16Bit);
		this.setFlag(D.CHN_STEREO, (from.uFlags & D.CHN_STEREO) !== 0);
		if(!this.allocate()) return false;
		this.data!.set(from.data!.subarray(from.start, from.start + this.nLength * from.numChannels), this.start);
		return true;
	}

	sanitizeLoops(): void {
		this.nSustainEnd = Math.min(this.nSustainEnd, this.nLength);
		this.nLoopEnd = Math.min(this.nLoopEnd, this.nLength);
		if(this.nSustainStart >= this.nSustainEnd) {
			this.nSustainStart = this.nSustainEnd = 0;
			this.uFlags &= ~(D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN);
		}
		if(this.nLoopStart >= this.nLoopEnd) {
			this.nLoopStart = this.nLoopEnd = 0;
			this.uFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP);
		}
	}

	/** Fills the guard areas so that interpolation across loop points is seamless. */
	precomputeLoops(itPingPongMode: boolean): void {
		if(!this.HasSampleData()) return;
		this.sanitizeLoops();
		const data = this.data!, start = this.start, chns = this.numChannels;
		const after = start + this.nLength * chns;
		for(let i = 0; i < LOOKAHEAD; i++) {
			for(let c = 0; c < chns; c++) {
				data[after + i * chns + c] = data[after - chns + c];
				data[start - (i + 1) * chns + c] = data[start + c];
			}
		}
		const loopTarget = after + chns * LOOKAHEAD;
		if(this.uFlags & D.CHN_LOOP) {
			precomputeLoop(data, loopTarget, start + this.nLoopStart * chns, this.nLoopEnd - this.nLoopStart,
				chns, (this.uFlags & D.CHN_PINGPONGLOOP) !== 0, itPingPongMode);
		}
		if(this.uFlags & D.CHN_SUSTAINLOOP) {
			precomputeLoop(data, loopTarget + 4 * chns * LOOKAHEAD, start + this.nSustainStart * chns, this.nSustainEnd - this.nSustainStart,
				chns, (this.uFlags & D.CHN_PINGPONGSUSTAIN) !== 0, itPingPongMode);
		}
	}

	transposeToFrequency(): void { this.nC5Speed = transposeToFrequency(this.RelativeTone, this.nFineTune); }
	frequencyToTranspose(): void {
		if(!this.nC5Speed) {
			this.RelativeTone = this.nFineTune = 0;
			return;
		}
		const f2t = clamp(saturateRoundInt32(Math.log(this.nC5Speed * (1.0 / 8363.0)) * (12.0 * 128.0 * (1.0 / Math.LN2))), -16384, 16383);
		this.RelativeTone = (Math.trunc(f2t / 128) << 24) >> 24;
		this.nFineTune = f2t % 128 | 0;
	}
	Transpose(amount: number): void { this.nC5Speed = saturateRoundUint32(this.nC5Speed * Math.pow(2, amount)); }
	/** Turns the sample into an AdLib instrument or back into a regular one. */
	SetAdlib(enable: boolean, patch: Uint8Array = new Uint8Array(12)): void {
		if(!enable && this.uFlags & D.CHN_ADLIB) this.setDefaultCuePoints();
		this.setFlag(D.CHN_ADLIB, enable);
		if(enable) {
			// Bogus sample to make playback work
			this.uFlags &= ~(D.CHN_16BIT | D.CHN_STEREO);
			this.nLength = 4;
			this.allocate();
			this.adlib = patch.slice(0, 12);
		}
	}
	/** Cue points that are useful for extending the regular offset command. */
	set16BitCuePoints(): void {
		for(let i = 0; i < 9; i++) this.cues[i] = (i + 1) << 16;
	}
	setDefaultCuePoints(): void {
		for(let i = 0; i < 9; i++) this.cues[i] = (i + 1) << 11;
	}
}

function precomputeLoop(data: Int8Array | Int16Array, target: number, source: number, loopEnd: number, chns: number, pingpong: boolean, itPingPong: boolean): void {
	if(loopEnd <= 0) return;
	for(const forward of [true, false]) {
		const numSamples = 2 * LOOKAHEAD + (forward ? 1 : 0);
		let dest = target + chns * (2 * LOOKAHEAD - 1);
		let readPosition = loopEnd - 1;
		const writeIncrement = forward ? 1 : -1;
		let readIncrement = writeIncrement;
		for(let i = 0; i < numSamples; i++) {
			for(let c = 0; c < chns; c++) data[dest + c] = data[source + readPosition * chns + c];
			dest += writeIncrement * chns;
			if(readPosition === loopEnd - 1 && readIncrement > 0) {
				if(pingpong) {
					readIncrement = -1;
					if(itPingPong && readPosition > 0) readPosition--;
				} else {
					readPosition = 0;
				}
			} else if(readPosition === 0 && readIncrement < 0) {
				if(pingpong) readIncrement = 1;
				else readPosition = loopEnd - 1;
			} else {
				readPosition += readIncrement;
			}
		}
	}
}

export const transposeToFrequency = (transpose: number, finetune: number): number =>
	saturateRoundUint32(Math.pow(2.0, (transpose * 128.0 + finetune) * (1.0 / (12.0 * 128.0))) * 8363.0);
