// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/Echo.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { ParameterPlugin, type PluginHost, roundf, sqrtf } from './plugin.ts';

const f = Math.fround;
const WET_DRY = 0, FEEDBACK = 1, LEFT_DELAY = 2, RIGHT_DELAY = 3, PAN_DELAY = 4;

export class Echo extends ParameterPlugin {
	/** Interleaved delay line */
	private delayLine = new Float32Array(0);
	private bufferSize = 0;
	private writePos = 0;
	private delayL = 0;
	private delayR = 0;
	private initialFeedback = 0;
	private sampleRate: number;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [0.5, 0.5, f(499 / 1999), f(499 / 1999), 0]);
		this.sampleRate = host.m_nMixingFreq;
	}

	protected override quantize(index: number, value: number): number { return index === PAN_DELAY ? roundf(value) : value; }

	protected override recalculate(): void {
		const { param } = this;
		const delay = (index: number): number => Math.trunc(f(f(f(1 + f(param[index] * 1999)) / 1000) * f(this.sampleRate)));
		this.initialFeedback = sqrtf(f(1 - f(param[FEEDBACK] * param[FEEDBACK])));
		this.delayL = delay(LEFT_DELAY);
		this.delayR = delay(RIGHT_DELAY);
	}

	protected override onResume(): void {
		this.sampleRate = this.host.m_nMixingFreq;
		this.recalculate();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.bufferSize = this.sampleRate * 2;
		this.delayLine = new Float32Array(this.bufferSize * 2);
		this.writePos = 0;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, delayLine, bufferSize, initialFeedback, param } = this;
		const wetL = this.outL, wetR = this.outR;
		const wetMix = param[WET_DRY], dryMix = f(1 - wetMix), feedback = param[FEEDBACK];
		const crossEcho = param[PAN_DELAY] > 0.5;
		let { writePos } = this;
		for(let i = 0; i < count; i++) {
			const left = inL[i], right = inR[i];
			let readL = writePos - this.delayL, readR = writePos - this.delayR;
			if(readL < 0) readL += bufferSize;
			if(readR < 0) readR += bufferSize;
			readL *= 2;
			readR = readR * 2 + 1;
			const sourceL = crossEcho ? readR : readL, sourceR = crossEcho ? readL : readR;

			const delayedL = delayLine[sourceL];
			const newL = f(f(left * initialFeedback) + f(delayedL * feedback));
			delayLine[writePos * 2] = Math.abs(newL) < f(1e-24) ? 0 : newL;
			wetL[i] = f(left * dryMix) + f(delayedL * wetMix);

			const delayedR = delayLine[sourceR];
			const newR = f(f(right * initialFeedback) + f(delayedR * feedback));
			delayLine[writePos * 2 + 1] = Math.abs(newR) < f(1e-24) ? 0 : newR;
			wetR[i] = f(right * dryMix) + f(delayedR * wetMix);

			if(++writePos === bufferSize) writePos = 0;
		}
		this.writePos = writePos;
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
