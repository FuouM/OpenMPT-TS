// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/WavesReverb.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { ParameterPlugin, type PluginHost, roundf } from './plugin.ts';

const f = Math.fround;
const GOLDEN = f(0.61803401);
const FOURTH_ROOT_OF_2 = f(1.18920707);
const ALLPASS_RATIO = f(0.11546667);
const DENORMAL = f(1e-30);
const IN_GAIN = 0, REVERB_MIX = 1, REVERB_TIME = 2, HIGH_FREQ_RT_RATIO = 3;

const gainInDecibel = (param: number): number => f(-96 + f(param * 96));

export class WavesReverb extends ParameterPlugin {
	private dryFactor = 0;
	private wetFactor = 0;
	private readonly coeffs = new Float32Array(10);
	/** Four comb filters and two allpass filters */
	private readonly delay = new Uint32Array(6);
	private combPos = 0;
	private allpassPos = 0;
	private readonly comb = new Float32Array(4096 * 4);
	private readonly allpass1 = new Float32Array(1024 * 2);
	private readonly allpass2 = new Float32Array(1024 * 2);

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [1, 1, f(1 / 3), 0]);
	}

	protected override recalculate(): void {
		const { param, delay, coeffs } = this;
		const reverbTime = f(f(0.001) + f(param[REVERB_TIME] * f(2999.999)));
		const highFreqRatio = f(f(0.001) + f(param[HIGH_FREQ_RT_RATIO] * f(0.998)));
		const timeSmp = -3000 / (this.host.m_nMixingFreq * reverbTime);
		const timeSmpHF = timeSmp * (1 / highFreqRatio - 1);
		coeffs[0] = Math.pow(10, delay[4] * timeSmp);
		coeffs[1] = Math.pow(10, delay[5] * timeSmp);

		let sum = 0;
		for(let pair = 0; pair < 4; pair++) {
			const gain1 = Math.pow(10, delay[pair] * timeSmp);
			const gain2 = (1 - Math.pow(10, (delay[pair] + delay[4 + (pair >> 1)]) * timeSmpHF)) * 0.5;
			const gain3 = gain1 * coeffs[pair >> 1];
			const gain4 = gain3 * (((gain3 + 1) * gain3 + 1) * gain3 + 1) + 1;
			coeffs[2 + pair * 2] = gain1 * (1 - gain2);
			coeffs[3 + pair * 2] = gain1 * gain2;
			sum += gain4 * gain4;
		}

		const inGain = Math.pow(10, gainInDecibel(param[IN_GAIN]) * 0.05);
		const reverbMix = Math.pow(10, gainInDecibel(param[REVERB_MIX]) * 0.1);
		this.dryFactor = f(Math.sqrt(1 - reverbMix) * inGain);
		this.wetFactor = f(Math.sqrt(reverbMix) * (4 / Math.sqrt(sum) * inGain));
	}

	protected override onResume(): void {
		const delay0 = roundf(f(f(this.host.m_nMixingFreq) * f(0.045)));
		const delay1 = roundf(f(f(delay0) * FOURTH_ROOT_OF_2));
		const delay2 = roundf(f(f(delay1) * FOURTH_ROOT_OF_2));
		const delay3 = roundf(f(f(delay2) * FOURTH_ROOT_OF_2));
		const delay4 = roundf(f(f(delay0 + delay2) * ALLPASS_RATIO));
		const delay5 = roundf(f(f(delay1 + delay3) * ALLPASS_RATIO));
		this.delay.set([delay0 - delay4, delay2 - delay4, delay1 - delay5, delay3 - delay5, delay4, delay5]);
		this.recalculate();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.combPos = this.allpassPos = 0;
		this.comb.fill(0);
		this.allpass1.fill(0);
		this.allpass2.fill(0);
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, delay, coeffs, comb, allpass1, allpass2, dryFactor, wetFactor } = this;
		const wetL = this.outL, wetR = this.outR;
		let { combPos, allpassPos } = this;
		// Indices of the next values to be read from the delay lines
		const combIndex = (line: number): number => ((delay[line] + combPos + 1) & 0xFFF) * 4 + line;
		let pos0 = combIndex(0), pos1 = combIndex(1), pos2 = combIndex(2), pos3 = combIndex(3);
		let pos4 = ((delay[4] + allpassPos) & 0x3FF) * 2, pos5 = ((delay[5] + allpassPos) & 0x3FF) * 2;
		let old0 = comb[pos0], old1 = comb[pos1], old2 = comb[pos2], old3 = comb[pos3];

		for(let i = 0; i < count; i++) {
			const leftIn = f(inL[i] + DENORMAL), rightIn = f(inR[i] + DENORMAL);

			// Advance buffer index for the four comb filters
			pos0 = (pos0 - 4) & 0x3FFF;
			pos1 = (pos1 - 4) & 0x3FFF;
			pos2 = (pos2 - 4) & 0x3FFF;
			pos3 = (pos3 - 4) & 0x3FFF;
			const in0 = comb[pos0], in1 = comb[pos1], in2 = comb[pos2], in3 = comb[pos3];
			const allpassIndex = allpassPos * 2;

			const new0 = f(f(in1 * GOLDEN) + f(allpass1[pos4] * coeffs[0]));
			const new1 = f(f(allpass1[pos4 + 1] * coeffs[0]) - f(in0 * GOLDEN));
			allpass1[allpassIndex] = f(new1 * GOLDEN) + in0;
			allpass1[allpassIndex + 1] = in1 - f(new0 * GOLDEN);
			comb[pos0] = new0;
			comb[pos1] = new1;

			const new2 = f(f(in3 * GOLDEN) + f(allpass2[pos5] * coeffs[1]));
			const new3 = f(f(allpass2[pos5 + 1] * coeffs[1]) - f(in2 * GOLDEN));
			allpass2[allpassIndex] = f(new3 * GOLDEN) + in2;
			allpass2[allpassIndex + 1] = in3 - f(new2 * GOLDEN);
			comb[pos2] = new2;
			comb[pos3] = new3;

			wetL[i] = f(f(leftIn * dryFactor) + new0) + new2;
			wetR[i] = f(f(rightIn * dryFactor) + new1) + new3;

			const leftWet = f(leftIn * wetFactor), rightWet = f(rightIn * wetFactor);
			const write = combPos * 4;
			comb[write] = f(f(new0 * coeffs[2]) + f(old0 * coeffs[3])) + leftWet;
			comb[write + 1] = f(f(new1 * coeffs[4]) + f(old1 * coeffs[5])) + rightWet;
			comb[write + 2] = f(f(new2 * coeffs[6]) + f(old2 * coeffs[7])) - rightWet;
			comb[write + 3] = f(f(new3 * coeffs[8]) + f(old3 * coeffs[9])) + leftWet;

			// These can be the values that were just written
			old0 = comb[pos0];
			old1 = comb[pos1];
			old2 = comb[pos2];
			old3 = comb[pos3];

			// Advance buffer index
			combPos = (combPos - 1) & 0xFFF;
			allpassPos = (allpassPos - 1) & 0x3FF;
			pos4 = (pos4 - 2) & 0x7FF;
			pos5 = (pos5 - 2) & 0x7FF;
		}
		this.combPos = combPos;
		this.allpassPos = allpassPos;
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
