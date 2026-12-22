// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/DigiBoosterEcho.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { roundHalfAway } from '../util.ts';
import { clampParam, MixPlugin, type PluginHost } from './plugin.ts';

const f = Math.fround;
const DELAY = 0, FEEDBACK = 1, MIX = 2, CROSS = 3;

/** Whether the data starts with the magic bytes of an echo configuration. */
export const isEchoChunk = (data: Uint8Array): boolean => String.fromCharCode(...data.subarray(0, 4)) === 'Echo';

/** The DSP echo of DigiBooster Pro */
export class DigiBoosterEcho extends MixPlugin {
	readonly numParameters = 4;
	private readonly param = Uint8Array.of(80, 150, 80, 255);
	/** Interleaved delay line */
	private delayLine = new Float32Array(0);
	private bufferSize = 0;
	private writePos = 0;
	private delayTime = 0;
	private sampleRate: number;
	// P = positive, N = negative
	private PMix = 0;
	private NMix = 0;
	private PCrossPBack = 0;
	private PCrossNBack = 0;
	private NCrossPBack = 0;
	private NCrossNBack = 0;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index);
		this.sampleRate = host.m_nMixingFreq;
	}

	override restoreParameters(): void {
		const data = this.slot.pluginData;
		if(data.length === 8 && isEchoChunk(data)) this.param.set(data.subarray(4));
		else super.restoreParameters();
		this.recalculate();
	}

	override saveParameters(): Uint8Array { return Uint8Array.of(0x45, 0x63, 0x68, 0x6F, ...this.param); } // 'Echo'

	override getParameter(index: number): number { return index < 4 ? f(this.param[index] / 255) : 0; }
	override setParameter(index: number, value: number): void {
		if(index >= 4) return;
		this.param[index] = roundHalfAway(f(clampParam(f(value)) * 255));
		this.recalculate();
	}

	private recalculate(): void {
		const { param } = this;
		// The fallback value when the delay is 0 was determined experimentally from DBPro 2.21 output.
		// The C implementation of libdigibooster3 has no specific handling of this value and thus produces a delay with maximum length.
		this.delayTime = Math.trunc(((param[DELAY] || 167) * this.sampleRate + 250) / 500);
		this.PMix = param[MIX] / 256;
		this.NMix = (256 - param[MIX]) / 256;
		this.PCrossPBack = (param[CROSS] * param[FEEDBACK]) / 65536;
		this.PCrossNBack = (param[CROSS] * (256 - param[FEEDBACK])) / 65536;
		this.NCrossPBack = ((param[CROSS] - 256) * param[FEEDBACK]) / 65536;
		this.NCrossNBack = ((param[CROSS] - 256) * (param[FEEDBACK] - 256)) / 65536;
	}

	protected override onResume(): void {
		this.sampleRate = this.host.m_nMixingFreq;
		this.recalculate();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.bufferSize = (this.sampleRate >> 1) + (this.sampleRate >> 6);
		this.delayLine = new Float32Array(this.bufferSize * 2);
		this.writePos = 0;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		const { inL, inR, delayLine, bufferSize, delayTime, PMix, NMix, PCrossPBack, PCrossNBack, NCrossPBack, NCrossNBack } = this;
		const wetL = this.outL, wetR = this.outR;
		let { writePos } = this;
		for(let i = 0; i < count; i++) {
			let readPos = writePos - delayTime;
			if(readPos < 0) readPos += bufferSize;
			const l = inL[i], r = inR[i];
			const lDelay = delayLine[readPos * 2], rDelay = delayLine[readPos * 2 + 1];

			// Calculate the delay
			const al = f(f(f(f(l * NCrossNBack) + f(r * PCrossNBack)) + f(lDelay * NCrossPBack)) + f(rDelay * PCrossPBack));
			const ar = f(f(f(f(r * NCrossNBack) + f(l * PCrossNBack)) + f(rDelay * NCrossPBack)) + f(lDelay * PCrossPBack));
			// Prevent denormals
			delayLine[writePos * 2] = Math.abs(al) < f(1e-24) ? 0 : al;
			delayLine[writePos * 2 + 1] = Math.abs(ar) < f(1e-24) ? 0 : ar;
			if(++writePos === bufferSize) writePos = 0;

			wetL[i] = f(l * NMix) + f(lDelay * PMix);
			wetR[i] = f(r * NMix) + f(rDelay * PMix);
		}
		this.writePos = writePos;
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
