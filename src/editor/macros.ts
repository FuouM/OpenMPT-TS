// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/MIDIMacroDialog.cpp.

import * as D from '../defs.ts';
import { findPluginType, pluginParameters } from '../plugins/manager.ts';
import type { SoundFile } from '../module.ts';
import { fail, type SongDocument } from './document.ts';
import { createFixedMacros, createParameteredMacro, type FixedMacro, macroName, type ParameteredMacro, parameteredMacroType } from './effectinfo.ts';
import type { EditOptions } from './undo.ts';

export const MAX_MACRO_LENGTH = 31;
/** Highest plugin parameter that a macro can control */
export const MAX_MACRO_PARAMETER = 383;

/** Meaning of the characters in a macro */
export const MACRO_LETTERS: readonly (readonly [letters: string, meaning: string])[] = [
	['0–9, A–F', 'Hexadecimal digits of the MIDI message'], ['c', 'MIDI channel (one digit)'], ['n', 'Note'], ['v', 'Note velocity'], ['u', 'Computed note volume'],
	['x', 'Note panning'], ['y', 'Computed panning'], ['a', 'High byte of the bank'], ['b', 'Low byte of the bank'], ['p', 'Program'], ['h', 'Pattern channel'],
	['m', 'Direction of a ping-pong loop'], ['o', 'Last sample offset (Oxx)'], ['s', 'SysEx checksum'], ['z', 'Parameter of the effect'],
];

const CONTROLLERS: Readonly<Record<number, string>> = {
	0: 'Bank Select', 1: 'Modulation Wheel', 2: 'Breath Controller', 4: 'Foot Pedal', 5: 'Portamento Time', 6: 'Data Entry', 7: 'Volume', 8: 'Balance', 10: 'Pan Position', 11: 'Expression',
	12: 'Effect Control 1', 13: 'Effect Control 2', 16: 'General Purpose Slider 1', 17: 'General Purpose Slider 2', 18: 'General Purpose Slider 3', 19: 'General Purpose Slider 4',
	64: 'Hold Pedal', 65: 'Portamento', 66: 'Sustenuto Pedal', 67: 'Soft Pedal', 68: 'Legato Pedal', 69: 'Hold 2 Pedal', 70: 'Sound Variation', 71: 'Sound Timbre', 72: 'Sound Release Time',
	73: 'Sound Attack Time', 74: 'Sound Brightness', 75: 'Sound Control 6', 76: 'Sound Control 7', 77: 'Sound Control 8', 78: 'Sound Control 9', 79: 'Sound Control 10',
	80: 'General Purpose Button 1', 81: 'General Purpose Button 2', 82: 'General Purpose Button 3', 83: 'General Purpose Button 4',
	91: 'Effects Level', 92: 'Tremolo Level', 93: 'Chorus Level', 94: 'Celeste Level', 95: 'Phaser Level', 96: 'Data Button Increment', 97: 'Data Button Decrement',
	98: 'Non-Registered Parameter (Fine)', 99: 'Non-Registered Parameter', 100: 'Registered Parameter (Fine)', 101: 'Registered Parameter',
	120: 'All Sound Off', 121: 'All Controllers Off', 122: 'Local Keyboard', 123: 'All Notes Off', 124: 'Omni Mode Off', 125: 'Omni Mode On', 126: 'Mono Operation', 127: 'Poly Operation',
};
/** Name of a MIDI controller, or an empty string if it has none */
export function controllerName(controller: number): string {
	const coarse = controller >= 32 && controller < 64 ? CONTROLLERS[controller - 32] : undefined;
	return CONTROLLERS[controller] ?? (coarse && !/Slider/.test(coarse) ? `${coarse} (Fine)` : '');
}

/** Returns a message if a macro is not valid. */
export function checkMacro(macro: string): string | null {
	if(macro.length > MAX_MACRO_LENGTH) return `Macros can only have ${MAX_MACRO_LENGTH} characters.`;
	const invalid = /[^0-9A-Fabchmnopsuvxyz ]/.exec(macro)?.[0];
	if(invalid) return /[def]/.test(invalid) ? 'Hexadecimal digits must be uppercase.' : `“${invalid}” is not allowed in macros.`;
	return null;
}

export interface MacroChanges {
	/** Texts of parametered macros SF0 to SFF */
	parametered?: Readonly<Record<number, string>>;
	/** Texts of fixed macros, where 0 is Z80 and 127 is ZFF */
	fixed?: Readonly<Record<number, string>>;
}

/** Changes macros of the song. Throws an error if one of them is not valid. */
export function setMacros(doc: SongDocument, { parametered = {}, fixed = {} }: MacroChanges, options?: EditOptions): void {
	const config = doc.snd.m_MidiCfg;
	if(!(doc.snd.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_IT | D.MOD_TYPE_MPT))) fail(`The ${doc.formatName} format does not support macros.`);
	for(const [list, count] of [[parametered, 16], [fixed, 128]] as const) {
		for(const [index, macro] of Object.entries(list)) {
			if(!(Number(index) >= 0 && Number(index) < count)) fail(`Macro ${index} does not exist.`);
			const message = checkMacro(macro);
			if(message) fail(message);
		}
	}
	doc.edit('Change Macros', 'song', () => {
		for(const [index, macro] of Object.entries(parametered)) config.SFx[Number(index)] = macro;
		for(const [index, macro] of Object.entries(fixed)) config.Zxx[Number(index)] = macro;
	}, options);
}
/** Uses a preset for a parametered macro. `param` is the plugin parameter or MIDI controller. */
export const setParameteredMacro = (doc: SongDocument, index: number, kind: Exclude<ParameteredMacro, 'custom'>, param = 0): void =>
	setMacros(doc, { parametered: { [index]: createParameteredMacro(kind, param) } });
/** Uses a preset for all fixed macros. */
export const setFixedMacros = (doc: SongDocument, kind: Exclude<FixedMacro, 'custom'>): void => setMacros(doc, { fixed: { ...createFixedMacros(kind) } });
/** Restores the macros of a new song. */
export const resetMacros = (doc: SongDocument): void => doc.edit('Reset Macros', 'song', () => doc.snd.m_MidiCfg.reset());

export interface MacroTarget { plugin: number; name: string }
/** Names of the parameter that a macro controls in each plugin of the song. Slots are numbered from 0. */
export function macroTargets(snd: SoundFile, index: number): MacroTarget[] {
	const { kind, param } = parameteredMacroType(snd.m_MidiCfg, index);
	if(kind !== 'pluginParameter') return [];
	return snd.m_MixPlugins.flatMap((slot, plugin) => {
		const type = slot?.isValid() ? findPluginType(slot) : null, name = type && pluginParameters(type)[param]?.name;
		return name ? [{ plugin, name }] : [];
	});
}
/** Like {@link macroName}, but with the name of the plugin parameter or controller. `plugin` (starting at 0) is the one that receives the macro. */
export function describeMacro(snd: SoundFile, index: number, plugin?: number): string {
	const name = macroName(snd.m_MidiCfg, index), { kind, param } = parameteredMacroType(snd.m_MidiCfg, index);
	const targets = macroTargets(snd, index), target = plugin === undefined ? targets[0] : targets.find(t => t.plugin === plugin);
	const detail = kind === 'midiCC' ? controllerName(param) : target?.name;
	return detail ? `${name}: ${detail}` : name;
}
