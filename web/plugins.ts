// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Names of plugins and their parameters in lists.

import type { MixPluginSlot } from '../src/mixplugin.ts';
import { findPluginType, pluginParameters, type PluginType } from '../src/plugins/manager.ts';
import type { App } from './app.ts';

/** More readable names than those stored in files */
const LABELS: Readonly<Record<string, string>> = { I3DL2Reverb: 'I3DL2 Reverb', ParamEq: 'Parametric Equalizer', WavesReverb: 'Waves Reverb', LFO: 'LFO (controls another plugin)' };
export const pluginLabel = (type: PluginType): string => LABELS[type.name] ?? type.name;

export const pluginType = (slot: MixPluginSlot | null | undefined): PluginType | null => (slot?.isValid() ? findPluginType(slot) : null);
export function pluginName(app: App, slot: MixPluginSlot | null | undefined): string {
	if(!slot?.isValid()) return '';
	const type = pluginType(slot);
	return app.text(slot.name) || (type && pluginLabel(type)) || app.text(slot.libraryName) || 'Unknown';
}
/** Choices for lists in which a plugin is selected. Slots are numbered from 1. */
export function pluginOptions(app: App, none: string, from = 0): (readonly [string, string])[] {
	return [['0', none], ...app.snd.m_MixPlugins.flatMap((slot, i) => (slot?.isValid() && i >= from ? [[String(i + 1), `${i + 1}: ${pluginName(app, slot)}`] as const] : []))];
}
/** Parameters of the plugin in a slot (starting at 0) */
export function parameterOptions(app: App, slot: number): (readonly [string, string])[] {
	const type = pluginType(app.snd.m_MixPlugins[slot]);
	return type ? pluginParameters(type).map((p, i) => [String(i), `${i}: ${p.name}`] as const) : [];
}
