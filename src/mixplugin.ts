// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/PluginStructs.h.

import { MAX_MIXPLUGINS } from './defs.ts';

export const PluginMixMode = { Default: 0, WetSubtract: 1, DrySubtract: 2, MixSubtract: 3, MiddleSubtract: 4, LRBalance: 5, Instrument: 6, NumMixModes: 7 } as const;

/** Values of {@link MixPluginSlot.routingFlags} */
export const PluginRouting = { ApplyToMaster: 0x01, Bypass: 0x02, DryMix: 0x04, ExpandMix: 0x08, AutoSuspend: 0x10 } as const;

/** A plugin slot of the module with everything that is stored in the file (upstream: SNDMIXPLUGIN and SNDMIXPLUGININFO). */
export class MixPluginSlot {
	/** Plugin type */
	pluginId1 = 0;
	/** Unique ID of the plugin */
	pluginId2 = 0;
	routingFlags = 0;
	mixMode = 0;
	/** Divide by 10 to get the real gain. */
	gain = 0;
	/** 0 = send to master, 0x80 + x = send to plugin x */
	outputRouting = 0;
	shellPluginId = 0;
	/** Display name chosen by the user */
	name = '';
	libraryName = '';
	pluginData: Uint8Array = new Uint8Array(0);
	dryRatio = 0;
	defaultProgram = 0;
	editorX = 0;
	editorY = 0;

	isValid(): boolean { return (this.pluginId1 | this.pluginId2) !== 0; }
	getGain(): number { return this.gain; }
	private flag(f: number): boolean { return (this.routingFlags & f) !== 0; }
	private setFlag(f: number, on: boolean): void { this.routingFlags = on ? this.routingFlags | f : this.routingFlags & ~f; }
	get isMasterEffect(): boolean { return this.flag(PluginRouting.ApplyToMaster); }
	set isMasterEffect(on: boolean) { this.setFlag(PluginRouting.ApplyToMaster, on); }
	get isBypassed(): boolean { return this.flag(PluginRouting.Bypass); }
	set isBypassed(on: boolean) { this.setFlag(PluginRouting.Bypass, on); }
	get isDryMix(): boolean { return this.flag(PluginRouting.DryMix); }
	set isDryMix(on: boolean) { this.setFlag(PluginRouting.DryMix, on); }
	get isExpandedMix(): boolean { return this.flag(PluginRouting.ExpandMix); }
	set isExpandedMix(on: boolean) { this.setFlag(PluginRouting.ExpandMix, on); }
	get isAutoSuspendable(): boolean { return this.flag(PluginRouting.AutoSuspend); }
	set isAutoSuspendable(on: boolean) { this.setFlag(PluginRouting.AutoSuspend, on); }

	/** Index of the plugin that receives the output, or null if it is sent to the master output. */
	get outputPlugin(): number | null { return this.outputRouting >= 0x80 ? (this.outputRouting - 0x80) & 0xFF : null; }
	set outputPlugin(index: number | null) { this.outputRouting = index !== null && index < MAX_MIXPLUGINS ? index + 0x80 : 0; }

	/** Fixes invalid settings, including routing that would lead to an endless loop. */
	sanitize(index: number): void {
		const output = this.outputPlugin;
		if(output === null || output <= index || output >= MAX_MIXPLUGINS) this.outputRouting = 0;
		if(this.mixMode >= PluginMixMode.NumMixModes) this.mixMode = PluginMixMode.Default;
		if(this.gain < 1) this.gain = 10;
		this.routingFlags &= 0x1F;
	}
}
