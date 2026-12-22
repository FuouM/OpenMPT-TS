// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/PluginManager.cpp.
// Only the plugins that are built into OpenMPT are available.

import type { MixPluginSlot } from '../mixplugin.ts';
import { Chorus, Flanger } from './chorus.ts';
import { Compressor } from './compressor.ts';
import { DigiBoosterEcho } from './digiboosterecho.ts';
import { Distortion } from './distortion.ts';
import { Echo } from './echo.ts';
import { Gargle } from './gargle.ts';
import { I3DL2Reverb } from './i3dl2reverb.ts';
import { LFOPlugin } from './lfo.ts';
import { ParamEq } from './parameq.ts';
import { PLUGIN_PARAMETERS, type PluginParameterInfo } from './parameters.ts';
import type { MixPlugin, PluginHost } from './plugin.ts';
import { SymMODEcho } from './symmodecho.ts';
import { WavesReverb } from './wavesreverb.ts';

const magic = (s: string): number => (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
/** Type of the DirectX Media Objects effects */
const DMO_MAGIC = 0x44584D4F; // 'DXMO'

export interface PluginType {
	/** Library name, which is stored in the slot */
	readonly name: string;
	readonly id1: number;
	readonly id2: number;
	readonly create: (host: PluginHost, slot: MixPluginSlot, index: number) => MixPlugin;
}

/** All plugins that are available */
export const PLUGINS: readonly PluginType[] = [
	{ name: 'Chorus', id1: DMO_MAGIC, id2: 0xEFE6629C, create: (...args) => new Chorus(...args) },
	{ name: 'Compressor', id1: DMO_MAGIC, id2: 0xEF011F79, create: (...args) => new Compressor(...args) },
	{ name: 'Distortion', id1: DMO_MAGIC, id2: 0xEF114C90, create: (...args) => new Distortion(...args) },
	{ name: 'Echo', id1: DMO_MAGIC, id2: 0xEF3E932C, create: (...args) => new Echo(...args) },
	{ name: 'Flanger', id1: DMO_MAGIC, id2: 0xEFCA3D92, create: (...args) => new Flanger(...args) },
	{ name: 'Gargle', id1: DMO_MAGIC, id2: 0xDAFD8210, create: (...args) => new Gargle(...args) },
	{ name: 'I3DL2Reverb', id1: DMO_MAGIC, id2: 0xEF985E71, create: (...args) => new I3DL2Reverb(...args) },
	{ name: 'ParamEq', id1: DMO_MAGIC, id2: 0x120CED89, create: (...args) => new ParamEq(...args) },
	{ name: 'WavesReverb', id1: DMO_MAGIC, id2: 0x87FC0268, create: (...args) => new WavesReverb(...args) },
	// First (inaccurate) flanger implementation, which is chosen based on the library name
	{ name: 'Flanger (Legacy)', id1: DMO_MAGIC, id2: 0xEFCA3D92, create: (...args) => new Flanger(...args, true) },
	{ name: 'DigiBooster Pro Echo', id1: magic('DBM0'), id2: magic('Echo'), create: (...args) => new DigiBoosterEcho(...args) },
	{ name: 'LFO', id1: magic('OMPT'), id2: magic('LFO '), create: (...args) => new LFOPlugin(...args) },
	{ name: 'SymMOD Echo', id1: magic('SymM'), id2: magic('Echo'), create: (...args) => new SymMODEcho(...args) },
];

/** Finds the type of the plugin in a slot, or returns null if it is not known. */
export function findPluginType(slot: Pick<MixPluginSlot, 'pluginId1' | 'pluginId2' | 'shellPluginId' | 'libraryName'>): PluginType | null {
	const lowerCase = (s: string): string => s.replace(/[A-Z]/g, c => c.toLowerCase());
	const libraryName = lowerCase(slot.libraryName);
	const matchesName = (type: PluginType): boolean => lowerCase(type.name) === libraryName;
	const matchesId = (type: PluginType): boolean => type.id1 === slot.pluginId1 >>> 0 && type.id2 === slot.pluginId2 >>> 0 && slot.shellPluginId === 0;
	return PLUGINS.find(t => matchesId(t) && matchesName(t)) ?? PLUGINS.find(matchesId) ?? PLUGINS.find(matchesName) ?? null;
}
/** Names and units of the parameters of a plugin */
export const pluginParameters = (type: PluginType): readonly PluginParameterInfo[] => PLUGIN_PARAMETERS[type.name.replace(' (Legacy)', '')];

/** Creates the plugin of a slot with the parameters stored there, or returns null if it is not known. */
export function createPlugin(host: PluginHost, slot: MixPluginSlot, index: number): MixPlugin | null {
	const type = findPluginType(slot);
	if(!type) return null;
	// If only one of ID and name matched, make sure that both are up to date.
	slot.pluginId1 = type.id1;
	slot.pluginId2 = type.id2;
	slot.shellPluginId = 0;
	slot.libraryName = type.name;
	const plugin = type.create(host, slot, index);
	plugin.restoreParameters();
	return plugin;
}
