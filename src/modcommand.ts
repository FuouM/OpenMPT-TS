// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/modcommand.h and soundlib/pattern.cpp.

import * as D from './defs.ts';

export const isNote = (note: number): boolean => note >= D.NOTE_MIN && note <= D.NOTE_MAX;
export const isNoteOrEmpty = (note: number): boolean => note === D.NOTE_NONE || isNote(note);

export const isPcNote = (note: number): boolean => note === D.NOTE_PC || note === D.NOTE_PCS;

export class ModCommand {
	note = 0;
	instr = 0;
	volcmd = 0;
	command = 0;
	vol = 0;
	param = 0;

	clear(): void {
		this.note = this.instr = this.volcmd = this.command = this.vol = this.param = 0;
	}
	assign(o: ModCommand): void {
		this.note = o.note;
		this.instr = o.instr;
		this.volcmd = o.volcmd;
		this.command = o.command;
		this.vol = o.vol;
		this.param = o.param;
	}
	isNote(): boolean { return isNote(this.note); }
	isTonePortamento(): boolean {
		return this.command === D.CMD_TONEPORTAMENTO || this.command === D.CMD_TONEPORTAVOL
			|| this.command === D.CMD_TONEPORTA_DURATION || this.volcmd === D.VOLCMD_TONEPORTAMENTO;
	}
	/** Whether the command changes the pitch in any way. */
	isAnyPitchSlide(): boolean {
		switch(this.command) {
		case D.CMD_PORTAMENTOUP:
		case D.CMD_PORTAMENTODOWN:
		case D.CMD_TONEPORTAMENTO:
		case D.CMD_TONEPORTAVOL:
		case D.CMD_NOTESLIDEUP:
		case D.CMD_NOTESLIDEDOWN:
		case D.CMD_NOTESLIDEUPRETRIG:
		case D.CMD_NOTESLIDEDOWNRETRIG:
		case D.CMD_AUTO_PORTAUP:
		case D.CMD_AUTO_PORTADOWN:
		case D.CMD_AUTO_PORTAUP_FINE:
		case D.CMD_AUTO_PORTADOWN_FINE:
		case D.CMD_AUTO_PORTAMENTO_FC:
		case D.CMD_TONEPORTA_DURATION:
			return true;
		case D.CMD_MODCMDEX:
		case D.CMD_XFINEPORTAUPDOWN:
			if(this.param >= 0x10 && this.param <= 0x2F) return true;
			break;
		}
		return this.volcmd === D.VOLCMD_TONEPORTAMENTO || this.volcmd === D.VOLCMD_PORTAUP || this.volcmd === D.VOLCMD_PORTADOWN;
	}
	isNormalVolumeSlide(): boolean {
		return this.command === D.CMD_VOLUMESLIDE || this.command === D.CMD_VIBRATOVOL || this.command === D.CMD_TONEPORTAVOL;
	}
	/** Converts an extended MOD effect (Exx) to its S3M / IT equivalent. */
	extendedMODtoS3MEffect(): void {
		if(this.command !== D.CMD_MODCMDEX) return;
		const p = this.param, lo = p & 0x0F;
		this.command = D.CMD_S3MCMDEX;
		switch(p & 0xF0) {
		case 0x00: this.command = D.CMD_NONE; break; // No filter control
		case 0x10: this.setEffect(D.CMD_PORTAMENTOUP, p | 0xF0); break;
		case 0x20: this.setEffect(D.CMD_PORTAMENTODOWN, p | 0xF0); break;
		case 0x30: this.param = lo | 0x10; break;
		case 0x40: this.param = (p & 0x03) | 0x30; break;
		case 0x50: this.param = (p ^ 0x58) | 0x20; break;
		case 0x60: this.param = lo | 0xB0; break;
		case 0x70: this.param = (p & 0x03) | 0x40; break;
		case 0x90: this.setEffect(D.CMD_RETRIG, lo); break;
		case 0xA0:
			if(lo) this.setEffect(D.CMD_VOLUMESLIDE, (lo << 4) | 0x0F);
			else this.command = D.CMD_NONE;
			break;
		case 0xB0:
			if(lo) this.setEffect(D.CMD_VOLUMESLIDE, 0xF0 | Math.min(lo, 0x0E));
			else this.command = D.CMD_NONE;
			break;
		case 0xC0: // This does different things in IT and ST3
			if(lo) break;
			this.command = D.CMD_NONE;
			this.note = D.NOTE_NOTECUT;
			break;
		case 0xD0:
			if(!lo) this.command = D.CMD_NONE;
			break;
		}
	}
	/** Converts a command with XM semantics to IT semantics (ModCommand::Convert). */
	convertXMtoIT(): void {
		const p = this.param, lo = p & 0x0F, hi = p & 0xF0;
		switch(this.command) {
		case D.CMD_ARPEGGIO:
			if(!p) this.command = D.CMD_NONE; // 000 does nothing in MOD/XM
			break;
		case D.CMD_MODCMDEX:
			this.extendedMODtoS3MEffect();
			break;
		case D.CMD_VOLUME:
			// Effect column volume command overrides the volume column in XM.
			if(this.volcmd === D.VOLCMD_NONE || this.volcmd === D.VOLCMD_VOLUME) {
				this.setEffect(D.CMD_NONE, 0);
				this.setVolume(D.VOLCMD_VOLUME, Math.min(p, 64));
			} else if(this.volcmd === D.VOLCMD_PANNING) {
				this.setEffect(D.CMD_S3MCMDEX, 0x80 | (this.vol >> 2)); // XM volcol panning is actually 4-Bit, so we can use 4-Bit panning here.
				this.setVolume(D.VOLCMD_VOLUME, Math.min(p, 64));
			}
			break;
		case D.CMD_PORTAMENTOUP:
		case D.CMD_PORTAMENTODOWN:
			this.param = Math.min(p, 0xDF);
			break;
		case D.CMD_XFINEPORTAUPDOWN:
			if(hi === 0x10) this.setEffect(D.CMD_PORTAMENTOUP, lo | 0xE0);
			else if(hi === 0x20) this.setEffect(D.CMD_PORTAMENTODOWN, lo | 0xE0);
			else if(hi === 0x50 || hi === 0x60 || hi === 0x70 || hi === 0x90 || hi === 0xA0) this.command = D.CMD_S3MCMDEX;
			else this.command = D.CMD_NONE;
			break;
		case D.CMD_KEYOFF:
			this.command = D.CMD_NONE;
			if(this.note !== D.NOTE_NONE) break;
			this.note = D.NOTE_KEYOFF;
			if(p === 0) this.instr = 0;
			this.setEffect(D.CMD_S3MCMDEX, 0xD0 | Math.min(p, 0x0F));
			break;
		case D.CMD_PANNINGSLIDE:
			// Swap L/R, convert to fine slide
			this.param = hi ? 0xF0 | Math.min(0x0E, p >> 4) : 0x0F | (Math.min(0x0E, lo) << 4);
			break;
		case D.CMD_OFFSET:
			// Offset effect memory is only updated when the command is placed next to a note.
			if(!isNote(this.note)) this.command = D.CMD_NONE;
			break;
		case D.CMD_DUMMY:
		case D.CMD_SETENVPOSITION:
			this.command = D.CMD_NONE;
			break;
		case D.CMD_VIBRATO:
			this.param = hi | Math.min(lo * 2, 0x0F); // With linear slides, strength is roughly halved.
			break;
		case D.CMD_GLOBALVOLUME:
			this.param = Math.min(p, 0x40) * 2;
			break;
		}
		if(this.note > 120 && this.note < D.NOTE_MIN_SPECIAL) this.note = D.NOTE_NONE; // Out of range
	}
	setEffect(command: number, param: number): void {
		this.command = command;
		this.param = param;
	}
	setVolume(volcmd: number, vol: number): void {
		this.volcmd = volcmd;
		this.vol = vol;
	}
}

const CELL_SIZE = 6;

/** Pattern data, stored as six packed bytes per cell. */
export class Pattern {
	readonly numRows: number;
	readonly numChannels: number;
	name = '';
	rowsPerBeat = 0;
	rowsPerMeasure = 0;
	/** Relative row durations in this pattern (16777216 = 100%). Empty if the swing of the song is used. */
	tempoSwing: number[] = [];
	private readonly data: Uint8Array;

	constructor(numRows: number, numChannels: number) {
		this.numRows = numRows;
		this.numChannels = numChannels;
		this.data = new Uint8Array(numRows * numChannels * CELL_SIZE);
	}
	/** All cells in row-major order: note, instrument, volume command, effect command, volume and effect parameter. */
	get cells(): Uint8Array { return this.data; }
	/** Reads a cell into `out` (or a new command). */
	get(row: number, channel: number, out = new ModCommand()): ModCommand {
		const o = (row * this.numChannels + channel) * CELL_SIZE;
		const d = this.data;
		out.note = d[o];
		out.instr = d[o + 1];
		out.volcmd = d[o + 2];
		out.command = d[o + 3];
		out.vol = d[o + 4];
		out.param = d[o + 5];
		return out;
	}
	set(row: number, channel: number, m: ModCommand): void {
		const o = (row * this.numChannels + channel) * CELL_SIZE;
		const d = this.data;
		d[o] = m.note;
		d[o + 1] = m.instr;
		d[o + 2] = m.volcmd;
		d[o + 3] = m.command;
		d[o + 4] = m.vol;
		d[o + 5] = m.param;
	}
	/** Runs `fn` on every cell in row-major order and stores any modification made to the command. */
	forEach(fn: (m: ModCommand, row: number, channel: number) => void): void {
		const m = new ModCommand();
		for(let row = 0; row < this.numRows; row++) {
			for(let chn = 0; chn < this.numChannels; chn++) {
				this.get(row, chn, m);
				fn(m, row, chn);
				this.set(row, chn, m);
			}
		}
	}
	/** Whether the row contains no data at all. */
	isEmptyRow(row: number): boolean {
		const start = row * this.numChannels * CELL_SIZE;
		return this.data.subarray(start, start + this.numChannels * CELL_SIZE).every(b => b === 0);
	}
	/** Whether the row contains any position jumps or pattern breaks. */
	rowHasJump(row: number): boolean {
		for(let chn = 0; chn < this.numChannels; chn++) {
			const command = this.data[(row * this.numChannels + chn) * CELL_SIZE + 3];
			if(command === D.CMD_PATTERNBREAK || command === D.CMD_POSITIONJUMP) return true;
		}
		return false;
	}
	setSignature(rowsPerBeat: number, rowsPerMeasure: number): boolean {
		if(rowsPerBeat < 1 || rowsPerBeat > D.MAX_ROWS_PER_BEAT || rowsPerMeasure < rowsPerBeat || rowsPerMeasure > D.MAX_ROWS_PER_MEASURE) return false;
		this.rowsPerBeat = rowsPerBeat;
		this.rowsPerMeasure = rowsPerMeasure;
		return true;
	}

	/**
	 * Writes an effect to a free effect column of the row (CPattern::WriteEffect).
	 * If there is none, commands are moved to the volume column if possible.
	 */
	writeEffect(row: number, command: number, param: number, options: EffectWriterOptions = {}): boolean {
		return this.write(row, false, command, param, true, options);
	}
	/** Writes a volume command to a free volume column of the row, or as an effect if there is none. */
	writeVolumeEffect(row: number, volcmd: number, vol: number, options: EffectWriterOptions = {}): boolean {
		return this.write(row, true, volcmd, vol, true, options);
	}
	private write(row: number, isVolume: boolean, command: number, param: number, retry: boolean, options: EffectWriterOptions): boolean {
		const { channel, allowMultiple = false, retryRow, module } = options;
		if(row < 0 || row >= this.numRows || (channel !== undefined && channel >= this.numChannels)) return false;
		const first = channel ?? 0, last = channel ?? this.numChannels - 1;
		const m = new ModCommand();
		const field = isVolume ? 'volcmd' : 'command';
		if(!allowMultiple) {
			for(let chn = first; chn <= last; chn++) if(this.get(row, chn, m)[field] === command) return true;
		}
		const place = (chn: number): true => {
			if(isVolume) m.setVolume(command, param);
			else m.setEffect(command, param);
			this.set(row, chn, m);
			return true;
		};
		for(let chn = first; chn <= last; chn++) if(this.get(row, chn, m)[field] === 0) return place(chn);

		if(retry) {
			const isS3M = module?.m_nType === D.MOD_TYPE_S3M;
			if(!isVolume) {
				// Move some effects that also work in the volume column, so there's place for our new effect.
				for(let chn = first; chn <= last; chn++) {
					this.get(row, chn, m);
					if(m.command === D.CMD_VOLUME && module?.GetBestSaveFormat() !== D.MOD_TYPE_MOD) {
						m.setVolume(D.VOLCMD_VOLUME, m.param);
						return place(chn);
					} else if(m.command === D.CMD_PANNING8 && !(isS3M && m.param > 0x80)) {
						m.setVolume(D.VOLCMD_PANNING, isS3M ? (m.param + 1) >> 1 : (m.param + 2) >> 2);
						return place(chn);
					}
				}
			}
			// Let's try it again by writing into the "other" effect column.
			let newCommand = 0, newParam = 0;
			if(isVolume) {
				newParam = param;
				if(command === D.VOLCMD_PANNING) {
					newCommand = D.CMD_PANNING8;
					newParam = Math.min(param * (isS3M ? 2 : 4), 255);
				} else if(command === D.VOLCMD_VOLUME) {
					newCommand = D.CMD_VOLUME;
				}
			} else if(command === D.CMD_PANNING8 && isS3M) {
				// Can't have surround in volume column, only normal panning
				if(param <= 0x80) [newCommand, newParam] = [D.VOLCMD_PANNING, param >> 1];
			} else {
				[newCommand, newParam] = convertToVolCommand(command, param, true);
			}
			if(newCommand) {
				[isVolume, command, param] = [!isVolume, newCommand, newParam];
				if(this.write(row, isVolume, command, param, false, options)) return true;
			}
		}
		if(retryRow === 'next' && row + 1 < this.numRows) return this.write(row + 1, isVolume, command, param, true, options);
		if(retryRow === 'previous' && row > 0) return this.write(row - 1, isVolume, command, param, true, options);
		return false;
	}
}

export interface EffectWriterOptions {
	/** Only write to this channel. Default: any channel */
	channel?: number;
	/** Allows several effects of the same kind in the row. Otherwise nothing is written if there already is one. */
	allowMultiple?: boolean;
	/** Tries the neighbouring rows if the effect cannot be placed. */
	retryRow?: 'next' | 'previous';
	/** The module that the pattern belongs to, which determines what its volume column supports. */
	module?: { readonly m_nType: number; GetBestSaveFormat(): number };
}

/** Speeds of the tone portamento in the volume column of Impulse Tracker. */
const VOLUME_COLUMN_PORTA = [0x00, 0x01, 0x04, 0x08, 0x10, 0x20, 0x40, 0x60, 0x80, 0xFF];

/** Finds the equivalent volume command of an effect. With `force`, precision may be lost. Returns [0, 0] if there is none. */
export function convertToVolCommand(effect: number, param: number, force: boolean): [volcmd: number, vol: number] {
	const lo = param & 0x0F, hi = param & 0xF0;
	switch(effect) {
	case D.CMD_VOLUME:
		return [D.VOLCMD_VOLUME, Math.min(param, 64)];
	case D.CMD_VOLUME8:
		if(!force && (param & 3)) break;
		return [D.VOLCMD_VOLUME, (param + 3) >> 2];
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
		// if not force, reject when dividing causes loss of data in LSB, or if the final value is too large to fit.
		if(!force && ((param & 3) || param >= 0xE0)) break;
		return [effect === D.CMD_PORTAMENTOUP ? D.VOLCMD_PORTAUP : D.VOLCMD_PORTADOWN, param >> 2];
	case D.CMD_TONEPORTAMENTO: {
		if(param >= 0xF0) return [D.VOLCMD_TONEPORTAMENTO, 9];
		const n = VOLUME_COLUMN_PORTA.findIndex(v => (force ? param <= v : param === v));
		if(n < 0) break;
		return [D.VOLCMD_TONEPORTAMENTO, n];
	}
	case D.CMD_VIBRATO:
		if(!force && (lo > 9 || hi)) break;
		return [D.VOLCMD_VIBRATODEPTH, Math.min(lo, 9)];
	case D.CMD_FINEVIBRATO:
		if(!force && param) break;
		return [D.VOLCMD_VIBRATODEPTH, 0];
	case D.CMD_PANNING8:
		return [D.VOLCMD_PANNING, param === 255 ? 64 : param >> 2];
	case D.CMD_VOLUMESLIDE:
		if(!param) break;
		if(!lo) return [D.VOLCMD_VOLSLIDEUP, param >> 4];
		if(!hi) return [D.VOLCMD_VOLSLIDEDOWN, param];
		if(lo === 0x0F) return [D.VOLCMD_FINEVOLUP, param >> 4];
		if(hi === 0xF0) return [D.VOLCMD_FINEVOLDOWN, lo];
		break;
	case D.CMD_S3MCMDEX:
		if(hi === 0x80) return [D.VOLCMD_PANNING, (lo << 2) + 2];
		if(hi === 0x90 && param >= 0x9E && force) return [D.VOLCMD_PLAYCONTROL, param - 0x9E + 2];
		break;
	case D.CMD_MODCMDEX:
		if(hi === 0x80) return [D.VOLCMD_PANNING, (lo << 2) + 2];
		if(hi === 0xA0) return [D.VOLCMD_FINEVOLUP, lo];
		if(hi === 0xB0) return [D.VOLCMD_FINEVOLDOWN, lo];
		break;
	}
	return [D.VOLCMD_NONE, 0];
}

/** Whether an effect influences the whole song instead of just its channel. */
export function isGlobalCommand(command: number, param: number): boolean {
	const hi = param & 0xF0;
	switch(command) {
	case D.CMD_POSITIONJUMP:
	case D.CMD_PATTERNBREAK:
	case D.CMD_SPEED:
	case D.CMD_TEMPO:
	case D.CMD_GLOBALVOLUME:
	case D.CMD_GLOBALVOLSLIDE:
	case D.CMD_MIDI:
	case D.CMD_SMOOTHMIDI:
	case D.CMD_DBMECHO:
		return true;
	case D.CMD_MODCMDEX:
		return hi === 0x00 || hi === 0x60 || hi === 0xE0;
	case D.CMD_XFINEPORTAUPDOWN:
	case D.CMD_S3MCMDEX:
		return hi === 0x60 || hi === 0x90 || hi === 0xB0 || hi === 0xE0;
	default:
		return false;
	}
}

/** All effects, sorted by their importance (lowest first). */
const EFFECT_WEIGHTS: readonly number[] = [
	D.CMD_NONE, D.CMD_DUMMY, D.CMD_XPARAM, D.CMD_SETENVPOSITION, D.CMD_MED_SYNTH_JUMP,
	D.CMD_KEYOFF, D.CMD_TREMOLO, D.CMD_FINEVIBRATO, D.CMD_VIBRATO, D.CMD_XFINEPORTAUPDOWN,
	D.CMD_FINETUNE, D.CMD_FINETUNE_SMOOTH, D.CMD_PANBRELLO, D.CMD_S3MCMDEX, D.CMD_MODCMDEX,
	D.CMD_DELAYCUT, D.CMD_MIDI, D.CMD_SMOOTHMIDI, D.CMD_PANNINGSLIDE, D.CMD_PANNING8,
	D.CMD_NOTESLIDEUPRETRIG, D.CMD_NOTESLIDEUP, D.CMD_NOTESLIDEDOWNRETRIG, D.CMD_NOTESLIDEDOWN, D.CMD_PORTAMENTOUP,
	D.CMD_AUTO_PORTAMENTO_FC, D.CMD_AUTO_PORTAUP_FINE, D.CMD_AUTO_PORTAUP, D.CMD_PORTAMENTODOWN, D.CMD_AUTO_PORTADOWN_FINE,
	D.CMD_AUTO_PORTADOWN, D.CMD_VOLUMESLIDE, D.CMD_AUTO_VOLUMESLIDE, D.CMD_VIBRATOVOL, D.CMD_VOLUME,
	D.CMD_VOLUME8, D.CMD_DIGIREVERSESAMPLE, D.CMD_REVERSEOFFSET, D.CMD_OFFSETPERCENTAGE, D.CMD_OFFSET,
	D.CMD_TREMOR, D.CMD_RETRIG, D.CMD_HMN_MEGA_ARP, D.CMD_ARPEGGIO, D.CMD_TONEPORTA_DURATION,
	D.CMD_TONEPORTAMENTO, D.CMD_TONEPORTAVOL, D.CMD_DBMECHO, D.CMD_VOLUMEDOWN_DURATION, D.CMD_VOLUMEDOWN_ETX,
	D.CMD_CHANNELVOLSLIDE, D.CMD_CHANNELVOLUME, D.CMD_GLOBALVOLSLIDE, D.CMD_GLOBALVOLUME, D.CMD_TEMPO,
	D.CMD_SPEED, D.CMD_POSITIONJUMP, D.CMD_PATTERNBREAK,
];
export const effectWeight = (command: number): number => Math.max(0, EFFECT_WEIGHTS.indexOf(command));

export type Effect = [command: number, param: number];

/** Tries to merge two effects into one. Returns null if this is not possible. */
export function combineEffects([eff1, param1]: Effect, [eff2, param2]: Effect): Effect | null {
	const isTarget = (e: number): boolean => e === D.CMD_VIBRATO || e === D.CMD_TONEPORTAVOL;
	const merged = (e: number): number => (e === D.CMD_VIBRATO ? D.CMD_VIBRATOVOL : D.CMD_TONEPORTAVOL);
	if(eff1 === D.CMD_VOLUMESLIDE && isTarget(eff2) && param2 === 0) return [merged(eff2), param1];
	if(eff2 === D.CMD_VOLUMESLIDE && isTarget(eff1) && param1 === 0) return [merged(eff1), param2];
	if(eff1 === D.CMD_OFFSET && eff2 === D.CMD_S3MCMDEX && param2 === 0x9F) return [D.CMD_REVERSEOFFSET, param1];
	if(eff1 === D.CMD_S3MCMDEX && param1 === 0x9F && eff2 === D.CMD_OFFSET) return [D.CMD_REVERSEOFFSET, param2];
	return null;
}

/** Effects of which only one makes sense per cell, because they do not accumulate. */
const ABSOLUTE_EFFECTS = new Set<number>([
	D.CMD_ARPEGGIO, D.CMD_PANNING8, D.CMD_OFFSET, D.CMD_POSITIONJUMP, D.CMD_VOLUME, D.CMD_PATTERNBREAK, D.CMD_SPEED, D.CMD_TEMPO,
	D.CMD_CHANNELVOLUME, D.CMD_GLOBALVOLUME, D.CMD_KEYOFF, D.CMD_SETENVPOSITION, D.CMD_MIDI, D.CMD_SMOOTHMIDI, D.CMD_DELAYCUT,
	D.CMD_FINETUNE, D.CMD_FINETUNE_SMOOTH, D.CMD_DUMMY, D.CMD_REVERSEOFFSET, D.CMD_DBMECHO, D.CMD_OFFSETPERCENTAGE,
	D.CMD_DIGIREVERSESAMPLE, D.CMD_VOLUME8, D.CMD_HMN_MEGA_ARP, D.CMD_MED_SYNTH_JUMP,
]);

/** Stores two effects in the volume and effect column of a cell. Returns the effect that had to be dropped, or [CMD_NONE, 0]. */
export function fillInTwoCommands(m: ModCommand, effect1: number, param1: number, effect2: number, param2: number, allowLowResOffset = false): Effect {
	if(effect1 === effect2 && ABSOLUTE_EFFECTS.has(effect1)) effect2 = D.CMD_NONE;
	const swap = (): void => {
		[effect1, effect2] = [effect2, effect1];
		[param1, param2] = [param2, param1];
	};
	for(let n = 0; n < 4; n++) {
		const [volcmd, vol] = convertToVolCommand(effect1, param1, n > 1);
		if(effect1 === D.CMD_NONE || volcmd !== D.VOLCMD_NONE) {
			m.setVolume(volcmd, vol);
			m.setEffect(effect2, param2);
			return [D.CMD_NONE, 0];
		}
		swap();
	}
	// Can only keep one command :(
	if(effectWeight(effect1) > effectWeight(effect2)) swap();
	if(effect2 === D.CMD_OFFSET && (allowLowResOffset || param2 === 0)) {
		m.setVolume(D.VOLCMD_OFFSET, param2 ? Math.max(Math.trunc((param2 * 9) / 255), 1) : 0);
		m.setEffect(effect1, param1);
		return [D.CMD_NONE, 0];
	}
	m.setVolume(D.VOLCMD_NONE, 0);
	m.setEffect(effect2, param2);
	return [effect1, param1];
}
