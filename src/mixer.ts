// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the integer mixer: soundlib/Fastmix.cpp, soundlib/IntMixer.h and soundlib/MixerLoops.cpp.
// Upstream fuses interpolation, filter and volume into one loop per combination by means of templates.
// Here they are separate passes over a chunk, which gives the same results.

import type { ModChannel } from './channel.ts';
import * as D from './defs.ts';
import { GetAmigaTable, MINIMUM_INTERVAL } from './paula.ts';
import { firTable, polyphaseTables } from './resampler.ts';
import type { ModSample } from './sample.ts';
import { FastSincTable } from './tables.ts';
import { idiv } from './util.ts';

const LOOKAHEAD = 16;
const FRAME = 1n << 32n;
const FRAC_MASK = FRAME - 1n;
const TWO32 = 4294967296;

const intPart = (pos: bigint): number => Number(BigInt.asIntN(32, pos >> 32n));
const frames = (n: number): bigint => BigInt(n) << 32n;

// Interpolated and filtered samples of the current chunk; second array only used by stereo samples
const chunkL = new Int32Array(D.MIXBUFFERSIZE);
const chunkR = new Int32Array(D.MIXBUFFERSIZE);

/** Reads `count` interpolated samples of one channel of the waveform and scales them to 16 bit. */
export function interpolate(
	out: Int32Array, count: number, mode: number, data: Int8Array | Int16Array, origin: number, stride: number,
	position: bigint, increment: bigint,
): void {
	const incInt = Number(increment >> 32n), incFrac = Number(increment & FRAC_MASK);
	if(mode === D.SRCMODE_NEAREST) position += FRAME / 2n;
	let frac = Number(position & FRAC_MASK);
	let p = origin + Number(position >> 32n) * stride;
	const step = incInt * stride;
	const scale = data instanceof Int8Array ? 256 : 1;

	switch(mode) {
	case D.SRCMODE_LINEAR:
		for(let i = 0; i < count; i++) {
			const src = data[p] * scale, dest = data[p + stride] * scale;
			out[i] = src + (((frac >>> 18) * (dest - src)) / 16384 | 0);
			p += step;
			if((frac += incFrac) >= TWO32) { frac -= TWO32; p += stride; }
		}
		break;
	case D.SRCMODE_CUBIC:
		for(let i = 0; i < count; i++) {
			const t = (frac >>> 22) & 0x3FC;
			const sum = FastSincTable[t] * data[p - stride] + FastSincTable[t + 1] * data[p]
				+ FastSincTable[t + 2] * data[p + stride] + FastSincTable[t + 3] * data[p + 2 * stride];
			out[i] = (sum * scale) / 16384 | 0;
			p += step;
			if((frac += incFrac) >= TWO32) { frac -= TWO32; p += stride; }
		}
		break;
	case D.SRCMODE_SINC8: {
		const lut = firTable();
		for(let i = 0; i < count; i++) {
			const t = ((frac >>> 16) + 4) & 0x1FFF8;
			const sum1 = lut[t] * data[p - 3 * stride] + lut[t + 1] * data[p - 2 * stride] + lut[t + 2] * data[p - stride] + lut[t + 3] * data[p];
			const sum2 = lut[t + 4] * data[p + stride] + lut[t + 5] * data[p + 2 * stride] + lut[t + 6] * data[p + 3 * stride] + lut[t + 7] * data[p + 4 * stride];
			out[i] = (((sum1 * scale) / 2 | 0) + ((sum2 * scale) / 2 | 0)) / 16384 | 0;
			p += step;
			if((frac += incFrac) >= TWO32) { frac -= TWO32; p += stride; }
		}
		break;
	}
	case D.SRCMODE_SINC8LP: {
		const speed = increment < 0n ? -increment : increment;
		const tables = polyphaseTables();
		const lut = speed > 0x180000000n ? tables.downsample2x : speed > 0x130000000n ? tables.downsample13x : tables.normal;
		for(let i = 0; i < count; i++) {
			const t = (frac >>> 20) << 3;
			const sum = lut[t] * data[p - 3 * stride] + lut[t + 1] * data[p - 2 * stride] + lut[t + 2] * data[p - stride] + lut[t + 3] * data[p]
				+ lut[t + 4] * data[p + stride] + lut[t + 5] * data[p + 2 * stride] + lut[t + 6] * data[p + 3 * stride] + lut[t + 7] * data[p + 4 * stride];
			out[i] = (sum * scale) / 32768 | 0;
			p += step;
			if((frac += incFrac) >= TWO32) { frac -= TWO32; p += stride; }
		}
		break;
	}
	default:
		for(let i = 0; i < count; i++) {
			out[i] = data[p] * scale;
			p += step;
			if((frac += incFrac) >= TWO32) { frac -= TWO32; p += stride; }
		}
	}
}

/**
 * Reads `count` samples by feeding the waveform to the emulated Amiga sound chip, which has a mono output:
 * stereo samples are mixed down first.
 */
function interpolateAmiga(ctx: MixContext, chn: ModChannel, out: Int32Array, count: number, data: Int8Array | Int16Array, origin: number, stereo: boolean): void {
	const paula = chn.paulaState;
	paula.setSampleRate(ctx.m_nMixingFreq);
	const table = GetAmigaTable(ctx.emulateAmiga, (chn.dwFlags & D.CHN_AMIGAFILTER) !== 0);
	const { position, increment } = chn;
	const numSteps = paula.numSteps;
	const subIncrement = numSteps ? increment / BigInt(numSteps) : 0n;
	let subInt = Number(subIncrement >> 32n), subFrac = Number(subIncrement & FRAC_MASK);
	// Partial sample increments may read past the start or end of the sample. In this case, don't apply them to the last output sample.
	// This should only happen with notes well outside the Amiga note range.
	const lastStatic = (intPart(position + increment * BigInt(count)) >>> 0) > chn.nLength ? count - 1 : -1;

	const incInt = Number(increment >> 32n), incFrac = Number(increment & FRAC_MASK);
	let posInt = Number(position >> 32n), frac = Number(position & FRAC_MASK);
	const scale = data instanceof Int8Array ? 256 : 1;
	// The input is reduced to 14 bits
	const read = stereo
		? (pos: number): number => ((data[origin + pos * 2] + data[origin + pos * 2 + 1]) * scale) / 8 | 0
		: (pos: number): number => (data[origin + pos] * scale) / 4 | 0;
	for(let i = 0; i < count; i++) {
		if(i === lastStatic) subInt = subFrac = 0;
		let p = posInt, f = frac;
		// First, process steps of full length
		for(let step = numSteps; step > 0; step--) {
			paula.InputSample(read(p));
			paula.Clock(MINIMUM_INTERVAL);
			p += subInt;
			if((f += subFrac) >= TWO32) { f -= TWO32; p++; }
		}
		// Now, process any remaining clocks
		const remainClocks = paula.remainingClocks();
		if(remainClocks) {
			paula.InputSample(read(p));
			paula.Clock(remainClocks);
		}
		out[i] = paula.OutputSample(table);
		posInt += incInt;
		if((frac += incFrac) >= TWO32) { frac -= TWO32; posInt++; }
	}
}

const FILTER_MIN = -32768 * 512, FILTER_MAX = 32767 * 512;
const clipFilter = (v: number): number => (v < FILTER_MIN ? FILTER_MIN : v > FILTER_MAX ? FILTER_MAX : v);

/** Two-pole resonant filter. `right` selects the filter memory. */
function resonantFilter(chn: ModChannel, buf: Int32Array, count: number, right: boolean): void {
	const a0 = chn.nFilter_A0, b0 = chn.nFilter_B0, b1 = chn.nFilter_B1, hp = chn.nFilter_HP;
	let y0 = right ? chn.filterY10 : chn.filterY00;
	let y1 = right ? chn.filterY11 : chn.filterY01;
	for(let i = 0; i < count; i++) {
		const input = buf[i] * 256;
		const val = Math.floor((input * a0 + clipFilter(y0) * b0 + clipFilter(y1) * b1 + 8388608) / 16777216) | 0;
		y1 = y0;
		y0 = (val - (input & hp)) | 0;
		buf[i] = val / 256 | 0;
	}
	if(right) {
		chn.filterY10 = y0;
		chn.filterY11 = y1;
	} else {
		chn.filterY00 = y0;
		chn.filterY01 = y1;
	}
}

/** Mixes `count` frames of a channel into the interleaved stereo buffer. */
function mixChunk(ctx: MixContext, chn: ModChannel, data: Int8Array | Int16Array, origin: number, stereo: boolean, mode: number, buffer: Int32Array, offset: number, count: number): void {
	const right = stereo ? chunkR : chunkL;
	const stride = stereo ? 2 : 1;
	if(mode === D.SRCMODE_AMIGA) {
		interpolateAmiga(ctx, chn, chunkL, count, data, origin, stereo);
		if(stereo) chunkR.set(chunkL.subarray(0, count));
	} else {
		interpolate(chunkL, count, mode, data, origin, stride, chn.position, chn.increment);
		if(stereo) interpolate(chunkR, count, mode, data, origin + 1, stride, chn.position, chn.increment);
	}
	if(chn.dwFlags & D.CHN_FILTER) {
		resonantFilter(chn, chunkL, count, false);
		if(stereo) resonantFilter(chn, chunkR, count, true);
	}
	if(chn.nRampLength) {
		let lRamp = chn.rampLeftVol, rRamp = chn.rampRightVol;
		const lStep = chn.leftRamp, rStep = chn.rightRamp;
		for(let i = 0, o = offset; i < count; i++, o += 2) {
			lRamp = (lRamp + lStep) | 0;
			rRamp = (rRamp + rStep) | 0;
			buffer[o] += Math.imul(chunkL[i], lRamp >> D.VOLUMERAMPPRECISION);
			buffer[o + 1] += Math.imul(right[i], rRamp >> D.VOLUMERAMPPRECISION);
		}
		chn.rampLeftVol = lRamp;
		chn.leftVol = lRamp >> D.VOLUMERAMPPRECISION;
		chn.rampRightVol = rRamp;
		chn.rightVol = rRamp >> D.VOLUMERAMPPRECISION;
	} else {
		const lVol = chn.leftVol, rVol = chn.rightVol;
		for(let i = 0, o = offset; i < count; i++, o += 2) {
			buffer[o] += Math.imul(chunkL[i], lVol);
			buffer[o + 1] += Math.imul(right[i], rVol);
		}
	}
	chn.position += chn.increment * BigInt(count);
}

/** One step of the exponential decay of a DC offset (rounds towards zero so that it always ends). */
const decay = (ofs: number): number => (ofs - ((ofs + (ofs > 0 ? 0xFF : 0)) >> 8)) | 0;

/** Clears the buffer and adds the decaying offset. Returns the remaining offset. */
export function fillOffset(buffer: Int32Array, count: number, first: number, second: number): [number, number] {
	if(!first && !second) {
		buffer.fill(0, 0, count * 2);
		return [0, 0];
	}
	for(let i = 0; i < count; i++) {
		first = decay(first);
		second = decay(second);
		buffer[i * 2] = first;
		buffer[i * 2 + 1] = second;
	}
	return [first, second];
}

function endChannelOffset(chn: ModChannel, buffer: Int32Array, offset: number, count: number): void {
	let rofs = chn.nROfs, lofs = chn.nLOfs;
	if(!rofs && !lofs) return;
	for(let i = 0; i < count; i++, offset += 2) {
		rofs = decay(rofs);
		lofs = decay(lofs);
		buffer[offset] += rofs;
		buffer[offset + 1] += lofs;
	}
	chn.nROfs = rofs;
	chn.nLOfs = lofs;
}

/** Frames until the position `to` is reached, starting at `from`. */
const distance = (from: bigint, to: bigint, inc: bigint): number => (from < to ? Number((to - from - 1n) / inc) + 1 : 1);

export interface MixContext {
	readonly m_playBehaviour: Uint8Array;
	readonly Samples: readonly ModSample[];
	readonly m_nSamples: number;
	readonly m_nMixingFreq: number;
	/** Set by mixChannel(): whether the channel was audible at the end of the chunk. */
	channelMixed: boolean;
	/** Amiga model for SRCMODE_AMIGA, one of AmigaFilter in paula.ts */
	readonly emulateAmiga: number;
}

/** Determines from where and for how long a waveform can be read before a loop point needs attention. */
class MixLoop {
	private readonly itPingPongDiff: number;
	private readonly precisePingPong: boolean;
	private readonly maxSamples: number;
	private lookaheadStart = 0;
	/** Array index of frame 0 when reading the loop end from the precomputed lookahead buffer; -1 if there is none. */
	private lookaheadOrigin = -1;
	/** Array index of frame 0 for the current chunk. */
	origin = 0;

	constructor(ctx: MixContext, chn: ModChannel) {
		this.itPingPongDiff = ctx.m_playBehaviour[D.kITPingPongMode] ? 1 : 0;
		this.precisePingPong = !ctx.m_playBehaviour[D.kImprecisePingPongLoops];
		const inc = chn.increment < 0n ? -chn.increment : chn.increment;
		this.maxSamples = Math.max(2, Math.trunc(16384 / (Number(inc >> 32n) + 1)));
		this.updateLookahead(chn);
	}

	updateLookahead(chn: ModChannel): void {
		this.lookaheadOrigin = -1;
		const smp = chn.pModSample;
		if(!chn.pCurrentSample || !smp) return;
		this.lookaheadStart = chn.nLoopEnd < LOOKAHEAD ? chn.nLoopStart : Math.max(chn.nLoopStart, chn.nLoopEnd - LOOKAHEAD);
		if(chn.dwFlags & D.CHN_LOOP) {
			const inSustain = chn.InSustainLoop() && chn.nLoopStart === smp.nSustainStart && chn.nLoopEnd === smp.nSustainEnd;
			if(inSustain || (chn.nLoopStart === smp.nLoopStart && chn.nLoopEnd === smp.nLoopEnd)) {
				const offset = 3 * LOOKAHEAD + smp.nLength - chn.nLoopEnd + (inSustain ? 4 * LOOKAHEAD : 0);
				this.lookaheadOrigin = smp.start + offset * smp.numChannels;
			}
		}
	}

	/** Handles loops and returns how many frames can be mixed; 0 if the sample has ended. */
	next(chn: ModChannel, count: number, hasSample: boolean): number {
		const looped = (chn.dwFlags & D.CHN_LOOP) !== 0;
		const loopStart = looped ? chn.nLoopStart : 0;
		const smp = chn.pModSample;
		if(count <= 0 || chn.increment === 0n || !chn.nLength || !hasSample || !smp) return 0;
		this.origin = smp.start;

		if(intPart(chn.position) < loopStart) {
			if(chn.increment < 0n) {
				// Invert loop for bidi loops
				chn.position = frames(loopStart + loopStart) - chn.position;
				if(intPart(chn.position) < loopStart || chn.posUInt() >= Math.trunc((loopStart + chn.nLength) / 2)) chn.setPos(loopStart);
				if(chn.dwFlags & D.CHN_PINGPONGLOOP) {
					chn.dwFlags &= ~D.CHN_PINGPONGFLAG;
					chn.increment = -chn.increment;
				} else {
					chn.setPosInt(chn.nLength - 1);
				}
				if(!looped || chn.posUInt() >= chn.nLength) {
					chn.setPos(chn.nLength);
					return 0;
				}
			} else if(intPart(chn.position) < 0) {
				chn.setPosInt(0);
			}
		} else if(chn.posUInt() >= chn.nLength) {
			if(!looped) return 0;
			if(chn.dwFlags & D.CHN_PINGPONGLOOP) {
				if(chn.increment > 0n) chn.increment = -chn.increment;
				chn.dwFlags |= D.CHN_PINGPONGFLAG;
				if(this.precisePingPong) {
					const overshoot = chn.position - frames(chn.nLength);
					const loopLength = (chn.nLoopEnd - chn.nLoopStart - this.itPingPongDiff) >>> 0;
					chn.position = Number(overshoot >> 32n) < loopLength ? frames(chn.nLength - this.itPingPongDiff) - overshoot : frames(chn.nLoopStart);
				} else {
					const inverted = FRAME - (chn.position & FRAC_MASK);
					chn.position = frames(chn.nLength - (chn.posUInt() - chn.nLength)) - (inverted & ~FRAC_MASK) + (inverted & FRAC_MASK);
					const pos = chn.posUInt();
					if(pos <= chn.nLoopStart || pos >= chn.nLength) chn.setPosInt(chn.nLength - Math.min(chn.nLength, this.itPingPongDiff + 1));
				}
			} else {
				if(chn.increment < 0n) chn.increment = -chn.increment;
				chn.position += frames(loopStart - chn.nLength);
				chn.dwFlags |= D.CHN_WRAPPED_LOOP;
			}
		}

		const inc = chn.increment, pos = chn.position, posInt = intPart(chn.position);
		if(posInt < loopStart) {
			if(pos < 0n || inc < 0n) return 0;
		} else if(posInt > chn.nLength || (posInt === chn.nLength && inc > 0n)) {
			return 0;
		}

		let result = count;
		const speed = inc < 0n ? -inc : inc;
		count = Math.min(count, this.maxSamples);
		const posDest = intPart(pos + inc * BigInt(count - 1));
		const isAtLoopStart = posInt >= chn.nLoopStart && posInt < chn.nLoopStart + LOOKAHEAD;
		if(!isAtLoopStart) chn.dwFlags &= ~D.CHN_WRAPPED_LOOP;

		let checkDest = true;
		if(this.lookaheadOrigin >= 0) {
			if(posInt >= this.lookaheadStart) {
				if(inc < 0n) {
					result = distance(frames(this.lookaheadStart), pos, speed);
					this.origin = this.lookaheadOrigin;
				} else if(posInt <= chn.nLoopEnd) {
					result = distance(pos, frames(chn.nLoopEnd), speed);
					this.origin = this.lookaheadOrigin;
				} else {
					result = distance(pos, frames(chn.nLength), speed);
				}
				checkDest = false;
			} else if((chn.dwFlags & D.CHN_WRAPPED_LOOP) && isAtLoopStart) {
				// Interpolate properly after looping
				result = distance(pos, frames(loopStart + LOOKAHEAD), speed);
				this.origin = this.lookaheadOrigin + (chn.nLoopEnd - loopStart) * smp.numChannels;
				checkDest = false;
			} else if(inc > 0n && posDest >= this.lookaheadStart && result > 1) {
				// We shouldn't read that far if we're not using the lookahead buffer
				result = distance(pos, frames(this.lookaheadStart), speed);
				checkDest = false;
			}
		}
		if(checkDest) {
			if(inc < 0n) {
				if(posDest < loopStart) result = distance(frames(loopStart), pos, speed);
			} else if(posDest >= chn.nLength) {
				result = distance(pos, frames(chn.nLength), speed);
			}
		}
		return Math.max(1, Math.min(result, count));
	}
}

/**
 * Mixes a channel into the buffer; with `doMix` unset only the position is advanced.
 * Returns the offset to be faded out: [first, second] output channel.
 */
export function mixChannel(ctx: MixContext, chn: ModChannel, buffer: Int32Array, count: number, doMix: boolean): readonly [number, number] | null {
	ctx.channelMixed = false;
	if(!chn.pCurrentSample && !chn.nLOfs && !chn.nROfs) return null;
	let offset = 0;
	const flushOffset = (remaining: number): [number, number] => {
		endChannelOffset(chn, buffer, offset, remaining);
		const result: [number, number] = [chn.nROfs, chn.nLOfs];
		chn.nROfs = chn.nLOfs = 0;
		return result;
	};
	if(chn.isPaused) return flushOffset(count);

	const loop = new MixLoop(ctx, chn);
	const mode = chn.resamplingMode;
	// Like in upstream, these are not re-evaluated when the sample is swapped while mixing.
	const stereo = (chn.dwFlags & D.CHN_STEREO) !== 0;
	// Upstream restores the waveform pointer afterwards even if the sample has ended; the next tick updates it.
	let hasSample = chn.pCurrentSample;
	let result: [number, number] | null = null;
	let remaining = count;
	do {
		const wanted = chn.nRampLength > 0 ? Math.min(remaining, chn.nRampLength) : remaining;
		const num = loop.next(chn, wanted, hasSample);
		if(num <= 0) {
			// Stopping the channel
			chn.nLength = 0;
			chn.position = 0n;
			chn.nRampLength = 0;
			result = flushOffset(remaining);
			chn.dwFlags &= ~D.CHN_PINGPONGFLAG;
			break;
		}
		if(!doMix || (!chn.nRampLength && !(chn.leftVol | chn.rightVol))) {
			chn.position += chn.increment * BigInt(num);
			chn.nROfs = chn.nLOfs = 0;
			offset += num * 2;
			ctx.channelMixed = false;
		} else {
			const last = offset + num * 2 - 2;
			const first = buffer[last], second = buffer[last + 1];
			mixChunk(ctx, chn, chn.pModSample!.data!, loop.origin, stereo, mode, buffer, offset, num);
			chn.nROfs = buffer[last] - first;
			chn.nLOfs = buffer[last + 1] - second;
			offset += num * 2;
			ctx.channelMixed = true;
		}
		remaining -= num;
		if(chn.nRampLength) {
			if(chn.nRampLength <= num) {
				// Ramping is done
				chn.nRampLength = 0;
				chn.leftVol = chn.newLeftVol;
				chn.rightVol = chn.newRightVol;
				chn.rightRamp = chn.leftRamp = 0;
				if((chn.dwFlags & D.CHN_NOTEFADE) && !chn.nFadeOutVol) chn.nLength = 0;
			} else {
				chn.nRampLength -= num;
			}
		}

		const looped = (chn.dwFlags & D.CHN_LOOP) !== 0;
		const pos = chn.posUInt();
		const pastLoopEnd = pos >= chn.nLoopEnd && looped;
		const pastSampleEnd = pos >= chn.nLength && !looped && chn.nLength !== 0 && !chn.nMasterChn;
		const swap = ctx.m_playBehaviour[D.kMODSampleSwap] && chn.swapSampleIndex && chn.swapSampleIndex <= ctx.m_nSamples
			&& chn.pModSample !== ctx.Samples[chn.swapSampleIndex];
		if((pastLoopEnd || pastSampleEnd) && swap) {
			// ProTracker compatibility: instrument changes without a note do not happen instantly, but rather when the sample loop has finished playing.
			const smp = ctx.Samples[chn.swapSampleIndex];
			chn.pModSample = smp;
			hasSample = chn.pCurrentSample = smp.HasSampleData();
			chn.dwFlags = (chn.dwFlags & D.CHN_CHANNELFLAGS) | smp.uFlags;
			chn.nLength = smp.uFlags & D.CHN_LOOP ? smp.nLoopEnd : ctx.m_playBehaviour[D.kMODOneShotLoops] ? 0 : smp.nLength;
			chn.nLoopStart = smp.nLoopStart;
			chn.nLoopEnd = smp.nLoopEnd;
			chn.setPosInt(chn.nLoopStart);
			chn.swapSampleIndex = 0;
			loop.updateLookahead(chn);
			if(!hasSample) break;
		} else if(pastLoopEnd && !swap && ctx.m_playBehaviour[D.kMODOneShotLoops] && chn.nLoopStart === 0) {
			// ProTracker "oneshot" loops: after playing the whole sample once, only the loop is repeated.
			chn.setPosInt(0);
			chn.nLoopEnd = chn.nLength = chn.pModSample!.nLoopEnd;
		}
	} while(remaining > 0);
	return result;
}

/** Reduces or increases the difference between left and right; `separation` 128 is neutral. */
export function applyStereoSeparation(buffer: Int32Array, count: number, separation: number): void {
	for(let i = 0; i < count * 2; i += 2) {
		const mid = idiv((buffer[i] + buffer[i + 1]) | 0, 2);
		const side = idiv(((buffer[i] - buffer[i + 1]) | 0) * separation, 256);
		buffer[i] = mid + side;
		buffer[i + 1] = mid - side;
	}
}
