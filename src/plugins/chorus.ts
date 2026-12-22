// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/Chorus.cpp and soundlib/plugins/dmo/Flanger.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { muldiv, roundHalfAway, saturateRoundInt32 } from '../util.ts';
import { ParameterPlugin, type PluginHost, roundf } from './plugin.ts';

const f = Math.fround;
const PI = f(Math.PI);

/** Indices of the parameters, which chorus and flanger have in a different order. */
interface ParameterMap { mix: number; depth: number; frequency: number; waveShape: number; phase: number; feedback: number; delay: number }
const CHORUS: ParameterMap = { mix: 0, depth: 1, frequency: 2, waveShape: 3, phase: 4, feedback: 5, delay: 6 };
const FLANGER: ParameterMap = { mix: 0, waveShape: 1, frequency: 2, depth: 3, phase: 4, feedback: 5, delay: 6 };

export class Chorus extends ParameterPlugin {
	private readonly map: ParameterMap;
	/** In milliseconds */
	private readonly maxDelay: number;
	private readonly stereoBuffers: boolean;
	private waveShapeMin = 0;
	private waveShapeMax = 0;
	private waveShapeVal = 0;
	private depthDelay = 0;
	/** Delays have 12 fractional bits. */
	private delayOffset = 0;
	private delayL = 0;
	private delayR = 0;
	private bufferL = new Float32Array(0);
	/** Only used if `stereoBuffers` is set. */
	private bufferR = this.bufferL;
	private readonly dryBufferL = new Float32Array(3);
	private readonly dryBufferR = new Float32Array(3);
	private dryWritePos = 0;
	private bufPos = 0;
	private bufSize = 0;

	constructor(
		host: PluginHost, slot: MixPluginSlot, index: number,
		map = CHORUS, maxDelay = 20, stereoBuffers = false, defaults: readonly number[] = [0.5, 0.1, 0.11, 1, 0.75, f(124 / 198), 0.8],
	) {
		super(host, slot, index, defaults);
		this.map = map;
		this.maxDelay = maxDelay;
		this.stereoBuffers = stereoBuffers;
	}

	private isSquare(): boolean { return this.param[this.map.waveShape] < 1; }

	protected override quantize(index: number, value: number): number {
		if(index === this.map.waveShape) {
			value = roundf(value);
			if(this.param[index] !== value) {
				this.waveShapeMin = 0;
				this.waveShapeMax = 0.5 + value * 0.5;
			}
		} else if(index === this.map.phase) {
			value = roundf(value * 4) / 4;
		}
		return value;
	}

	protected override recalculate(): void {
		const { param, map } = this;
		const sampleRate = f(this.host.m_nMixingFreq);
		const delaySamples = f(f(f(param[map.delay] * this.maxDelay) * sampleRate) / 1000);
		this.depthDelay = f(f(param[map.depth] * delaySamples) * 2048);
		this.delayOffset = saturateRoundInt32(f(4096 * f(delaySamples + 2)));
		const frequencySamples = f(f(param[map.frequency] * 10) / sampleRate);
		this.waveShapeVal = this.isSquare() ? f(frequencySamples * 2) : f(f(Math.sin(f(frequencySamples * PI))) * 2);
	}

	protected override onResume(): void {
		this.positionChanged();
		this.recalculate();
		this.waveShapeMin = 0;
		this.waveShapeMax = this.isSquare() ? 0.5 : 1;
		this.delayL = this.delayR = this.delayOffset;
		this.dryWritePos = 0;
	}

	override positionChanged(): void {
		this.bufSize = muldiv(this.host.m_nMixingFreq, 3840, 1000);
		this.bufPos = 0;
		this.bufferL = new Float32Array(this.bufSize);
		this.bufferR = this.stereoBuffers ? new Float32Array(this.bufSize) : this.bufferL;
		this.dryBufferL.fill(0);
		this.dryBufferR.fill(0);
	}

	/** Integer part of a position in the delay buffer. */
	private bufferOffset(delay: number): number { return (this.bufPos + (delay >> 12)) % this.bufSize; }

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { param, map, inL, inR, bufferL, bufferR, dryBufferL, dryBufferR, stereoBuffers, waveShapeVal, depthDelay, delayOffset, bufSize } = this;
		const wetL = this.outL, wetR = this.outR;
		const square = this.isSquare();
		const feedback = f(f(-99 + f(param[map.feedback] * 198)) / 100);
		const mix = param[map.mix];
		const phase = roundHalfAway(param[map.phase] * 4);

		for(let i = 0; i < count; i++) {
			const leftIn = inL[i], rightIn = inR[i];
			const { bufPos } = this;
			const readOffset = this.bufferOffset(delayOffset);
			let leftDelayIn = leftIn, rightDelayIn = rightIn;
			if(stereoBuffers) {
				dryBufferL[this.dryWritePos] = leftIn;
				dryBufferR[this.dryWritePos] = rightIn;
				bufferL[bufPos] = f(f(bufferL[readOffset] * feedback) + leftIn);
				bufferR[bufPos] = f(f(bufferR[readOffset] * feedback) + rightIn);
				const readPos = (this.dryWritePos + 2) % 3;
				leftDelayIn = dryBufferL[readPos];
				rightDelayIn = dryBufferR[readPos];
			} else {
				bufferL[bufPos] = f(f(bufferL[readOffset] * feedback) + f(f(leftIn + rightIn) * 0.5));
			}

			let waveMin: number, waveMax: number;
			if(square) {
				this.waveShapeMin = f(this.waveShapeMin + waveShapeVal);
				this.waveShapeMax = f(this.waveShapeMax + waveShapeVal);
				if(this.waveShapeMin > 1) this.waveShapeMin = f(this.waveShapeMin - 2);
				if(this.waveShapeMax > 1) this.waveShapeMax = f(this.waveShapeMax - 2);
				waveMin = f(f(Math.abs(this.waveShapeMin) * 2) - 1);
				waveMax = f(f(Math.abs(this.waveShapeMax) * 2) - 1);
			} else {
				waveMin = this.waveShapeMin = f(f(this.waveShapeMax * waveShapeVal) + this.waveShapeMin);
				waveMax = this.waveShapeMax = f(this.waveShapeMax - f(this.waveShapeMin * waveShapeVal));
			}

			const left1 = bufferL[this.bufferOffset(this.delayL)], left2 = bufferL[this.bufferOffset(this.delayL + 4096)];
			const left = f(f(f(left2 - left1) * f((this.delayL & 0xFFF) / 4096)) + left1);
			wetL[i] = f(leftDelayIn + f(f(left - leftDelayIn) * mix));
			const right1 = bufferR[this.bufferOffset(this.delayR)], right2 = bufferR[this.bufferOffset(this.delayR + 4096)];
			const right = f(f(f(right2 - right1) * f((this.delayR & 0xFFF) / 4096)) + right1);
			wetR[i] = f(rightDelayIn + f(f(right - rightDelayIn) * mix));

			if(this.dryWritePos <= 0) this.dryWritePos += 3;
			this.dryWritePos--;
			const offsetL = Math.trunc(f(waveMin * depthDelay)), offsetR = Math.trunc(f((phase & 1 ? waveMax : waveMin) * depthDelay));
			this.delayL = delayOffset + (phase < 4 ? offsetL : -offsetL);
			this.delayR = delayOffset + (phase < 2 ? -offsetR : offsetR);
			this.bufPos = (bufPos <= 0 ? bufSize : bufPos) - 1;
		}
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}

export class Flanger extends Chorus {
	/** The legacy version is the one of OpenMPT 1.27 to 1.29, which was the same as the chorus effect except for its parameters. */
	constructor(host: PluginHost, slot: MixPluginSlot, index: number, legacy = false) {
		super(host, slot, index, FLANGER, 4, !legacy, [0.5, 1, 0.025, 1, 0.5, f(49 / 198), 0.5]);
	}
}
