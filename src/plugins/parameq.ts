// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/ParamEq.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { clamp } from '../util.ts';
import { ParameterPlugin, type PluginHost, powf } from './plugin.ts';

const f = Math.fround;
const CENTER = 0, BANDWIDTH = 1, GAIN = 2;

export class ParamEq extends ParameterPlugin {
	private b0 = 0;
	private b1 = 0;
	private b2 = 0;
	private a1 = 0;
	private a2 = 0;
	/** Filter memory of both channels: x1, x2, y1, y2 */
	private readonly memoryL = new Float32Array(4);
	private readonly memoryR = new Float32Array(4);
	private maxFreqParam = 1;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [f(7920 / 15920), 0.314286, 0.5]);
	}

	protected override recalculate(): void {
		const { param } = this;
		param[CENTER] = Math.min(param[CENTER], this.maxFreqParam);
		const freq = f(f(80 + f(param[CENTER] * 15920)) / f(this.host.m_nMixingFreq));
		const a = powf(10, f(f(f(param[GAIN] - 0.5) * 30) / 40));
		const w0 = f(f(2 * f(Math.PI)) * freq);
		const sinW0 = f(Math.sin(w0)), cosW0 = f(Math.cos(w0));
		const semitones = f(1 + f(param[BANDWIDTH] * 35));
		const alpha = f(sinW0 * f(Math.sinh(f(f(f(semitones * f(f(Math.LN2) / 24)) * w0) / sinW0))));

		const a0 = f(1 + f(alpha / a));
		this.b0 = f(f(1 + f(alpha * a)) / a0);
		this.b1 = this.a1 = f(f(-2 * cosW0) / a0);
		this.b2 = f(f(1 - f(alpha * a)) / a0);
		this.a2 = f(f(1 - f(alpha / a)) / a0);
	}

	protected override onResume(): void {
		// Limit center frequency to a third of the sampling rate.
		this.maxFreqParam = clamp(f(f(f(f(this.host.m_nMixingFreq) / 3) - 80) / 15920), 0, 1);
		this.recalculate();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.memoryL.fill(0);
		this.memoryR.fill(0);
	}

	private processChannel(input: Float32Array, output: Float32Array, count: number, memory: Float32Array): void {
		const { b0, b1, b2, a1, a2 } = this;
		let [x1, x2, y1, y2] = memory;
		for(let i = 0; i < count; i++) {
			const x = input[i];
			const y = f(f(f(f(f(b0 * x) + f(b1 * x1)) + f(b2 * x2)) - f(a1 * y1)) - f(a2 * y2));
			x2 = x1;
			x1 = x;
			y2 = y1;
			y1 = y;
			output[i] = y;
		}
		memory[0] = x1;
		memory[1] = x2;
		memory[2] = y1;
		memory[3] = y2;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		if(this.param[GAIN] === 0.5) {
			this.processMixOps(outL, outR, this.inL, this.inR, count);
			return;
		}
		this.processChannel(this.inL, this.outL, count, this.memoryL);
		this.processChannel(this.inR, this.outR, count, this.memoryR);
		this.processMixOps(outL, outR, this.outL, this.outR, count);
	}
}
