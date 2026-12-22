// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of CSoundFile::ProcessPlugins in soundlib/Fastmix.cpp.

import { MIXBUFFERSIZE } from '../defs.ts';
import { fillOffset } from '../mixer.ts';
import type { MixPluginSlot } from '../mixplugin.ts';
import type { MixPlugin } from './plugin.ts';

const f = Math.fround;
const FLT_EPSILON = 1.1920928955078125e-7;
const MASTER_L = new Float32Array(MIXBUFFERSIZE), MASTER_R = new Float32Array(MIXBUFFERSIZE);

function mixToFloat(mix: Int32Array, outL: Float32Array, outR: Float32Array, count: number, factor: number): void {
	for(let i = 0; i < count; i++) {
		outL[i] = f(mix[i * 2]) * factor;
		outR[i] = f(mix[i * 2 + 1]) * factor;
	}
}

/** Values out of range become the lowest integer, like on x86 processors. */
function floatToMix(sample: number): number {
	return sample >= -2147483648 && sample < 2147483648 ? sample : -2147483648;
}

function isSilent(outL: Float32Array, outR: Float32Array, count: number): boolean {
	for(let i = 0; i < count; i++) {
		if(Math.abs(outL[i]) >= FLT_EPSILON || Math.abs(outR[i]) >= FLT_EPSILON) return false;
	}
	return true;
}

export interface PluginChainOptions {
	readonly slots: readonly (MixPluginSlot | null)[];
	/** Whether any sample channel is active */
	readonly hasInput: boolean;
	readonly positionChanged: boolean;
	readonly mixingFreq: number;
	readonly intToFloat: number;
	readonly floatToInt: number;
}

/** Sends the mix buffers of all plugins and the main mix buffer through the plugins. The result is written to the main mix buffer. */
export function processPlugins(plugins: readonly (MixPlugin | null)[], mix: Int32Array, count: number, options: PluginChainOptions): void {
	const { intToFloat, floatToInt, positionChanged } = options;
	// If any sample channels are active or any plugin has some input, possibly suspended master plugins need to be woken up.
	let masterHasInput = options.hasInput;

	// Setup float inputs from samples
	for(const plugin of plugins) {
		if(!plugin) continue;
		if(!plugin.isResumed) plugin.resume();
		if(!plugin.mixReady && (plugin.volDecayR || plugin.volDecayL)) {
			[plugin.volDecayR, plugin.volDecayL] = fillOffset(plugin.mixBuffer, count, plugin.volDecayR, plugin.volDecayL);
			plugin.mixReady = true;
		}
		if(plugin.mixReady) {
			mixToFloat(plugin.mixBuffer, plugin.inL, plugin.inR, count, intToFloat);
		} else {
			plugin.inL.fill(0, 0, count);
			plugin.inR.fill(0, 0, count);
		}
		plugin.mixReady = false;
		if(!plugin.slot.isMasterEffect && !plugin.silenceBypass) masterHasInput = true;
	}
	mixToFloat(mix, MASTER_L, MASTER_R, count, intToFloat);
	let mixL = MASTER_L, mixR = MASTER_R;

	for(const plugin of plugins) {
		if(!plugin) continue;
		const { slot, inL, inR } = plugin;
		const isMasterMix = mixL === inL;
		if(isMasterMix) {
			mixL = MASTER_L;
			mixR = MASTER_R;
		}
		let outL = mixL, outR = mixR;
		const output = slot.outputPlugin;
		const outPlugin = output !== null && output > plugin.index ? plugins[output] : null;
		if(outPlugin) {
			if(!plugin.silenceBypass) outPlugin.resetSilence();
			outL = outPlugin.inL;
			outR = outPlugin.inR;
		}

		if(slot.isMasterEffect) {
			if(!isMasterMix) {
				for(let i = 0; i < count; i++) {
					inL[i] += mixL[i];
					inR[i] += mixR[i];
				}
				mixL.fill(0, 0, count);
				mixR.fill(0, 0, count);
			}
			mixL = outL;
			mixR = outR;

			if(masterHasInput) {
				// Samples or plugins are being rendered, so turn off auto-bypass for this master effect and the following ones.
				plugin.resetSilence();
				let previous = plugin.index, next = output;
				while(next !== null && next > previous) {
					plugins[next]?.resetSilence();
					previous = next;
					next = options.slots[next]?.outputPlugin ?? null;
				}
			}
		}

		if(slot.isBypassed || (slot.isAutoSuspendable && plugin.silenceBypass)) {
			for(let i = 0; i < count; i++) {
				outL[i] += inL[i];
				outR[i] += inR[i];
			}
			continue;
		}
		if(positionChanged) plugin.positionChanged();
		plugin.process(outL, outR, count);
		plugin.inputSilenceCount += count;
		if(slot.isAutoSuspendable && plugin.inputSilenceCount >= options.mixingFreq * 4) {
			if(isSilent(outL, outR, count)) plugin.silenceBypass = true;
			else plugin.inputSilenceCount = 0;
		}
	}
	for(let i = 0; i < count; i++) {
		mix[i * 2] = floatToMix(f(mixL[i] * floatToInt));
		mix[i * 2 + 1] = floatToMix(f(mixR[i] * floatToInt));
	}
}
