// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/Gargle.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { ParameterPlugin, type PluginHost, roundf } from './plugin.ts';

const f = Math.fround;
const RATE = 0, WAVE_SHAPE = 1;

export class Gargle extends ParameterPlugin {
	// In frames
	private period = 0;
	private periodHalf = 0;
	private counter = 0;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [0.02, 0]);
	}

	protected override quantize(index: number, value: number): number { return index === WAVE_SHAPE ? roundf(value) : value; }

	protected override recalculate(): void {
		const rate = roundf(f(this.param[RATE] * 999)) + 1;
		this.period = Math.max(Math.trunc(this.host.m_nMixingFreq / rate), 2);
		this.periodHalf = this.period >> 1;
		this.counter = Math.min(this.counter, this.period);
	}

	protected override onResume(): void {
		this.recalculate();
		this.counter = 0;
	}

	override positionChanged(): void { this.counter = 0; }

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, period, periodHalf } = this;
		const wetL = this.outL, wetR = this.outR;
		const triangle = this.param[WAVE_SHAPE] < 1;
		const factor = f(1 / periodHalf);
		for(let pos = 0; pos < count;) {
			const firstHalf = this.counter < periodHalf;
			const end = pos + Math.min(count - pos, (firstHalf ? periodHalf : period) - this.counter);
			if(triangle) {
				let level = firstHalf ? this.counter : period - this.counter;
				const step = firstHalf ? 1 : -1;
				for(let i = pos; i < end; i++, level += step) {
					wetL[i] = f(inL[i] * level) * factor;
					wetR[i] = f(inR[i] * level) * factor;
				}
			} else if(firstHalf) {
				wetL.set(inL.subarray(pos, end), pos);
				wetR.set(inR.subarray(pos, end), pos);
			} else {
				wetL.fill(0, pos, end);
				wetR.fill(0, pos, end);
			}
			this.counter += end - pos;
			pos = end;
			if(!firstHalf && this.counter >= period) this.counter = 0;
		}
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
