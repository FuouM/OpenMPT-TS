// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the effect categories of soundlib/modcommand.cpp.

import * as D from '../src/defs.ts';

export type EffectType = 'normal' | 'volume' | 'panning' | 'pitch' | 'global';

const PITCH = [
	D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO, D.CMD_VIBRATO, D.CMD_FINEVIBRATO, D.CMD_XFINEPORTAUPDOWN, D.CMD_FINETUNE,
	D.CMD_FINETUNE_SMOOTH, D.CMD_NOTESLIDEUP, D.CMD_NOTESLIDEDOWN, D.CMD_NOTESLIDEUPRETRIG, D.CMD_NOTESLIDEDOWNRETRIG, D.CMD_AUTO_PORTAUP,
	D.CMD_AUTO_PORTADOWN, D.CMD_AUTO_PORTAUP_FINE, D.CMD_AUTO_PORTADOWN_FINE, D.CMD_AUTO_PORTAMENTO_FC, D.CMD_TONEPORTA_DURATION,
];
const VOLUME = [
	D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO, D.CMD_VOLUMESLIDE, D.CMD_VOLUME, D.CMD_CHANNELVOLUME, D.CMD_CHANNELVOLSLIDE, D.CMD_VOLUME8,
	D.CMD_AUTO_VOLUMESLIDE, D.CMD_VOLUMEDOWN_DURATION, D.CMD_VOLUMEDOWN_ETX,
];
const TYPES = new Map<number, EffectType>([
	...PITCH.map(c => [c, 'pitch'] as const), ...VOLUME.map(c => [c, 'volume'] as const),
	...[D.CMD_PANNING8, D.CMD_PANBRELLO, D.CMD_PANNINGSLIDE].map(c => [c, 'panning'] as const),
	...[D.CMD_POSITIONJUMP, D.CMD_PATTERNBREAK, D.CMD_SPEED, D.CMD_TEMPO, D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE].map(c => [c, 'global'] as const),
]);

export function effectType(command: number, param: number): EffectType {
	const sub = param >> 4;
	if(command === D.CMD_S3MCMDEX) return sub === 1 || sub === 2 || sub === 3 ? 'pitch' : sub === 4 || sub === 0xC ? 'volume' : sub === 5 || sub === 8 ? 'panning' : sub === 6 || sub === 0xB || sub === 0xE ? 'global' : 'normal';
	if(command === D.CMD_MODCMDEX) return sub >= 1 && sub <= 5 ? 'pitch' : sub === 7 || (sub >= 0xA && sub <= 0xC) ? 'volume' : sub === 8 ? 'panning' : sub === 6 || sub === 0xE ? 'global' : 'normal';
	return TYPES.get(command) ?? 'normal';
}
export function volumeType(volcmd: number): EffectType {
	switch(volcmd) {
	case D.VOLCMD_PANNING: case D.VOLCMD_PANSLIDELEFT: case D.VOLCMD_PANSLIDERIGHT: return 'panning';
	case D.VOLCMD_VIBRATOSPEED: case D.VOLCMD_VIBRATODEPTH: case D.VOLCMD_TONEPORTAMENTO: case D.VOLCMD_PORTAUP: case D.VOLCMD_PORTADOWN: return 'pitch';
	case D.VOLCMD_PLAYCONTROL: case D.VOLCMD_OFFSET: return 'normal';
	default: return 'volume';
	}
}
