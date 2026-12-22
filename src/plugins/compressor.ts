// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/Compressor.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { muldiv } from '../util.ts';
import { logGain } from './dmoutils.ts';
import { ParameterPlugin, type PluginHost, powf } from './plugin.ts';

const f = Math.fround;
const TWO31 = 2147483648, TWO26 = 67108864;
const GAIN = 0, ATTACK = 1, RELEASE = 2, THRESHOLD = 3, RATIO = 4, PREDELAY = 5;

export class Compressor extends ParameterPlugin {
	private makeupGain = 0;
	private attack = 0;
	private release = 0;
	private threshold = 0;
	private ratio = 0;
	/** In samples */
	private predelay = 0;
	/** Interleaved delay line */
	private buffer = new Float32Array(0);
	private bufPos = 0;
	private bufSize = 0;
	private peak = 0;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [0.5, 0.02, f(150 / 2950), f(2 / 3), 0.02, 1]);
	}

	protected override recalculate(): void {
		const { param } = this;
		const sampleRate = f(f(this.host.m_nMixingFreq) / 1000);
		const attackTime = f(f(0.01) + f(param[ATTACK] * f(499.99)));
		const releaseTime = f(50 + f(param[RELEASE] * 2950));
		const thresholdDB = f(-60 + f(param[THRESHOLD] * 60));
		this.makeupGain = powf(10, f(f(-60 + f(param[GAIN] * 120)) / 20));
		this.attack = powf(10, f(-1 / f(attackTime * sampleRate)));
		this.release = powf(10, f(-1 / f(releaseTime * sampleRate)));
		const log = f(Math.log(f(powf(10, f(thresholdDB / 20)) * TWO31)));
		this.threshold = f(Math.min(f(TWO31 - 1), f(f(f(log * TWO26) / f(Math.LN2)) + TWO26)) / TWO31);
		this.ratio = f(1 - f(1 / f(1 + f(param[RATIO] * 99))));
		this.predelay = Math.trunc(f(f(f(param[PREDELAY] * 4) * sampleRate) + 2));
	}

	protected override onResume(): void {
		this.positionChanged();
		this.recalculate();
	}

	override positionChanged(): void {
		this.bufSize = muldiv(this.host.m_nMixingFreq, 200, 1000);
		this.buffer = new Float32Array(this.bufSize * 2);
		this.bufPos = 0;
		this.peak = 0;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, buffer, bufSize, threshold, ratio, attack, release } = this;
		const wetL = this.outL, wetR = this.outR, gain = this.makeupGain;
		// Upstream divides the delay as if it had fractional bits, so in practice there is no delay
		const readDelay = Math.trunc((this.predelay + bufSize - 1) / 4096);
		let { bufPos, peak } = this;
		for(let i = 0; i < count; i++) {
			const leftIn = inL[i], rightIn = inR[i];
			buffer[bufPos * 2] = leftIn;
			buffer[bufPos * 2 + 1] = rightIn;

			const mono = f(f(Math.abs(leftIn) + Math.abs(rightIn)) * 536870912);
			const monoLog = f(Math.abs(logGain(mono, 31, 5)) / TWO31);
			peak = f(monoLog + f(f(peak - monoLog) * (peak <= monoLog ? attack : release)));
			const level = peak < threshold ? threshold : peak;
			const compGain = f(f(f(threshold - level) * ratio) + f(0.9999999));

			// Computes 2 ^ (2 ^ (log2(x) - 26) - 1) (x = 0...2^31)
			let exponent = f(compGain * TWO31) >>> 0;
			let power = exponent << 5;
			exponent >>>= 26;
			if(exponent) {
				power |= 0x80000000;
				exponent--;
			}
			power >>>= 31 - exponent;

			const readOffset = ((readDelay + bufPos) % bufSize) * 2;
			const outGain = f(f(f(power) / TWO31) * gain);
			wetL[i] = buffer[readOffset] * outGain;
			wetR[i] = buffer[readOffset + 1] * outGain;
			if(bufPos-- === 0) bufPos += bufSize;
		}
		this.bufPos = bufPos;
		this.peak = peak;
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
