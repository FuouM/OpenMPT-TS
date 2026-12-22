// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/SymMODEcho.cpp.

import { roundHalfAway } from '../util.ts';
import { isEchoChunk } from './digiboosterecho.ts';
import { clampParam, MixPlugin } from './plugin.ts';

const f = Math.fround;
const TYPE = 0, DELAY = 1, FEEDBACK = 2;
const DSPType = { Off: 0, Normal: 1, Cross: 2, Cross2: 3, Center: 4, NumTypes: 5 } as const;

/** The echo effect of Symphonie. Its delay is measured in ticks. */
export class SymMODEcho extends MixPlugin {
	readonly numParameters = 3;
	private readonly param = Uint8Array.of(DSPType.Off, 4, 1);
	/** Interleaved delay line */
	private delayLine = new Float32Array(0);
	private writePos = 0;
	private feedback = 0.5;

	override restoreParameters(): void {
		const data = this.slot.pluginData;
		if(data.length === 7 && isEchoChunk(data)) this.param.set(data.subarray(4));
		else super.restoreParameters();
		this.recalculate();
	}

	override saveParameters(): Uint8Array { return Uint8Array.of(0x45, 0x63, 0x68, 0x6F, ...this.param); } // 'Echo'

	override getParameter(index: number): number { return index < 3 ? f(this.param[index] / 127) : 0; }
	override setParameter(index: number, value: number): void {
		if(index >= 3) return;
		this.param[index] = roundHalfAway(f(clampParam(f(value)) * 127));
		this.recalculate();
	}

	private recalculate(): void {
		const { param } = this;
		if(param[TYPE] >= DSPType.NumTypes) param[TYPE] = DSPType.Off;
		param[DELAY] = Math.min(param[DELAY], 127);
		param[FEEDBACK] = Math.min(param[FEEDBACK], 127);
		this.feedback = f(param[TYPE] === DSPType.Cross2 ? 1 - f(Math.pow(2, -(param[FEEDBACK] + 1))) : Math.pow(2, -param[FEEDBACK]));
	}

	protected override onResume(): void { this.positionChanged(); }

	override positionChanged(): void {
		// The delay line grows when it is used
		this.delayLine.fill(0);
		this.writePos = 0;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, feedback } = this;
		const type = this.param[TYPE];
		const delayTime = this.host.m_PlayState.m_nSamplesPerTick * this.param[DELAY];
		if(type === DSPType.Off) {
			// Toggling the echo while it's running keeps its delay line untouched
			this.processMixOps(outL, outR, inL, inR, count);
			return;
		}
		if(this.delayLine.length < Math.max(delayTime, 1) * 2) {
			const old = this.delayLine;
			this.delayLine = new Float32Array(Math.max(delayTime, 1) * 2);
			this.delayLine.set(old);
		}

		const { delayLine } = this;
		const wetL = this.outL, wetR = this.outR;
		let { writePos } = this;
		for(let i = 0; i < count; i++) {
			// The value at the write position is as old as the delay line is long
			if(writePos >= delayTime) writePos = 0;
			const lDry = inL[i], rDry = inR[i];
			const lDelay = delayLine[writePos * 2], rDelay = delayLine[writePos * 2 + 1];
			const lSum = f(lDry + lDelay), rSum = f(rDry + rDelay);
			wetL[i] = lSum;
			wetR[i] = rSum;

			// Compute new delay line values
			let lOut: number, rOut: number;
			if(type === DSPType.Normal) {
				lOut = f(lSum * feedback);
				rOut = f(rSum * feedback);
			} else if(type === DSPType.Center) {
				lOut = rOut = f(f(lDelay + f(f(lDry + rDry) * 0.5)) * feedback);
			} else {
				lOut = f(rSum * feedback);
				rOut = f(lSum * feedback);
			}
			// Prevent denormals
			delayLine[writePos * 2] = Math.abs(lOut) < f(1e-24) ? 0 : lOut;
			delayLine[writePos * 2 + 1] = Math.abs(rOut) < f(1e-24) ? 0 : rOut;
			writePos++;
		}
		this.writePos = writePos;
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
