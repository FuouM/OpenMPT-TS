// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/PlugInterface.cpp and SNDMIXPLUGINSTATE of soundlib/plugins/PluginStructs.h.
// All arithmetic is done in single precision like in the original, hence the rounding after every operation.

import { MIXBUFFERSIZE } from '../defs.ts';
import { type MixPluginSlot, PluginMixMode } from '../mixplugin.ts';
import { clamp, roundHalfAway } from '../util.ts';
import { PLUGIN_PARAMETERS, type PluginParameterInfo } from './parameters.ts';

const f = Math.fround;

export const powf = (x: number, y: number): number => f(Math.pow(x, y));
export const sqrtf = (x: number): number => f(Math.sqrt(x));
export const roundf = roundHalfAway;
/** Restricts a parameter to the range from 0 to 1; NaN becomes 0. */
export const clampParam = (v: number): number => (v !== v ? 0 : clamp(v, 0, 1));

/** What plugins need to know about the engine. */
export interface PluginHost {
	readonly m_nMixingFreq: number;
	readonly m_PlayState: { readonly m_nSamplesPerTick: number; readonly m_lTotalSampleCount: number };
	/** Plugin instances by slot. */
	readonly m_plugins: readonly (MixPlugin | null)[];
	GetCurrentBPM(): number;
}

/** A plugin that is playing. */
export abstract class MixPlugin {
	readonly slot: MixPluginSlot;
	readonly index: number;
	protected readonly host: PluginHost;

	/** Interleaved input: channels that are routed to this plugin are mixed here. */
	readonly mixBuffer = new Int32Array(MIXBUFFERSIZE * 2);
	/** Whether the mix buffer contains anything in the current render call. */
	mixReady = false;
	/** Remainders of abruptly stopped channels, see EffectsEngine.m_dryLOfsVol */
	volDecayL = 0;
	volDecayR = 0;
	/** Set if the plugin was suspended because it has been silent for a while. */
	silenceBypass = false;
	inputSilenceCount = 0;

	readonly inL = new Float32Array(MIXBUFFERSIZE);
	readonly inR = new Float32Array(MIXBUFFERSIZE);
	protected readonly outL = new Float32Array(MIXBUFFERSIZE);
	protected readonly outR = new Float32Array(MIXBUFFERSIZE);

	/** Current ratio; the slot has the initial one. */
	dryRatio: number;
	private gain = 1;
	isResumed = false;

	abstract readonly numParameters: number;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		this.host = host;
		this.slot = slot;
		this.index = index;
		this.dryRatio = f(slot.dryRatio);
		this.recalculateGain();
	}

	abstract getParameter(index: number): number;
	abstract setParameter(index: number, value: number): void;
	/** Adds `count` frames of output to the buffers. The input is in `inL` and `inR`. */
	abstract process(outL: Float32Array, outR: Float32Array, count: number): void;
	/** Clears delay lines and the like after a jump to another position. */
	abstract positionChanged(): void;
	protected abstract onResume(): void;

	/** Adapts to the current sample rate and prepares for playback. */
	resume(): void {
		this.isResumed = true;
		this.onResume();
	}
	/** A note with a volume above 0 was sent to the plugin. */
	noteOn(): void {}
	resetSilence(): void {
		this.silenceBypass = false;
		this.inputSilenceCount = 0;
	}

	recalculateGain(): void {
		const gain = f(f(0.1) * this.slot.getGain());
		this.gain = gain < f(0.1) ? 1 : gain;
	}
	setDryRatio(ratio: number): void { this.dryRatio = clamp(f(ratio), 0, 1); }
	modifyParameter(index: number, diff: number): void {
		this.setParameter(index, clamp(f(this.getParameter(index) + diff), 0, 1));
	}

	private parameterInfo(index: number): PluginParameterInfo | undefined {
		return PLUGIN_PARAMETERS[this.slot.libraryName.replace(' (Legacy)', '')]?.[index];
	}
	/** Name of a parameter, or an empty string if it does not exist (upstream: GetParamName) */
	getParameterName(index: number): string { return this.parameterInfo(index)?.name ?? ''; }
	/** Unit of a parameter (upstream: GetParamLabel) */
	getParameterLabel(index: number): string {
		const info = this.parameterInfo(index);
		return info?.currentLabel?.(i => this.getParameter(i)) ?? info?.label ?? '';
	}
	/** Current value of a parameter as text without its unit (upstream: GetParamDisplay) */
	getParameterDisplay(index: number): string {
		return this.parameterInfo(index)?.display(this.getParameter(index), i => this.getParameter(i)) ?? '';
	}

	/** Restores the parameters stored in the module. */
	restoreParameters(): void {
		const data = this.slot.pluginData;
		if(data.length < 4 + this.numParameters * 4) return;
		const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		if(view.getUint32(0, true) !== 0) return;
		for(let i = 0; i < this.numParameters; i++) {
			const value = view.getFloat32(4 + i * 4, true);
			this.setParameter(i, Number.isFinite(value) ? value : 0);
		}
	}

	/** Current parameters in the format that is stored in modules (upstream: SaveAllParameters). */
	saveParameters(): Uint8Array {
		const view = new DataView(new ArrayBuffer(4 + this.numParameters * 4));
		for(let i = 0; i < this.numParameters; i++) view.setFloat32(4 + i * 4, this.getParameter(i), true);
		return new Uint8Array(view.buffer);
	}

	/** Combines the dry signal with the wet one and adds the result to the output. */
	protected processMixOps(outL: Float32Array, outR: Float32Array, wetL: Float32Array, wetR: Float32Array, count: number): void {
		const { inL, inR, slot } = this;
		const mode = slot.mixMode;
		let wet = f(1 - this.dryRatio);
		let dry = mode === PluginMixMode.Instrument ? 1 : this.dryRatio;
		if(slot.isExpandedMix) {
			// [0,1] -> [-1,1]
			wet = f(f(2 * wet) - 1);
			dry = -wet;
		}
		wet = f(wet * this.gain);
		dry = f(dry * this.gain);

		switch(mode) {
		case PluginMixMode.Default:
		case PluginMixMode.Instrument:
			for(let i = 0; i < count; i++) {
				outL[i] += f(f(wetL[i] * wet) + f(inL[i] * dry));
				outR[i] += f(f(wetR[i] * wet) + f(inR[i] * dry));
			}
			break;
		case PluginMixMode.WetSubtract:
			for(let i = 0; i < count; i++) {
				outL[i] += f(inL[i] - f(wetL[i] * wet));
				outR[i] += f(inR[i] - f(wetR[i] * wet));
			}
			break;
		case PluginMixMode.DrySubtract:
			for(let i = 0; i < count; i++) {
				outL[i] += f(wetL[i] - f(inL[i] * dry));
				outR[i] += f(wetR[i] - f(inR[i] * dry));
			}
			break;
		case PluginMixMode.MixSubtract:
			for(let i = 0; i < count; i++) {
				outL[i] -= f(wetL[i] - f(inL[i] * wet));
				outR[i] -= f(wetR[i] - f(inR[i] * wet));
			}
			break;
		case PluginMixMode.MiddleSubtract:
			for(let i = 0; i < count; i++) {
				const middle = f(f(f(f(outL[i] + inL[i]) + outR[i]) + inR[i]) * 0.5);
				outL[i] -= f(f(f(middle - f(wetL[i] * wet)) + middle) - inL[i]);
				outR[i] -= f(f(f(middle - f(wetR[i] * wet)) + middle) - inR[i]);
			}
			break;
		case PluginMixMode.LRBalance:
			if(slot.isExpandedMix) {
				wet = f(wet / 2);
				dry = f(dry / 2);
			}
			for(let i = 0; i < count; i++) {
				const left = f(wetL[i] - inL[i]), right = f(inR[i] - wetR[i]);
				outL[i] += f(f(wet * left) + f(dry * right));
				outR[i] += f(f(dry * left) + f(wet * right));
			}
			break;
		}

		// The instrument mode already contains the unprocessed signal
		if(slot.isDryMix && mode !== PluginMixMode.Instrument) {
			for(let i = 0; i < count; i++) {
				outL[i] += inL[i];
				outR[i] += inR[i];
			}
		}
	}
}

/** Base of the plugins whose parameters are stored as numbers between 0 and 1. */
export abstract class ParameterPlugin extends MixPlugin {
	protected readonly param: Float32Array;
	readonly numParameters: number;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number, defaults: readonly number[]) {
		super(host, slot, index);
		this.param = new Float32Array(defaults);
		this.numParameters = defaults.length;
	}

	/** Updates everything that depends on the parameters. */
	protected abstract recalculate(): void;
	/** Rounds parameters that only have a few possible values. */
	protected quantize(_index: number, value: number): number { return value; }

	getParameter(index: number): number { return index < this.numParameters ? this.param[index] : 0; }
	setParameter(index: number, value: number): void {
		if(index >= this.numParameters) return;
		this.param[index] = this.quantize(index, clampParam(f(value)));
		this.recalculate();
	}
}
