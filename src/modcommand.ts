// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/modcommand.h and soundlib/pattern.cpp.

import * as D from './defs.ts';

export const isNote = (note: number): boolean => note >= D.NOTE_MIN && note <= D.NOTE_MAX;
export const isNoteOrEmpty = (note: number): boolean => note === D.NOTE_NONE || isNote(note);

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
	private readonly data: Uint8Array;

	constructor(numRows: number, numChannels: number) {
		this.numRows = numRows;
		this.numChannels = numChannels;
		this.data = new Uint8Array(numRows * numChannels * CELL_SIZE);
	}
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
	/**
	 * Writes a global effect to a free cell of the row. If no channel has a free effect slot and
	 * `retryNextRow` is set, the following row is tried. Subset of upstream's EffectWriter.
	 */
	writeEffect(row: number, command: number, param: number, retryNextRow = false): boolean {
		for(let r = row; r < this.numRows; r++) {
			for(let chn = 0; chn < this.numChannels; chn++) {
				const m = this.get(r, chn);
				if(m.command === D.CMD_NONE) {
					m.setEffect(command, param);
					this.set(r, chn, m);
					return true;
				}
			}
			if(!retryNextRow) break;
		}
		return false;
	}
}
