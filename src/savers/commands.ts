// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the pattern command conversion in soundlib/modcommand.cpp, soundlib/MODTools.cpp and soundlib/Load_s3m.cpp.

import * as D from '../defs.ts';
import { isNote, isPcNote, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { hasCommand, hasNote, hasVolCommand, specificationsOf } from '../specifications.ts';
import { HisMastersNoiseMegaArp, ImpulseTrackerPortaVolCmd } from '../tables.ts';

/** Largest value of a parameter control column (PC notes) */
const PC_VALUE_MAX = 999;

const isSpecialNote = (note: number): boolean => note >= D.NOTE_MIN_SPECIAL && note <= D.NOTE_MAX_SPECIAL;

/** Converts an extended S3M / IT effect (Sxx) to its MOD / XM equivalent. */
export function extendedS3MtoMODEffect(m: ModCommand): void {
	if(m.command !== D.CMD_S3MCMDEX) return;
	const p = m.param, lo = p & 0x0F;
	m.command = D.CMD_MODCMDEX;
	switch(p & 0xF0) {
	case 0x10: m.param = lo | 0x30; break;
	case 0x20: m.param = (p ^ 0x28) | 0x50; break;
	case 0x30: m.param = lo | 0x40; break;
	case 0x40: m.param = lo | 0x70; break;
	case 0x50: // Not used by XM, so these keep their meaning as Xxx
	case 0x60:
	case 0x90:
	case 0xA0:
		m.command = D.CMD_XFINEPORTAUPDOWN;
		break;
	case 0x70: m.command = D.CMD_NONE; break; // No NNA / envelope control in MOD / XM
	case 0x80: m.setEffect(D.CMD_PANNING8, lo * 0x11); break; // FT2 does not support E8x
	case 0xB0: m.param = lo | 0x60; break;
	}
}

/** Moves a volume command to the effect column if its equivalent is a simple scaled effect. */
function volumeToEffect(m: ModCommand, table: Readonly<Record<number, readonly [command: number, param: (vol: number) => number]>>): boolean {
	const entry = table[m.volcmd];
	if(!entry) return false;
	m.setEffect(entry[0], entry[1](m.vol) & 0xFF);
	return true;
}
const same = (v: number): number => v, high = (v: number): number => v << 4, times4 = (v: number): number => v << 2;
const COMMON_VOLUME_EFFECTS = {
	[D.VOLCMD_VOLSLIDEDOWN]: [D.CMD_VOLUMESLIDE, same],
	[D.VOLCMD_VOLSLIDEUP]: [D.CMD_VOLUMESLIDE, high],
	[D.VOLCMD_PORTADOWN]: [D.CMD_PORTAMENTODOWN, times4],
	[D.VOLCMD_PORTAUP]: [D.CMD_PORTAMENTOUP, times4],
	[D.VOLCMD_TONEPORTAMENTO]: [D.CMD_TONEPORTAMENTO, times4],
	[D.VOLCMD_VIBRATODEPTH]: [D.CMD_VIBRATO, same],
	[D.VOLCMD_VIBRATOSPEED]: [D.CMD_VIBRATO, high],
} as const;
const MOD_VOLUME_EFFECTS = {
	...COMMON_VOLUME_EFFECTS,
	[D.VOLCMD_VOLUME]: [D.CMD_VOLUME, same],
	[D.VOLCMD_PANNING]: [D.CMD_PANNING8, (v: number): number => (v < 64 ? v << 2 : 255)],
	[D.VOLCMD_FINEVOLDOWN]: [D.CMD_MODCMDEX, (v: number): number => v | 0xB0],
	[D.VOLCMD_FINEVOLUP]: [D.CMD_MODCMDEX, (v: number): number => v | 0xA0],
} as const;
const S3M_VOLUME_EFFECTS = {
	...COMMON_VOLUME_EFFECTS,
	[D.VOLCMD_FINEVOLDOWN]: [D.CMD_VOLUMESLIDE, (v: number): number => v | 0xF0],
	[D.VOLCMD_FINEVOLUP]: [D.CMD_VOLUMESLIDE, (v: number): number => (v << 4) | 0x0F],
	[D.VOLCMD_PANSLIDELEFT]: [D.CMD_PANNINGSLIDE, high],
	[D.VOLCMD_PANSLIDERIGHT]: [D.CMD_PANNINGSLIDE, same],
} as const;
const XM_VOLUME_EFFECTS = {
	[D.VOLCMD_PORTADOWN]: [D.CMD_PORTAMENTODOWN, times4],
	[D.VOLCMD_PORTAUP]: [D.CMD_PORTAMENTOUP, times4],
	[D.VOLCMD_TONEPORTAMENTO]: [D.CMD_TONEPORTAMENTO, (v: number): number => ImpulseTrackerPortaVolCmd[v & 0x0F]],
} as const;
const IT_VOLUME_EFFECTS = {
	[D.VOLCMD_PANSLIDELEFT]: [D.CMD_PANNINGSLIDE, high],
	[D.VOLCMD_PANSLIDERIGHT]: [D.CMD_PANNINGSLIDE, same],
	[D.VOLCMD_VIBRATOSPEED]: [D.CMD_VIBRATO, high],
	[D.VOLCMD_TONEPORTAMENTO]: [D.CMD_TONEPORTAMENTO, high],
} as const;

/** Converts commands that only exist in MPTM files. */
function convertFromMPTM(m: ModCommand, toType: number): void {
	const specs = specificationsOf(toType);
	if(isPcNote(m.note)) {
		let command = m.note === D.NOTE_PC ? D.CMD_MIDI : D.CMD_SMOOTHMIDI;
		if(!hasCommand(specs, command)) command = hasCommand(specs, D.CMD_MIDI) ? D.CMD_MIDI : D.CMD_NONE;
		m.setEffect(command, Math.trunc((Math.min(PC_VALUE_MAX, m.command * 256 + m.param) * 0x7F) / PC_VALUE_MAX));
		m.volcmd = D.VOLCMD_NONE;
		m.note = D.NOTE_NONE;
		m.instr = 0;
	}
	if(m.command === D.CMD_S3MCMDEX && (m.param & 0xF0) === 0x70 && (m.param & 0x0F) > 0x0C) {
		// Extended pitch envelope control commands
		m.param = 0x7C;
	} else if(m.command === D.CMD_DELAYCUT) {
		m.setEffect(D.CMD_S3MCMDEX, 0xD0 | (m.param >> 4)); // Preserve the note delay
	} else if(m.command === D.CMD_FINETUNE || m.command === D.CMD_FINETUNE_SMOOTH) {
		// Convert finetune from +/-128th of a semitone to (extra-)fine portamento.
		// This assumes linear slides, and the actual pitch wheel depth of the instrument is not known.
		if(m.param < 0x80) m.setEffect(D.CMD_PORTAMENTODOWN, 0x80 - m.param);
		else if(m.param > 0x80) m.setEffect(D.CMD_PORTAMENTOUP, m.param - 0x80);
		m.param = m.param <= 30 ? 0xE0 | ((m.param + 1) >> 1) : 0xF0 | Math.min((m.param + 7) >> 3, 15);
	}
}

/** MOD / XM to S3M / IT / MPTM */
function convertToS3MEffects(m: ModCommand, toType: number): void {
	const p = m.param;
	switch(m.command) {
	case D.CMD_ARPEGGIO:
		if(!p) m.command = D.CMD_NONE; // 000 does nothing in MOD/XM
		break;
	case D.CMD_MODCMDEX:
		m.extendedMODtoS3MEffect();
		break;
	case D.CMD_VOLUME:
		// The effect column overrides the volume column in XM.
		if(m.volcmd === D.VOLCMD_NONE || m.volcmd === D.VOLCMD_VOLUME) {
			m.setVolume(D.VOLCMD_VOLUME, Math.min(p, 64));
			m.setEffect(D.CMD_NONE, 0);
		} else if(m.volcmd === D.VOLCMD_PANNING) {
			// The XM volume column only has 4 bits of panning precision, so nothing gets lost here.
			m.setEffect(D.CMD_S3MCMDEX, 0x80 | (m.vol >> 2));
			m.setVolume(D.VOLCMD_VOLUME, Math.min(p, 64));
		}
		break;
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
		m.param = Math.min(p, 0xDF);
		break;
	case D.CMD_XFINEPORTAUPDOWN:
		switch(p & 0xF0) {
		case 0x10: m.setEffect(D.CMD_PORTAMENTOUP, p & 0x0F | 0xE0); break;
		case 0x20: m.setEffect(D.CMD_PORTAMENTODOWN, p & 0x0F | 0xE0); break;
		case 0x50:
		case 0x60:
		case 0x70:
		case 0x90:
		case 0xA0:
			m.command = D.CMD_S3MCMDEX;
			if(toType === D.MOD_TYPE_S3M && p === 0x91) m.setEffect(D.CMD_PANNING8, 0xA4); // Surround
			break;
		}
		break;
	case D.CMD_KEYOFF:
		if(m.note === D.NOTE_NONE) {
			m.note = toType === D.MOD_TYPE_S3M ? D.NOTE_NOTECUT : D.NOTE_KEYOFF;
			if(p === 0) m.instr = 0;
			m.setEffect(D.CMD_S3MCMDEX, 0xD0 | Math.min(p, 0x0F));
		}
		break;
	case D.CMD_PANNINGSLIDE:
		// Swap left and right, and convert to a fine slide
		m.param = p & 0xF0 ? 0xF0 | Math.min(0x0E, p >> 4) : 0x0F | (Math.min(0x0E, p & 0x0F) << 4);
		break;
	case D.CMD_DUMMY:
		// It would overwrite the effect memory in S3M, a feature that is not supported by all S3M players.
		m.command = D.CMD_NONE;
		break;
	}
}

/** S3M / IT / MPTM to MOD / XM */
function convertToMODEffects(m: ModCommand, toXM: boolean): void {
	if(m.note === D.NOTE_NOTECUT) {
		// MOD / XM have no real way of cutting notes that cannot be undone by volume commands.
		m.note = D.NOTE_NONE;
		if(m.command === D.CMD_NONE || !toXM) m.setEffect(D.CMD_VOLUME, 0);
		else m.setVolume(D.VOLCMD_VOLUME, 0);
	} else if(m.note === D.NOTE_FADE) {
		m.note = D.NOTE_KEYOFF;
	}
	const p = m.param, hi = p & 0xF0, lo = p & 0x0F;
	switch(m.command) {
	case D.CMD_S3MCMDEX:
		extendedS3MtoMODEffect(m);
		break;
	case D.CMD_TONEPORTAVOL:
	case D.CMD_VIBRATOVOL:
	case D.CMD_VOLUMESLIDE: {
		const fineUp = hi !== 0 && lo === 0x0F, fineDown = lo !== 0 && hi === 0xF0;
		// Fine slides cannot be combined with portamento / vibrato, so try to salvage the latter.
		if(m.command !== D.CMD_VOLUMESLIDE && m.volcmd === D.VOLCMD_NONE && (fineUp || fineDown)) {
			m.setVolume(m.command === D.CMD_TONEPORTAVOL ? D.VOLCMD_TONEPORTAMENTO : D.VOLCMD_VIBRATODEPTH, 0);
		}
		if(fineUp) m.setEffect(D.CMD_MODCMDEX, (p >> 4) | 0xA0);
		else if(fineDown) m.setEffect(D.CMD_MODCMDEX, lo | 0xB0);
		break;
	}
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN: {
		const sub = m.command === D.CMD_PORTAMENTOUP ? 0x10 : 0x20;
		if(p >= 0xF0) m.setEffect(D.CMD_MODCMDEX, lo | sub);
		else if(p >= 0xE0 && toXM) m.setEffect(D.CMD_XFINEPORTAUPDOWN, sub | lo);
		else if(p >= 0xE0) m.setEffect(D.CMD_MODCMDEX, ((lo + 3) >> 2) | sub);
		break;
	}
	case D.CMD_TEMPO:
		if(p < 0x20) m.command = D.CMD_NONE; // No tempo slides
		break;
	case D.CMD_PANNINGSLIDE:
		// Swap left and right, and convert fine slides to normal ones
		if(lo === 0x0F && hi) m.param = p >> 4;
		else if(hi === 0xF0 && lo) m.param = lo << 4;
		else if(lo) m.param = 0xF0;
		else if(hi) m.param = 0x0F;
		break;
	case D.CMD_RETRIG:
		// Q0y doesn't change the volume in IT/S3M, but R0y in XM uses the last volume parameter.
		if(p !== 0 && hi === 0) m.param |= 0x80;
		break;
	}
}

/** MOD commands without a parameter have no effect memory. */
function removeMODEffectMemory(m: ModCommand): void {
	const p = m.param;
	switch(m.command) {
	case D.CMD_TONEPORTAVOL:
		if(!p) m.command = D.CMD_TONEPORTAMENTO;
		break;
	case D.CMD_VIBRATOVOL:
		if(!p) m.command = D.CMD_VIBRATO;
		break;
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
	case D.CMD_VOLUMESLIDE:
		if(!p) m.command = D.CMD_NONE;
		break;
	case D.CMD_MODCMDEX:
		if(p === 0x10 || p === 0x20 || p === 0xA0 || p === 0xB0) m.command = D.CMD_NONE;
		if((p & 0xF0) === 0xF0) m.command = D.CMD_NONE; // "Invert Loop" would turn into "Set Active Macro"
		break;
	case D.CMD_S3MCMDEX:
		if((p & 0xF0) === 0xF0) m.command = D.CMD_NONE;
		break;
	}
}

/** There is no volume column in MOD files. */
function finishMODCommand(m: ModCommand): void {
	if(isSpecialNote(m.note)) {
		m.note = D.NOTE_NONE;
		if(m.command === D.CMD_NONE) m.setEffect(D.CMD_VOLUME, 0);
		else if(m.command === D.CMD_MODCMDEX && (m.param & 0xF0) === 0xD0) m.param = 0xC0 | (m.param & 0x0F);
	}
	if(m.command === D.CMD_RETRIG) m.setEffect(D.CMD_MODCMDEX, 0x90 | (m.param & 0x0F));
	else if(m.command === D.CMD_MODCMDEX && (m.param & 0xF0) === 0xF0) m.command = D.CMD_NONE;
	if(m.command === D.CMD_NONE) volumeToEffect(m, MOD_VOLUME_EFFECTS);
	m.volcmd = D.VOLCMD_NONE;
}

function finishXMCommand(m: ModCommand): void {
	const isDelay = (): boolean => m.command === D.CMD_MODCMDEX && (m.param & 0xF0) === 0xD0;
	// A note delay without a note would retrigger the last note in FT2.
	if(isDelay() && m.note === D.NOTE_NONE) m.setEffect(D.CMD_NONE, 0);
	if(isSpecialNote(m.note)) {
		// Instrument numbers next to Note Off reset the instrument settings.
		m.instr = 0;
		if(isDelay()) {
			// Note Off + Note Delay does nothing when using envelopes.
			m.note = D.NOTE_NONE;
			m.setEffect(D.CMD_KEYOFF, m.param & 0x0F);
		}
	}
	if(m.command === D.CMD_NONE && volumeToEffect(m, XM_VOLUME_EFFECTS)) m.volcmd = D.VOLCMD_NONE;
}

/** Converts a pattern command from one of the writable formats to another one (ModCommand::Convert). */
export function convertCommand(m: ModCommand, fromType: number, toType: number, snd: SoundFile): void {
	if(fromType === toType) return;
	if(fromType === D.MOD_TYPE_MTM) {
		if(m.command === D.CMD_MODCMDEX && m.param === 0x90) m.command = D.CMD_NONE;
		else if(m.command === D.CMD_VIBRATO) m.param = m.param & 0xF0 | ((m.param & 0x0F) >> 1); // Half as deep as in other formats
		fromType = D.MOD_TYPE_MOD;
	}
	if(m.command === D.CMD_DIGIREVERSESAMPLE && toType !== D.MOD_TYPE_DIGI) m.setEffect(D.CMD_S3MCMDEX, 0x9F);
	if(m.command === D.CMD_VOLUME8) m.setEffect(D.CMD_VOLUME, (m.param + 3) >> 2);

	const IT_MPT = D.MOD_TYPE_IT | D.MOD_TYPE_MPT, S3M_IT_MPT = D.MOD_TYPE_S3M | IT_MPT, MOD_XM = D.MOD_TYPE_MOD | D.MOD_TYPE_XM;
	const toMOD = toType === D.MOD_TYPE_MOD, toXM = toType === D.MOD_TYPE_XM, toS3M = toType === D.MOD_TYPE_S3M, toIT = (toType & IT_MPT) !== 0;
	const fromIT = (fromType & IT_MPT) !== 0, fromXM = fromType === D.MOD_TYPE_XM;
	const specs = specificationsOf(toType);

	if(m.command === D.CMD_PANNING8) {
		if(toS3M) {
			m.param = (m.param + 1) >> 1;
		} else if(fromType === D.MOD_TYPE_S3M) {
			if(m.param === 0xA4) m.setEffect(toIT ? D.CMD_S3MCMDEX : D.CMD_XFINEPORTAUPDOWN, 0x91); // Surround
			else m.param = Math.min(m.param * 2, 255);
		}
	}
	if(m.command === D.CMD_SMOOTHMIDI && !hasCommand(specs, D.CMD_SMOOTHMIDI) && hasCommand(specs, D.CMD_MIDI)) m.command = D.CMD_MIDI;
	if(fromType === D.MOD_TYPE_MPT) convertFromMPTM(m, toType);

	if(!(fromType & S3M_IT_MPT) && toType & S3M_IT_MPT) {
		convertToS3MEffects(m, toType);
	} else if(!(fromType & MOD_XM) && toType & MOD_XM) {
		convertToMODEffects(m, toXM);
	} else if(fromIT && toS3M) {
		if(m.note === D.NOTE_KEYOFF || m.note === D.NOTE_FADE) m.note = D.NOTE_NOTECUT;
		if(m.command === D.CMD_S3MCMDEX) {
			if((m.param & 0xF0) === 0x70) m.command = D.CMD_NONE; // No NNA / envelope control in S3M
			else if(m.param === 0x91) m.setEffect(D.CMD_PANNING8, 0xA4);
			else if(m.param === 0x90) m.setEffect(D.CMD_PANNING8, 0x40);
		} else if(m.command === D.CMD_GLOBALVOLUME) {
			m.param = (Math.min(0x80, m.param) + 1) >> 1;
		}
	}
	if(fromIT && toXM) {
		// With linear slides, the vibrato strength is roughly doubled.
		if(m.command === D.CMD_VIBRATO) m.param = m.param & 0xF0 | (((m.param & 0x0F) + 1) >> 1);
		else if(m.command === D.CMD_GLOBALVOLUME) m.param = (Math.min(0x80, m.param) + 1) >> 1;
	}
	if(fromXM && toIT) {
		if(m.command === D.CMD_VIBRATO) m.param = m.param & 0xF0 | Math.min((m.param & 0x0F) * 2, 15);
		else if(m.command === D.CMD_GLOBALVOLUME) m.param = Math.min(0x40, m.param) * 2;
	}
	if(toMOD || toXM) {
		if(m.command === D.CMD_SPEED) m.param = Math.min(m.param, 0x1F);
		else if(m.command === D.CMD_TEMPO) m.param = Math.max(m.param, 0x20);
	}
	if(fromType === D.MOD_TYPE_MOD) removeMODEffectMemory(m);

	if(toMOD) finishMODCommand(m);
	if(toS3M && m.command === D.CMD_NONE && volumeToEffect(m, S3M_VOLUME_EFFECTS)) m.volcmd = D.VOLCMD_NONE;
	if(toXM) finishXMCommand(m);
	if(toIT) {
		if(!fromIT && m.command === D.CMD_NONE && volumeToEffect(m, IT_VOLUME_EFFECTS)) m.volcmd = D.VOLCMD_NONE;
		switch(m.volcmd) {
		case D.VOLCMD_VOLSLIDEDOWN:
		case D.VOLCMD_VOLSLIDEUP:
		case D.VOLCMD_FINEVOLDOWN:
		case D.VOLCMD_FINEVOLUP:
		case D.VOLCMD_PORTADOWN:
		case D.VOLCMD_PORTAUP:
		case D.VOLCMD_TONEPORTAMENTO:
		case D.VOLCMD_VIBRATODEPTH:
		case D.VOLCMD_OFFSET:
			m.vol = Math.min(m.vol, 9);
			break;
		}
	}

	// Replace the volume column offset in formats that don't have it.
	if(m.volcmd === D.VOLCMD_OFFSET && !hasVolCommand(specs, D.VOLCMD_OFFSET)
		&& (m.command === D.CMD_NONE || m.command === D.CMD_OFFSET || !hasCommand(specs, m.command))) {
		const oldOffset = m.command === D.CMD_OFFSET ? m.param : 0;
		let smp = m.instr;
		const ins = smp > 0 && smp <= snd.m_nInstruments && isNote(m.note) ? snd.Instruments[smp] : null;
		if(ins) smp = ins.Keyboard[m.note - D.NOTE_MIN];
		let param = (m.vol << 3) & 0xFF;
		if(smp > 0 && smp <= snd.m_nSamples && m.vol <= 9) {
			const sample = snd.Samples[smp];
			param = m.vol === 0 ? Math.floor((sample.nLength * oldOffset + 32768) / 65536) : Math.floor((sample.cues[m.vol - 1] + oldOffset * 256 + 128) / 256);
		}
		m.setEffect(D.CMD_OFFSET, Math.min(param, 255));
		m.volcmd = D.VOLCMD_NONE;
	} else if(m.volcmd === D.VOLCMD_PLAYCONTROL && (m.vol === 2 || m.vol === 3) && m.command === D.CMD_NONE && !hasVolCommand(specs, D.VOLCMD_PLAYCONTROL)) {
		const command = [D.CMD_S3MCMDEX, D.CMD_XFINEPORTAUPDOWN].find(c => hasCommand(specs, c));
		if(command !== undefined) {
			m.volcmd = D.VOLCMD_NONE;
			m.setEffect(command, m.vol - 2 + 0x9E);
		}
	}

	// In XM, the effect memory of the offset command is only updated next to a note.
	if(fromXM && m.command === D.CMD_OFFSET && !m.isNote()) m.command = D.CMD_NONE;
	if((m.command === D.CMD_REVERSEOFFSET || m.command === D.CMD_OFFSETPERCENTAGE) && !hasCommand(specs, m.command)) {
		m.command = D.CMD_OFFSET;
	} else if(m.command === D.CMD_HMN_MEGA_ARP && !hasCommand(specs, D.CMD_HMN_MEGA_ARP)) {
		const arp = HisMastersNoiseMegaArp[m.param & 0x0F];
		m.setEffect(D.CMD_ARPEGGIO, ((arp[1] << 4) | arp[2]) & 0xFF);
	}
	if(!hasNote(specs, m.note)) m.note = D.NOTE_NONE;
	if(!hasCommand(specs, m.command)) m.command = D.CMD_NONE;
	if(!hasVolCommand(specs, m.volcmd)) m.volcmd = D.VOLCMD_NONE;
}

const toBCD = (v: number): number => ((Math.trunc(v / 10) << 4) | (v % 10)) & 0xFF;

const MOD_EFFECTS: Readonly<Record<number, number>> = {
	[D.CMD_ARPEGGIO]: 0x00,
	[D.CMD_PORTAMENTOUP]: 0x01,
	[D.CMD_PORTAMENTODOWN]: 0x02,
	[D.CMD_TONEPORTAMENTO]: 0x03,
	[D.CMD_VIBRATO]: 0x04,
	[D.CMD_TONEPORTAVOL]: 0x05,
	[D.CMD_VIBRATOVOL]: 0x06,
	[D.CMD_TREMOLO]: 0x07,
	[D.CMD_PANNING8]: 0x08,
	[D.CMD_OFFSETPERCENTAGE]: 0x09,
	[D.CMD_OFFSET]: 0x09,
	[D.CMD_VOLUMESLIDE]: 0x0A,
	[D.CMD_POSITIONJUMP]: 0x0B,
	[D.CMD_VOLUME]: 0x0C,
	[D.CMD_VOLUME8]: 0x0C,
	[D.CMD_PATTERNBREAK]: 0x0D,
	[D.CMD_MODCMDEX]: 0x0E,
	[D.CMD_SPEED]: 0x0F,
	[D.CMD_TEMPO]: 0x0F,
	// The remaining commands only exist in XM files.
	[D.CMD_GLOBALVOLUME]: 16,
	[D.CMD_GLOBALVOLSLIDE]: 17,
	[D.CMD_KEYOFF]: 20,
	[D.CMD_SETENVPOSITION]: 21,
	[D.CMD_PANNINGSLIDE]: 25,
	[D.CMD_RETRIG]: 27,
	[D.CMD_TREMOR]: 29,
	[D.CMD_DUMMY]: 32,
	[D.CMD_XFINEPORTAUPDOWN]: 33,
	[D.CMD_PANBRELLO]: 34,
	[D.CMD_MIDI]: 35,
	[D.CMD_SMOOTHMIDI]: 36,
	[D.CMD_XPARAM]: 38,
};

/** Returns the command and parameter byte of an effect in a MOD or XM file. */
export function modSaveCommand(snd: SoundFile, source: ModCommand, toXM: boolean, compat: boolean): [command: number, param: number] {
	let { param } = source;
	if(source.command === D.CMD_S3MCMDEX) {
		const m = new ModCommand();
		m.setEffect(D.CMD_S3MCMDEX, param);
		extendedS3MtoMODEffect(m);
		return modSaveCommand(snd, m, toXM, compat);
	}
	let command = MOD_EFFECTS[source.command];
	if(command === undefined) return [0, 0];
	switch(source.command) {
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
		if(snd.UseCombinedPortamentoCommands() && param >= 0xE0) {
			const lo = param & 0x0F;
			param = (param < 0xF0 ? lo >> 2 : lo) | (command << 4);
			command = 0x0E;
		}
		break;
	case D.CMD_PANNING8:
		if(snd.m_nType === D.MOD_TYPE_S3M) {
			if(param <= 0x80) {
				param = Math.min(param * 2, 255);
			} else if(param === 0xA4) { // Surround
				if(compat || !toXM) return [0, 0];
				command = 33;
				param = 91;
			}
		}
		break;
	case D.CMD_PATTERNBREAK: param = toBCD(param); break;
	case D.CMD_SPEED: param = Math.min(param, 0x1F); break;
	case D.CMD_TEMPO: param = Math.max(param, 0x20); break;
	case D.CMD_VOLUME8: param = (param + 3) >> 2; break;
	case D.CMD_XFINEPORTAUPDOWN:
		// Everything but X1x and X2x are extensions. The command is kept to indicate that there was something.
		if(compat && param >= 0x30) param = 0;
		break;
	case D.CMD_PANBRELLO:
	case D.CMD_MIDI:
	case D.CMD_SMOOTHMIDI:
	case D.CMD_XPARAM:
		if(compat) return [0, 0];
		break;
	}
	return command > 0x0F && !toXM ? [0, 0] : [command, param];
}

const S3M_EFFECTS: Readonly<Record<number, string>> = {
	[D.CMD_DUMMY]: '@',
	[D.CMD_SPEED]: 'A',
	[D.CMD_POSITIONJUMP]: 'B',
	[D.CMD_PATTERNBREAK]: 'C',
	[D.CMD_VOLUMESLIDE]: 'D',
	[D.CMD_PORTAMENTODOWN]: 'E',
	[D.CMD_PORTAMENTOUP]: 'F',
	[D.CMD_TONEPORTAMENTO]: 'G',
	[D.CMD_VIBRATO]: 'H',
	[D.CMD_TREMOR]: 'I',
	[D.CMD_ARPEGGIO]: 'J',
	[D.CMD_VIBRATOVOL]: 'K',
	[D.CMD_TONEPORTAVOL]: 'L',
	[D.CMD_CHANNELVOLUME]: 'M',
	[D.CMD_CHANNELVOLSLIDE]: 'N',
	[D.CMD_OFFSETPERCENTAGE]: 'O',
	[D.CMD_OFFSET]: 'O',
	[D.CMD_PANNINGSLIDE]: 'P',
	[D.CMD_RETRIG]: 'Q',
	[D.CMD_TREMOLO]: 'R',
	[D.CMD_S3MCMDEX]: 'S',
	[D.CMD_TEMPO]: 'T',
	[D.CMD_FINEVIBRATO]: 'U',
	[D.CMD_GLOBALVOLUME]: 'V',
	[D.CMD_GLOBALVOLSLIDE]: 'W',
	[D.CMD_PANNING8]: 'X',
	[D.CMD_PANBRELLO]: 'Y',
	[D.CMD_MIDI]: 'Z',
	[D.CMD_SMOOTHMIDI]: 'Z',
};
/** Characters below 0x40 cannot be stored, so ":" becomes "]" and "#" becomes "[". */
const EXTENDED_IT_EFFECTS: Readonly<Record<number, string>> = {
	[D.CMD_SMOOTHMIDI]: '\\',
	[D.CMD_DELAYCUT]: ']',
	[D.CMD_XPARAM]: '[',
	[D.CMD_FINETUNE]: '^',
	[D.CMD_FINETUNE_SMOOTH]: '_',
};

/** Returns the command and parameter byte of an effect in an S3M or IT file. */
export function s3mSaveCommand(snd: SoundFile, source: ModCommand, toIT: boolean, compat: boolean): [command: number, param: number] {
	let { param } = source;
	if(source.command === D.CMD_MODCMDEX) {
		const m = new ModCommand();
		m.setEffect(D.CMD_MODCMDEX, param);
		m.extendedMODtoS3MEffect();
		return s3mSaveCommand(snd, m, toIT, compat);
	}
	let letter = (toIT && !compat ? EXTENDED_IT_EFFECTS[source.command] : undefined) ?? S3M_EFFECTS[source.command];
	const isMOD = (snd.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM)) !== 0;
	const fullPanning = isMOD || (snd.m_nType & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT)) !== 0;
	switch(source.command) {
	case D.CMD_DUMMY:
		if(!param) return [0, 0];
		break;
	case D.CMD_PATTERNBREAK:
		if(!toIT) param = toBCD(param);
		break;
	case D.CMD_PORTAMENTODOWN:
	case D.CMD_PORTAMENTOUP:
		if(isMOD) param = Math.min(param, 0xDF);
		break;
	case D.CMD_PANNING8:
		if(toIT && !fullPanning) {
			if(param === 0xA4) {
				letter = 'S';
				param = 0x91;
			} else if(param > 0x80) {
				return [0, 0];
			} else {
				param = Math.min(param * 2, 255);
			}
		} else if(!toIT && fullPanning) {
			param >>= 1;
		}
		break;
	case D.CMD_XFINEPORTAUPDOWN:
		switch(param & 0xF0) {
		case 0x10: return [0x06, param & 0x0F | 0xE0];
		case 0x20: return [0x05, param & 0x0F | 0xE0];
		case 0x90: return [0x13, param];
		default: return [0, 0];
		}
	}
	return letter === undefined ? [0, 0] : [letter.charCodeAt(0) & ~0x40, param];
}
