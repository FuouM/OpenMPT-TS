// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/EffectInfo.cpp and of the macro names in soundlib/MIDIMacros.cpp.

import * as D from '../defs.ts';
import type { MidiMacroConfig } from '../macros.ts';
import { type ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { effectLetter, specificationsOf, volEffectLetter } from '../specifications.ts';
import { ImpulseTrackerPortaVolCmd, ModEFxTable, S3MFineTuneTable } from '../tables.ts';
import { clamp, hex, muldivr } from '../util.ts';

/** An effect of the pattern effect column. Extended effects have one entry per sub-command. */
export interface EffectDescription {
	readonly command: number;
	/** 0xF0 for sub-commands that are selected by the first parameter digit, otherwise 0. */
	readonly paramMask: number;
	readonly paramValue: number;
	/** Module types that support the effect */
	readonly formats: number;
	readonly name: string;
}

const MODXM = D.MOD_TYPE_MOD | D.MOD_TYPE_XM;
const ITMPT = D.MOD_TYPE_IT | D.MOD_TYPE_MPT;
const S3MITMPT = D.MOD_TYPE_S3M | ITMPT;
const XMITMPT = D.MOD_TYPE_XM | ITMPT;
const NOMOD = D.MOD_TYPE_S3M | XMITMPT;
const ALL = -1;

const simple = (command: number, formats: number, name: string): EffectDescription => ({ command, paramMask: 0, paramValue: 0, formats, name });
const extended = (command: number, paramValue: number, formats: number, name: string): EffectDescription => ({ command, paramMask: 0xF0, paramValue, formats, name });

/** All effects, in the order of the effect list in the pattern editor. */
export const EFFECTS: readonly EffectDescription[] = [
	simple(D.CMD_ARPEGGIO, ALL, 'Arpeggio'),
	simple(D.CMD_PORTAMENTOUP, ALL, 'Portamento Up'),
	simple(D.CMD_PORTAMENTODOWN, ALL, 'Portamento Down'),
	simple(D.CMD_TONEPORTAMENTO, ALL, 'Tone Portamento'),
	simple(D.CMD_VIBRATO, ALL, 'Vibrato'),
	simple(D.CMD_TONEPORTAVOL, ALL, 'Volslide+Toneporta'),
	simple(D.CMD_VIBRATOVOL, ALL, 'VolSlide+Vibrato'),
	simple(D.CMD_TREMOLO, ALL, 'Tremolo'),
	simple(D.CMD_PANNING8, ALL, 'Set Panning'),
	simple(D.CMD_OFFSET, ALL, 'Set Offset'),
	simple(D.CMD_VOLUMESLIDE, ALL, 'Volume Slide'),
	simple(D.CMD_POSITIONJUMP, ALL, 'Position Jump'),
	simple(D.CMD_VOLUME, MODXM, 'Set Volume'),
	simple(D.CMD_PATTERNBREAK, ALL, 'Pattern Break'),
	simple(D.CMD_RETRIG, NOMOD, 'Retrigger Note'),
	simple(D.CMD_SPEED, ALL, 'Set Speed'),
	simple(D.CMD_TEMPO, ALL, 'Set Tempo'),
	simple(D.CMD_TREMOR, NOMOD, 'Tremor'),
	simple(D.CMD_CHANNELVOLUME, S3MITMPT, 'Set Channel Volume'),
	simple(D.CMD_CHANNELVOLSLIDE, S3MITMPT, 'Channel Volume Slide'),
	simple(D.CMD_GLOBALVOLUME, NOMOD, 'Set Global Volume'),
	simple(D.CMD_GLOBALVOLSLIDE, NOMOD, 'Global Volume Slide'),
	simple(D.CMD_KEYOFF, D.MOD_TYPE_XM, 'Key Off'),
	simple(D.CMD_FINEVIBRATO, S3MITMPT, 'Fine Vibrato'),
	simple(D.CMD_PANBRELLO, NOMOD, 'Panbrello'),
	simple(D.CMD_PANNINGSLIDE, NOMOD, 'Panning Slide'),
	simple(D.CMD_SETENVPOSITION, D.MOD_TYPE_XM, 'Envelope position'),
	simple(D.CMD_MIDI, NOMOD, 'MIDI Macro'),
	simple(D.CMD_SMOOTHMIDI, XMITMPT, 'Smooth MIDI Macro'),
	// Extended MOD/XM effects
	extended(D.CMD_MODCMDEX, 0x00, D.MOD_TYPE_MOD, 'Set Filter'),
	extended(D.CMD_MODCMDEX, 0x10, MODXM, 'Fine Porta Up'),
	extended(D.CMD_MODCMDEX, 0x20, MODXM, 'Fine Porta Down'),
	extended(D.CMD_MODCMDEX, 0x30, MODXM, 'Glissando Control'),
	extended(D.CMD_MODCMDEX, 0x40, MODXM, 'Vibrato Waveform'),
	extended(D.CMD_MODCMDEX, 0x50, MODXM, 'Set Finetune'),
	extended(D.CMD_MODCMDEX, 0x60, MODXM, 'Pattern Loop'),
	extended(D.CMD_MODCMDEX, 0x70, MODXM, 'Tremolo Waveform'),
	extended(D.CMD_MODCMDEX, 0x80, MODXM, 'Set Panning'),
	extended(D.CMD_MODCMDEX, 0x90, MODXM, 'Retrigger Note'),
	extended(D.CMD_MODCMDEX, 0xA0, MODXM, 'Fine Volslide Up'),
	extended(D.CMD_MODCMDEX, 0xB0, MODXM, 'Fine Volslide Down'),
	extended(D.CMD_MODCMDEX, 0xC0, MODXM, 'Note Cut'),
	extended(D.CMD_MODCMDEX, 0xD0, MODXM, 'Note Delay'),
	extended(D.CMD_MODCMDEX, 0xE0, MODXM, 'Pattern Delay'),
	extended(D.CMD_MODCMDEX, 0xF0, D.MOD_TYPE_XM, 'Set Active Macro'),
	extended(D.CMD_MODCMDEX, 0xF0, D.MOD_TYPE_MOD, 'Invert Loop'),
	// Extended S3M/IT effects
	extended(D.CMD_S3MCMDEX, 0x10, S3MITMPT, 'Glissando Control'),
	extended(D.CMD_S3MCMDEX, 0x20, D.MOD_TYPE_S3M, 'Set Finetune'),
	extended(D.CMD_S3MCMDEX, 0x30, S3MITMPT, 'Vibrato Waveform'),
	extended(D.CMD_S3MCMDEX, 0x40, S3MITMPT, 'Tremolo Waveform'),
	extended(D.CMD_S3MCMDEX, 0x50, S3MITMPT, 'Panbrello Waveform'),
	extended(D.CMD_S3MCMDEX, 0x60, S3MITMPT, 'Fine Pattern Delay'),
	extended(D.CMD_S3MCMDEX, 0x80, S3MITMPT, 'Set Panning'),
	extended(D.CMD_S3MCMDEX, 0xA0, ITMPT, 'Set High Offset'),
	extended(D.CMD_S3MCMDEX, 0xB0, S3MITMPT, 'Pattern Loop'),
	extended(D.CMD_S3MCMDEX, 0xC0, S3MITMPT, 'Note Cut'),
	extended(D.CMD_S3MCMDEX, 0xD0, S3MITMPT, 'Note Delay'),
	extended(D.CMD_S3MCMDEX, 0xE0, S3MITMPT, 'Pattern Delay'),
	extended(D.CMD_S3MCMDEX, 0xF0, ITMPT, 'Set Active Macro'),
	// XM extensions
	extended(D.CMD_XFINEPORTAUPDOWN, 0x10, D.MOD_TYPE_XM, 'Extra Fine Porta Up'),
	extended(D.CMD_XFINEPORTAUPDOWN, 0x20, D.MOD_TYPE_XM, 'Extra Fine Porta Down'),
	extended(D.CMD_XFINEPORTAUPDOWN, 0x50, D.MOD_TYPE_XM, 'Panbrello Waveform'),
	extended(D.CMD_XFINEPORTAUPDOWN, 0x60, D.MOD_TYPE_XM, 'Fine Pattern Delay'),
	extended(D.CMD_XFINEPORTAUPDOWN, 0x90, D.MOD_TYPE_XM, 'Sound Control'),
	extended(D.CMD_XFINEPORTAUPDOWN, 0xA0, D.MOD_TYPE_XM, 'Set High Offset'),
	// IT extensions
	extended(D.CMD_S3MCMDEX, 0x90, S3MITMPT, 'Sound Control'),
	extended(D.CMD_S3MCMDEX, 0x70, ITMPT, 'Instr. Control'),
	simple(D.CMD_DELAYCUT, D.MOD_TYPE_MPT, 'Note Delay and Cut'),
	simple(D.CMD_XPARAM, XMITMPT, 'Parameter Extension'),
	simple(D.CMD_NOTESLIDEUP, D.MOD_TYPE_IMF | D.MOD_TYPE_PTM, 'Note Slide Up'),
	simple(D.CMD_NOTESLIDEDOWN, D.MOD_TYPE_IMF | D.MOD_TYPE_PTM, 'Note Slide Down'),
	simple(D.CMD_NOTESLIDEUPRETRIG, D.MOD_TYPE_PTM, 'Note Slide Up + Retrigger Note'),
	simple(D.CMD_NOTESLIDEDOWNRETRIG, D.MOD_TYPE_PTM, 'Note Slide Down + Retrigger Note'),
	simple(D.CMD_REVERSEOFFSET, D.MOD_TYPE_PTM, 'Revert Sample + Offset'),
	simple(D.CMD_DBMECHO, D.MOD_TYPE_DBM, 'Echo Enable'),
	simple(D.CMD_OFFSETPERCENTAGE, D.MOD_TYPE_PLM, 'Offset (Percentage)'),
	simple(D.CMD_FINETUNE, D.MOD_TYPE_MPT, 'Finetune'),
	simple(D.CMD_FINETUNE_SMOOTH, D.MOD_TYPE_MPT, 'Finetune (Smooth)'),
	simple(D.CMD_DUMMY, 0, 'Empty'),
	simple(D.CMD_DIGIREVERSESAMPLE, 0, 'Reverse Sample'),
	simple(D.CMD_VOLUME8, 0, 'Set 8-bit Volume'),
	simple(D.CMD_HMN_MEGA_ARP, 0, 'His Master\'s Noise Mega-Arpeggio'),
	simple(D.CMD_MED_SYNTH_JUMP, 0, 'Synth Jump / MIDI Panning'),
	simple(D.CMD_AUTO_VOLUMESLIDE, 0, 'Automatic Volume Slide'),
	simple(D.CMD_AUTO_PORTAUP, 0, 'Automatic Portamento Up'),
	simple(D.CMD_AUTO_PORTADOWN, 0, 'Automatic Portamento Down'),
	simple(D.CMD_AUTO_PORTAUP_FINE, 0, 'Automatic Fine Portamento Up'),
	simple(D.CMD_AUTO_PORTADOWN_FINE, 0, 'Automatic Fine Portamento Down'),
	simple(D.CMD_AUTO_PORTAMENTO_FC, 0, 'Automatic Portamento (Future Composer)'),
	simple(D.CMD_TONEPORTA_DURATION, 0, 'Tone Portamento with Duration'),
	simple(D.CMD_VOLUMEDOWN_DURATION, 0, 'Channel Volume Down with Duration'),
	simple(D.CMD_VOLUMEDOWN_ETX, 0, 'ETX Volume Slide Down'),
];

/** Effects that can be entered in a module type. */
export const effectsOf = (type: number): EffectDescription[] => EFFECTS.filter(e => (e.formats & type) !== 0);

/** Finds the description of an effect, preferring one that applies to the module type. */
export function findEffect(type: number, command: number, param: number): EffectDescription | undefined {
	const matches = EFFECTS.filter(e => e.command === command && (param & e.paramMask) === e.paramValue);
	return matches.find(e => e.formats & type) ?? matches.at(-1);
}

/** Name such as `SDx: Note Delay`, or just `Note Delay` if the module type doesn't support the effect. */
export function effectName(type: number, effect: EffectDescription): string {
	if(!(effect.formats & type)) return effect.name;
	return `${effectLetter(specificationsOf(type), effect.command)}${effect.paramMask ? hex(effect.paramValue >> 4, 1) : 'x'}x: ${effect.name}`;
}

/** Changes a parameter so that it belongs to the effect: a delay with a parameter below D0 becomes D0. */
export function fitEffectParam(effect: EffectDescription, param: number): number {
	if(effect.paramMask) param = clamp(param, effect.paramValue, effect.paramValue + 15);
	return effect.command === D.CMD_MIDI || effect.command === D.CMD_SMOOTHMIDI ? Math.min(param, 0x7F) : param;
}

const isSlide = (command: number): boolean => command === D.CMD_VOLUMESLIDE || command === D.CMD_TONEPORTAVOL || command === D.CMD_VIBRATOVOL
	|| command === D.CMD_GLOBALVOLSLIDE || command === D.CMD_CHANNELVOLSLIDE || command === D.CMD_PANNINGSLIDE;

/** Range of the slider positions for the parameter of an effect, see {@link effectParamToSlider}. */
export function effectSliderRange(snd: SoundFile, effect: EffectDescription): [min: number, max: number] {
	const type = snd.m_nType, value = effect.paramValue;
	const amiga = (type & MODXM) !== 0;
	const [min, max] = effect.paramMask ? [value, value | 0x0F] : [0, 0xFF];
	if(isSlide(effect.command)) return [min, type & S3MITMPT ? 59 : 30];
	switch(effect.command) {
	case D.CMD_ARPEGGIO: return [amiga ? 1 : 0, max];
	case D.CMD_VOLUME:
	case D.CMD_CHANNELVOLUME: return [min, 64];
	case D.CMD_SPEED: return [1, amiga ? 0x1F : 0xFF];
	case D.CMD_TEMPO: return [amiga ? 0x20 : 0, max];
	case D.CMD_PANNING8: return [min, type & D.MOD_TYPE_S3M ? 0x81 : 0xFF];
	case D.CMD_GLOBALVOLUME: return [min, type & ITMPT ? 128 : 64];
	case D.CMD_MODCMDEX: return [min, value === 0x40 || value === 0x70 ? value | 0x07 : value === 0 ? 1 : max];
	case D.CMD_S3MCMDEX:
		if(value < 0x30 || value > 0x50) return [min, max];
		return [min, value | (snd.m_playBehaviour[D.kITVibratoTremoloPanbrello] || type === D.MOD_TYPE_S3M ? 0x03 : 0x07)];
	case D.CMD_PATTERNBREAK: return [min, type & (MODXM | D.MOD_TYPE_S3M) ? 63 : max];
	default: return [min, max];
	}
}

/** Slider position of a parameter. Slides are arranged from the fastest down to the fastest up slide. */
export function effectParamToSlider(type: number, effect: EffectDescription, param: number): number {
	const lo = param & 0x0F, hi = param >> 4;
	if(effect.paramMask) return lo | effect.paramValue;
	if(isSlide(effect.command)) {
		if(!(type & S3MITMPT)) return lo ? 15 - lo : hi + 15;
		if(!param) return 29;
		if(lo === 0x0F && hi) return 29 + hi;
		if(hi === 0x0F && lo) return 29 - lo;
		return lo ? 15 - lo : hi + 44;
	}
	if(effect.command === D.CMD_PANNING8 && type === D.MOD_TYPE_S3M) return param === 0xA4 ? 0x81 : Math.min(param, 0x80);
	return param;
}

/** Inverse of {@link effectParamToSlider}. */
export function sliderToEffectParam(type: number, effect: EffectDescription, pos: number): number {
	if(effect.paramMask) return pos | effect.paramValue;
	if(isSlide(effect.command)) {
		if(pos < 15) return 15 - pos;
		if(!(type & S3MITMPT)) return (pos - 15) << 4;
		if(pos < 29) return (29 - pos) | 0xF0;
		if(pos === 29) return 0;
		return pos <= 44 ? ((pos - 29) << 4) | 0x0F : (Math.min(pos, 59) - 44) << 4;
	}
	if(effect.command === D.CMD_PANNING8 && type === D.MOD_TYPE_S3M) return pos <= 0x80 ? pos : 0xA4;
	return pos;
}

// ---------------------------------------------------------------- Parameter descriptions

function formatPanning(value: number, center: number, asHex = false): string {
	const s = asHex ? hex(value, 1) : String(value);
	return value === center ? `${s} (Center)` : `${s} (${Math.abs(value - center)} ${value < center ? 'L' : 'R'})`;
}

const thousands = (v: number): string => String(v).replace(/\B(?=(\d{3})+$)/g, ',');

const RETRIG_VOLUMES = ['*1', '-1', '-2', '-4', '-8', '-16', '*0.66', '*0.5', '*1', '+1', '+2', '+4', '+8', '+16', '*1.5', '*2'];
const WAVEFORMS = ['sine wave', 'ramp down', 'square wave', 'random'];
const SOUND_CONTROL: Readonly<Record<number, string>> = {
	0: 'Surround Off', 1: 'Surround On', 8: 'Reverb Off', 9: 'Reverb On', 10: 'Center surround', 11: 'Quad surround',
	12: 'Global filters', 13: 'Local filters', 14: 'Play Forward', 15: 'Play Backward',
};
const INSTRUMENT_CONTROL = [
	'Past note cut', 'Past note off', 'Past note fade', 'NNA note cut', 'NNA continue', 'NNA note off', 'NNA note fade',
	'Volume Env Off', 'Volume Env On', 'Pan Env Off', 'Pan Env On', 'Pitch Env Off', 'Pitch Env On', 'Force Pitch Env', 'Force Filter Env',
];

function describeS3MExtended(snd: SoundFile, param: number): string {
	const x = param & 0x0F;
	switch(param & 0xF0) {
	case 0x10: return x ? 'semitones' : 'smooth';
	case 0x20: return `${S3MFineTuneTable[x]}Hz`;
	case 0x30:
	case 0x40:
	case 0x50:
		if(x > 7 || (x > 3 && snd.m_playBehaviour[D.kITVibratoTremoloPanbrello])) return 'ignore';
		return WAVEFORMS[x & 3] + (x > 3 ? ' (cont.)' : '');
	case 0x60: return `${x} ticks`;
	case 0x80: return formatPanning(x, x < 8 ? 8 : 7);
	case 0xA0: return `+ ${x * 0x10000} samples`;
	case 0xB0: return x ? `${x} times` : 'loop start';
	case 0xC0:
	case 0xD0: return x === 1 || (x === 0 && (snd.m_nType & ITMPT)) ? '1 tick' : `${x} ticks`;
	case 0xE0: return `${x} rows`;
	case 0xF0: return macroName(snd.m_MidiCfg, x);
	default: return String(x);
	}
}

function describeMODExtended(snd: SoundFile, param: number): string {
	const x = param & 0x0F, isXM = snd.m_nType === D.MOD_TYPE_XM;
	switch(param & 0xF0) {
	case 0x00: return x & 1 ? 'LED Filter Off' : 'LED Filter On';
	case 0x10:
	case 0x20:
	case 0xA0:
	case 0xB0: return !x && isXM ? 'continue' : String(x);
	case 0x30: return x ? 'semitones' : 'smooth';
	case 0x40:
	case 0x70: return WAVEFORMS[Math.min(x & 3, 2)] + (x & 4 ? ' (cont.)' : '');
	case 0x50: return String(isXM ? (x - 8) * 16 : x > 7 ? x - 16 : x);
	case 0x60: return x ? `${x} times` : 'loop start';
	case 0x80: return formatPanning(x, x < 8 ? 8 : 7);
	case 0x90: return `speed ${x}`;
	case 0xC0:
	case 0xD0: return `${x} ticks`;
	case 0xE0: return `${x} rows`;
	default:
		if(isXM) return macroName(snd.m_MidiCfg, x);
		return x ? `Speed ${x} (${ModEFxTable[x]})` : 'Stop';
	}
}

function describeSlide(type: number, command: number, param: number): string {
	const lo = param & 0x0F, hi = param >> 4;
	let plus = '+', minus = '-';
	if(command === D.CMD_PANNINGSLIDE) [plus, minus] = type === D.MOD_TYPE_XM ? ['-> ', '<- '] : ['<- ', '-> '];
	if(!param) return 'continue';
	if((type & S3MITMPT) && lo === 0x0F && hi) return `fine ${plus}${hi}`;
	if((type & S3MITMPT) && hi === 0x0F && lo) return `fine ${minus}${lo}`;
	if(lo && hi) return 'undefined';
	return lo ? `${minus}${lo}` : `${plus}${hi}`;
}

/**
 * Describes the effect of a cell including its parameter, such as `Volume Slide: fine +3`.
 * @param param value of the parameter if it is extended by the following rows
 * @param channel pattern channel whose active macro is described by macro effects
 * @returns undefined if there is no effect
 */
export function describeEffect(snd: SoundFile, m: ModCommand, param = m.param, channel?: number): string | undefined {
	const type = snd.m_nType;
	const effect = findEffect(type, m.command, param & 0xFF);
	if(!effect) return undefined;
	const lo = param & 0x0F, hi = param >> 4;
	const named = (s: string | number): string => `${effect.name}: ${s}`;

	if(isSlide(effect.command)) {
		if(effect.command === D.CMD_VOLUMESLIDE && type === D.MOD_TYPE_MOD && !param) return named('ignore');
		return named(describeSlide(type, effect.command, param));
	}
	switch(effect.command) {
	case D.CMD_ARPEGGIO:
		return named(param ? `note+${hi} note+${lo}` : type & MODXM ? 'ignore' : 'continue');
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN: {
		if(!param) return named(type === D.MOD_TYPE_MOD ? 'ignore' : 'continue');
		const sign = effect.command === D.CMD_PORTAMENTOUP ? '+' : '-';
		const combined = snd.UseCombinedPortamentoCommands();
		if(combined && (param & 0xF0) === 0xF0) return named(`fine ${sign}${lo}`);
		if(combined && (param & 0xF0) === 0xE0) return named(`extra fine ${sign}${lo}`);
		return named(sign + param);
	}
	case D.CMD_TONEPORTAMENTO:
		return named(param ? `speed ${param}` : 'continue');
	case D.CMD_VIBRATO:
	case D.CMD_TREMOLO:
	case D.CMD_PANBRELLO:
	case D.CMD_FINEVIBRATO:
		return named(param ? `speed=${hi || 'continue'} depth=${lo || 'continue'}` : 'continue');
	case D.CMD_SPEED:
		return named(`${param} ticks/row`);
	case D.CMD_TEMPO:
		return named(param === 0 ? 'continue' : param < 0x10 ? `-${lo} bpm (slower)` : param < 0x20 ? `+${lo} bpm (faster)` : `${param} bpm`);
	case D.CMD_PANNING8:
		if(type === D.MOD_TYPE_S3M && param === 0xA4) return named('Surround');
		return named(formatPanning(param, type === D.MOD_TYPE_S3M ? 0x40 : 0x80));
	case D.CMD_RETRIG:
		return named(`${hi === 0 && type === D.MOD_TYPE_XM ? 'continue' : `vol ${RETRIG_VOLUMES[hi & 0x0F]}`} speed ${lo}`);
	case D.CMD_PATTERNBREAK:
		return `Break to row ${param}`;
	case D.CMD_POSITIONJUMP:
		return `Jump to position ${param}`;
	case D.CMD_OFFSET:
		if(m.volcmd === D.VOLCMD_OFFSET && m.vol === 0) return `Percentage: ${muldivr(m.param, 100, 256)}%`;
		if(!param && m.volcmd !== D.VOLCMD_OFFSET) return named('continue');
		if(m.volcmd === D.VOLCMD_OFFSET && m.isNote() && m.instr) {
			const smp = snd.GetSampleIndex(m.note, m.instr);
			if(smp > 0 && smp <= snd.m_nSamples) param += snd.Samples[smp].cues[m.vol - 1] ?? 0;
		}
		return `Set Offset to ${thousands(param)}`;
	case D.CMD_CHANNELVOLUME:
	case D.CMD_GLOBALVOLUME: {
		const max = effectSliderRange(snd, effect)[1];
		return named((type & S3MITMPT) && param > max ? 'undefined' : Math.min(param, max));
	}
	case D.CMD_TREMOR: {
		if(!param) return named('continue');
		const old = (snd.m_SongFlags & D.SONG_ITOLDEFFECTS) !== 0 || type === D.MOD_TYPE_XM;
		return named(`ontime ${old ? hi + 1 : hi || 1}, offtime ${old ? lo + 1 : lo || 1}`);
	}
	case D.CMD_SETENVPOSITION:
		return named(`Tick ${param}`);
	case D.CMD_MIDI:
	case D.CMD_SMOOTHMIDI: {
		if(param >= 0x80) return `Fixed Macro Z${hex(param, 2)}`;
		if(channel === undefined) return `SFx MIDI Macro z=${hex(param, 2)} (${param})`;
		const macro = snd.m_PlayState.Chn[channel].nActiveMacro;
		return `SFx MIDI Macro z=${param} (SF${hex(macro, 1)}: ${macroName(snd.m_MidiCfg, macro)})`;
	}
	case D.CMD_DELAYCUT:
		return `Note delay: ${hi}, cut after ${lo} ticks`;
	case D.CMD_FINETUNE:
	case D.CMD_FINETUNE_SMOOTH: {
		const instrument = (m.instr ? snd.Instruments[m.instr] : null) ?? (channel === undefined ? null : snd.m_PlayState.Chn[channel].pModInstrument);
		const unit = instrument || !snd.m_nInstruments ? ' cents' : '';
		const value = (param - 0x8000) * (instrument?.midiPWD ?? 1) / 327.68;
		return `Finetune${effect.command === D.CMD_FINETUNE ? '' : ' (Smooth)'}: ${param >= 0x8000 ? '+' : ''}${Number(value.toPrecision(6))}${unit}`;
	}
	}
	if(!effect.paramMask) return named(param);
	if(effect.command === D.CMD_MODCMDEX) return named(describeMODExtended(snd, param));
	const sub = hex(param & 0xFF, 2);
	if(effect.paramValue === 0x90) return named(`${sub}: ${SOUND_CONTROL[lo] ?? 'undefined'}`);
	if(effect.paramValue === 0x70) return named(`${sub}: ${(lo < 13 || type === D.MOD_TYPE_MPT ? INSTRUMENT_CONTROL[lo] : undefined) ?? 'undefined'}`);
	return named(effect.command === D.CMD_S3MCMDEX ? describeS3MExtended(snd, param) : lo);
}

// ---------------------------------------------------------------- Volume column

export interface VolumeCommandDescription {
	readonly volcmd: number;
	readonly formats: number;
	readonly name: string;
}

const volume = (volcmd: number, formats: number, name: string): VolumeCommandDescription => ({ volcmd, formats, name });

export const VOLUME_COMMANDS: readonly VolumeCommandDescription[] = [
	volume(D.VOLCMD_VOLUME, NOMOD, 'Set Volume'),
	volume(D.VOLCMD_PANNING, NOMOD, 'Set Panning'),
	volume(D.VOLCMD_VOLSLIDEUP, XMITMPT, 'Volume slide up'),
	volume(D.VOLCMD_VOLSLIDEDOWN, XMITMPT, 'Volume slide down'),
	volume(D.VOLCMD_FINEVOLUP, XMITMPT, 'Fine volume up'),
	volume(D.VOLCMD_FINEVOLDOWN, XMITMPT, 'Fine volume down'),
	volume(D.VOLCMD_VIBRATOSPEED, D.MOD_TYPE_XM, 'Vibrato speed'),
	volume(D.VOLCMD_VIBRATODEPTH, XMITMPT, 'Vibrato depth'),
	volume(D.VOLCMD_PANSLIDELEFT, D.MOD_TYPE_XM, 'Pan slide left'),
	volume(D.VOLCMD_PANSLIDERIGHT, D.MOD_TYPE_XM, 'Pan slide right'),
	volume(D.VOLCMD_TONEPORTAMENTO, XMITMPT, 'Tone portamento'),
	volume(D.VOLCMD_PORTAUP, ITMPT, 'Portamento up'),
	volume(D.VOLCMD_PORTADOWN, ITMPT, 'Portamento down'),
	volume(D.VOLCMD_PLAYCONTROL, 0, 'Play Control'),
	volume(D.VOLCMD_OFFSET, D.MOD_TYPE_MPT, 'Sample Cue'),
];

/** Name such as `v: Set Volume`. */
export const volumeCommandName = (type: number, command: VolumeCommandDescription): string =>
	`${volEffectLetter(specificationsOf(type), command.volcmd)}: ${command.name}`;

/** Largest slider position of a volume command. Panning is entered in steps of 4 in XM. */
export function volumeSliderMax(type: number, volcmd: number): number {
	const isXM = type === D.MOD_TYPE_XM;
	return volcmd === D.VOLCMD_VOLUME || (volcmd === D.VOLCMD_PANNING && !isXM) ? 64 : isXM ? 15 : 9;
}
export const volumeParamToSlider = (type: number, volcmd: number, vol: number): number =>
	(volcmd === D.VOLCMD_PANNING && type === D.MOD_TYPE_XM ? vol >> 2 : vol);
export const sliderToVolumeParam = (type: number, volcmd: number, pos: number): number =>
	Math.min(volcmd === D.VOLCMD_PANNING && type === D.MOD_TYPE_XM ? pos * 4 : pos, 64);

const PLAY_CONTROL = ['Pause Playback', 'Continue Playback', 'Play Forward', 'Play Backward', 'Switch Play Direction', 'Store Offset', 'Play From Offset'];

function describeVolumeParam(snd: SoundFile, m: ModCommand, asHex: boolean): string {
	const type = snd.m_nType, { vol, volcmd } = m;
	const value = asHex ? hex(vol, 1) : String(vol);
	switch(volcmd) {
	case D.VOLCMD_VOLUME:
		return asHex ? `${value} (${vol})` : value;
	case D.VOLCMD_PANNING:
		return formatPanning(vol, 32, asHex);
	case D.VOLCMD_VOLSLIDEUP:
	case D.VOLCMD_VOLSLIDEDOWN:
	case D.VOLCMD_FINEVOLUP:
	case D.VOLCMD_FINEVOLDOWN:
		if(!vol && type !== D.MOD_TYPE_XM) return 'continue';
		return (volcmd === D.VOLCMD_VOLSLIDEUP || volcmd === D.VOLCMD_FINEVOLUP ? '+' : '-') + value;
	case D.VOLCMD_PORTAUP:
	case D.VOLCMD_PORTADOWN:
	case D.VOLCMD_TONEPORTAMENTO: {
		if(!vol) return 'continue';
		const [command, param] = volcmd === D.VOLCMD_PORTAUP ? [D.CMD_PORTAMENTOUP, vol << 2]
			: volcmd === D.VOLCMD_PORTADOWN ? [D.CMD_PORTAMENTODOWN, vol << 2]
			: [D.CMD_TONEPORTAMENTO, type === D.MOD_TYPE_XM ? vol << 4 : ImpulseTrackerPortaVolCmd[vol & 0x0F]];
		return `${value} (${effectLetter(specificationsOf(type), command)}${hex(param & 0xFF, 2)})`;
	}
	case D.VOLCMD_OFFSET: {
		if(!vol) return m.command === D.CMD_OFFSET ? `Percentage: ${muldivr(m.param, 100, 256)}%` : 'continue';
		const smp = m.isNote() ? snd.Instruments[m.instr]?.Keyboard[m.note - D.NOTE_MIN] ?? m.instr : m.instr;
		const sample = smp > 0 && smp <= snd.m_nSamples ? snd.Samples[smp] : undefined;
		const cue = sample?.cues[vol - 1];
		return `Cue ${vol}: ${cue === undefined ? 'unknown' : cue < sample!.nLength ? thousands(cue) : 'unused'}`;
	}
	case D.VOLCMD_PLAYCONTROL:
		return PLAY_CONTROL[vol] ?? 'unused';
	default:
		return value;
	}
}

/** Describes the volume column of a cell, such as `Fine volume up: +3`. Undefined if it is empty. */
export function describeVolumeCommand(snd: SoundFile, m: ModCommand, asHex = false): string | undefined {
	const command = VOLUME_COMMANDS.find(c => c.volcmd === m.volcmd);
	return command && `${command.name}: ${describeVolumeParam(snd, m, asHex)}`;
}

// ---------------------------------------------------------------- MIDI macros

export type ParameteredMacro = 'unused' | 'cutoff' | 'resonance' | 'filterMode' | 'dryWet' | 'pluginParameter' | 'midiCC'
	| 'channelAftertouch' | 'polyAftertouch' | 'pitch' | 'programChange' | 'custom';
export type FixedMacro = 'unused' | 'resonance4bit' | 'resonance7bit' | 'cutoff' | 'filterMode' | 'resonanceFilterMode'
	| 'channelAftertouch' | 'polyAftertouch' | 'pitch' | 'programChange' | 'custom';

export const PARAMETERED_MACROS: Readonly<Record<ParameteredMacro, string>> = {
	unused: 'Unused', cutoff: 'Set Filter Cutoff', resonance: 'Set Filter Resonance', filterMode: 'Set Filter Mode',
	dryWet: 'Set Plugin Dry/Wet Ratio', pluginParameter: 'Control Plugin Parameter...', midiCC: 'MIDI CC...',
	channelAftertouch: 'Channel Aftertouch', polyAftertouch: 'Polyphonic Aftertouch', pitch: 'Pitch Bend',
	programChange: 'MIDI Program Change', custom: 'Custom',
};
export const FIXED_MACROS: Readonly<Record<FixedMacro, string>> = {
	unused: 'Unused', resonance4bit: 'Z80 - Z8F controls Resonant Filter Resonance', resonance7bit: 'Z80 - ZFF controls Resonant Filter Resonance',
	cutoff: 'Z80 - ZFF controls Resonant Filter Cutoff', filterMode: 'Z80 - ZFF controls Resonant Filter Mode',
	resonanceFilterMode: 'Z80 - Z9F controls Resonance + Filter Mode', channelAftertouch: 'Z80 - ZFF controls Channel Aftertouch',
	polyAftertouch: 'Z80 - ZFF controls Polyphonic Aftertouch', pitch: 'Z80 - ZFF controls Pitch Bend',
	programChange: 'Z80 - ZFF controls MIDI Program Change', custom: 'Custom',
};

const SFX_MACROS: Readonly<Partial<Record<ParameteredMacro, string>>> = {
	unused: '', cutoff: 'F0F000z', resonance: 'F0F001z', filterMode: 'F0F002z', dryWet: 'F0F003z',
	channelAftertouch: 'Dcz', polyAftertouch: 'Acnz', pitch: 'Ec00z', programChange: 'Ccz',
};

/** Macro text of a preset. `param` is the number of the plugin parameter or MIDI controller. */
export function createParameteredMacro(kind: Exclude<ParameteredMacro, 'custom'>, param = 0): string {
	if(kind === 'midiCC') return `Bc${hex(param & 0x7F, 2)}z`;
	if(kind === 'pluginParameter') return `F0F${hex(Math.min(param, 0x17F) + 0x80, 3)}z`;
	return SFX_MACROS[kind]!;
}

/** Texts of the 128 fixed macros Z80 to ZFF for a preset. */
export function createFixedMacros(kind: Exclude<FixedMacro, 'custom'>): string[] {
	return Array.from({ length: 128 }, (_, i) => {
		const v = hex(i, 2), v8 = hex((i & 0x0F) * 8, 2);
		switch(kind) {
		case 'unused': return '';
		case 'resonance4bit': return i < 16 ? `F0F001${v8}` : '';
		case 'resonance7bit': return `F0F001${v}`;
		case 'cutoff': return `F0F000${v}`;
		case 'filterMode': return `F0F002${v}`;
		case 'resonanceFilterMode': return i < 16 ? `F0F001${v8}` : i < 32 ? `F0F002${v8}` : '';
		case 'channelAftertouch': return `Dc${v}`;
		case 'polyAftertouch': return `Acn${v}`;
		case 'pitch': return `Ec00${v}`;
		case 'programChange': return `Cc${v}`;
		}
	});
}

/** Recognizes the preset of a parametered macro. `param` is the plugin parameter or MIDI controller. */
export function parameteredMacroType(config: MidiMacroConfig, index: number): { kind: ParameteredMacro; param: number } {
	const macro = config.SFx[index].replace(/[^0-9A-Fabchmnopsuvxyz]/g, '');
	const kind = (Object.keys(SFX_MACROS) as ParameteredMacro[]).find(k => SFX_MACROS[k] === macro);
	if(kind) return { kind, param: 0 };
	let match = /^Bc([0-7][0-9A-F])z$/.exec(macro);
	if(match) return { kind: 'midiCC', param: parseInt(match[1], 16) };
	match = /^F0F([01][0-9A-F]{2})z$/.exec(macro);
	const param = match ? parseInt(match[1], 16) - 0x80 : -1;
	return param >= 0 ? { kind: 'pluginParameter', param } : { kind: 'custom', param: 0 };
}

/** Recognizes the preset of the fixed macros. */
export function fixedMacroType(config: MidiMacroConfig): FixedMacro {
	const kinds = (Object.keys(FIXED_MACROS) as FixedMacro[]).filter((k): k is Exclude<FixedMacro, 'custom'> => k !== 'custom');
	return kinds.find(kind => createFixedMacros(kind).every((macro, i) => macro === config.Zxx[i])) ?? 'custom';
}

/** Description of a parametered macro including its parameter. */
export function macroName(config: MidiMacroConfig, index: number): string {
	const { kind, param } = parameteredMacroType(config, index);
	return kind === 'pluginParameter' ? `Param ${param}` : kind === 'midiCC' ? `MIDI CC ${param}` : PARAMETERED_MACROS[kind];
}
