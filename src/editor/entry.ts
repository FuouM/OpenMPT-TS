// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the data entry in mptrack/View_pat.cpp.

import * as D from '../defs.ts';
import { isNote, isPcNote, ModCommand } from '../modcommand.ts';
import { hasCommand, hasNote, hasVolCommand } from '../specifications.ts';
import { clamp, muldivr } from '../util.ts';
import type { SongDocument } from './document.ts';
import { parameteredMacroType, volumeSliderMax } from './effectinfo.ts';
import { activeInstrument, Column, instrumentGroupSize } from './pattern.ts';
import { isPcEvent, MAX_COLUMN_VALUE, parseEffectLetter, parseVolumeLetter, pcParam, pcValue, setPcParam, setPcValue } from './patternformat.ts';

/** A pattern cell. */
export interface CellPosition {
	pattern: number;
	row: number;
	channel: number;
}

export interface NoteOptions {
	/** Instrument (or sample) to be written next to the note. 0 = keep the current one */
	instr?: number;
	/** Volume from 0 to 64, for example the velocity of a MIDI keyboard. Default: no volume command */
	volume?: number;
	/** Position within the row when recording during playback, which is written as a note delay. */
	tick?: number;
	/** Speed of the row, which limits the note delay. */
	ticksPerRow?: number;
}

/** Offset of the first note of an octave from middle C, so that octave 5 always starts at middle C in all tunings. */
export function noteInOctave(doc: SongDocument, offset: number, octave: number, instr = 0): number {
	return clamp(D.NOTE_MIDDLEC + (octave - 5) * instrumentGroupSize(doc.snd, instr) + offset, D.NOTE_MIN, D.NOTE_MAX);
}

/** Notes on the computer keyboard: a list of `KeyboardEvent.code` for consecutive notes. */
export const KEYBOARD_LAYOUTS = {
	/** Three octaves, one in each row of keys */
	rows: [
		'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight',
		'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote', 'Backslash',
		'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash',
	],
	/** Two piano keyboards starting at Z and Q, as in most other trackers */
	piano: [
		'KeyZ', 'KeyS', 'KeyX', 'KeyD', 'KeyC', 'KeyV', 'KeyG', 'KeyB', 'KeyH', 'KeyN', 'KeyJ', 'KeyM',
		'KeyQ', 'Digit2', 'KeyW', 'Digit3', 'KeyE', 'KeyR', 'Digit5', 'KeyT', 'Digit6', 'KeyY', 'Digit7', 'KeyU',
		'KeyI', 'Digit9', 'KeyO', 'Digit0', 'KeyP',
	],
} as const satisfies Record<string, readonly string[]>;

export interface Chord {
	/** Base note from 0 to 11, or `relative` to use the note that is already in the pattern. */
	key: number | 'relative';
	/** Further notes in semitones: from the base note in relative chords, otherwise from the C below it */
	notes: readonly number[];
}

/**
 * Enters notes and numbers in pattern cells like the keyboard of the tracker. Digits are shifted in from the right, and effects are
 * entered with the parameter that was used last. All methods return whether the pattern has been changed.
 */
export class PatternEntry {
	private readonly doc: SongDocument;
	/** The last volume command, effect and parameter control note */
	private lastVolume = new ModCommand();
	private lastEffect = new ModCommand();
	private lastPcEvent = new ModCommand();
	/** Shows and enters the parameter of the volume column in hexadecimal. */
	hexVolume = false;

	constructor(doc: SongDocument) { this.doc = doc; }

	private get(pos: CellPosition): ModCommand { return this.doc.getPattern(pos.pattern).get(pos.row, pos.channel); }
	private write(description: string, pos: CellPosition, m: ModCommand): boolean {
		const old = this.get(pos);
		if((Object.keys(m) as (keyof ModCommand)[]).every(key => m[key] === old[key])) return false;
		this.doc.edit(description, `pattern:${pos.pattern}`, () => this.doc.getPattern(pos.pattern).set(pos.row, pos.channel, m));
		return true;
	}

	/** Enters a note, note off / cut / fade or parameter control note. */
	note(pos: CellPosition, note: number, { instr = 0, volume, tick = 0, ticksPerRow }: NoteOptions = {}): boolean {
		const { snd, specs } = this.doc, m = this.get(pos);
		const isSpecial = note >= D.NOTE_MIN_SPECIAL;
		if(isNote(note)) note = clamp(note, specs.noteMin, specs.noteMax);
		// There are no such notes in MOD files
		if(snd.m_nType === D.MOD_TYPE_MOD && isSpecial && !isPcNote(note)) return this.effect(pos, D.CMD_VOLUME, 0);
		if(!hasNote(specs, note)) return false;

		if(isPcNote(note)) {
			if(!isPcEvent(m)) this.toPcEvent(m, pos.channel);
			else this.lastPcEvent.assign(m);
			m.note = note;
			return this.write('Note Entry', pos, m);
		}
		if(isPcEvent(m)) m.clear();
		m.note = note;
		m.instr = isSpecial ? 0 : instr || m.instr;
		if(volume !== undefined && !isSpecial) {
			if(hasVolCommand(specs, D.VOLCMD_VOLUME)) m.setVolume(D.VOLCMD_VOLUME, clamp(volume, 0, 64));
			else m.setEffect(D.CMD_VOLUME, clamp(volume, 0, 64));
		}
		if(tick > 0 && !m.command) this.setExtendedEffect(m, 0xD0, Math.min(tick, ticksPerRow ? ticksPerRow - 1 : 0x0F));
		return this.write('Note Entry', pos, m);
	}
	private setExtendedEffect(m: ModCommand, type: number, param: number): void {
		m.setEffect(hasCommand(this.doc.specs, D.CMD_S3MCMDEX) ? D.CMD_S3MCMDEX : D.CMD_MODCMDEX, type | Math.min(param, 0x0F));
	}
	/** Turns a cell into the last used parameter control note, or one that does the same as its MIDI macro. */
	private toPcEvent(m: ModCommand, channel: number): void {
		const { snd } = this.doc, { command, param } = m;
		m.assign(this.lastPcEvent);
		if((command !== D.CMD_MIDI && command !== D.CMD_SMOOTHMIDI) || param >= 128) return;
		setPcValue(m, muldivr(param, MAX_COLUMN_VALUE, 127));
		m.instr ||= snd.ChnSettings[channel].nMixPlugin;
		const macro = parameteredMacroType(snd.m_MidiCfg, snd.m_PlayState.Chn[channel].nActiveMacro);
		if(!pcParam(m) && macro.kind === 'pluginParameter') setPcParam(m, macro.param);
	}

	/**
	 * Enters the end of a note, for example when a key is released while recording: note off, note cut or volume 0, depending on the format.
	 * Nothing is overwritten.
	 */
	noteOff(pos: CellPosition, tick = 0): boolean {
		const { snd, specs } = this.doc, m = this.get(pos);
		if(m.note || m.instr || m.volcmd) return false;
		const canStop = specs.hasNoteOff || specs.hasNoteCut;
		if(!canStop) {
			if(tick > 0) this.setExtendedEffect(m, 0xC0, tick);
			else m.setEffect(D.CMD_VOLUME, 0);
		} else {
			if(tick > 0 && !m.command) this.setExtendedEffect(m, 0xD0, tick);
			m.note = specs.hasNoteOff && (snd.m_nInstruments > 0 || !specs.hasNoteCut) ? D.NOTE_KEYOFF : D.NOTE_NOTECUT;
		}
		return this.write('Note Stop Entry', pos, m);
	}

	/** Changes the octave of a note. */
	octave(pos: CellPosition, octave: number): boolean {
		const m = this.get(pos);
		if(!m.isNote()) return false;
		const size = instrumentGroupSize(this.doc.snd, m.instr), offset = (((m.note - D.NOTE_MIDDLEC) % size) + size) % size;
		return this.note(pos, noteInOctave(this.doc, offset, octave, m.instr));
	}

	/** Returns the notes of a chord. `note` is the pressed key, and `previous` the note in the pattern. */
	chordNotes(chord: Chord, note: number, previous = 0): number[] {
		const { specs } = this.doc;
		const relative = chord.key === 'relative';
		const key = relative ? (isNote(previous) ? previous : note) : note - (note - D.NOTE_MIN) % 12 + (chord.key as number);
		const base = relative ? key : note - (note - D.NOTE_MIN) % 12;
		return [key, ...chord.notes.map(n => base + n)].filter(n => isNote(n) && hasNote(specs, n));
	}
	/** Enters the notes of a chord in consecutive channels, or in the given ones. */
	chord(pos: CellPosition, notes: readonly number[], instr = 0, channels?: readonly number[]): boolean {
		const { doc } = this, pattern = doc.getPattern(pos.pattern);
		return doc.edit('Chord Entry', `pattern:${pos.pattern}`, () => notes.map((note, i) => {
			const channel = channels ? channels[i] : pos.channel + i;
			return channel !== undefined && channel < pattern.numChannels && this.note({ ...pos, channel }, note, { instr });
		}).some(Boolean));
	}

	/** Enters a digit in the instrument column, or in the plugin number of parameter control notes. */
	instrumentDigit(pos: CellPosition, digit: number): boolean {
		const { snd } = this.doc, m = this.get(pos);
		const [limit, count] = isPcEvent(m) ? [D.MAX_MIXPLUGINS + 1, D.MAX_MIXPLUGINS + 1]
			: snd.m_nInstruments ? [D.MAX_INSTRUMENTS, snd.m_nInstruments] : [256, snd.m_nSamples];
		let instr = (m.instr * 10 + digit) % 1000;
		if(instr >= limit || count < 100) instr %= 100;
		m.instr = instr;
		if(isPcEvent(m)) this.lastPcEvent.assign(m);
		return this.write('Instrument Entry', pos, m);
	}

	private static shiftDigit(value: number, digit: number): number { return (value % 100) * 10 + digit; }

	/** Enters a digit in the volume column. A volume command is added if there is none. */
	volumeDigit(pos: CellPosition, digit: number): boolean {
		const m = this.get(pos);
		if(isPcEvent(m)) {
			if(digit > 9) return false;
			setPcParam(m, PatternEntry.shiftDigit(pcParam(m), digit));
			this.lastPcEvent.assign(m);
			return this.write('Volume Entry', pos, m);
		}
		if(digit > 9 && !this.hexVolume) return false;
		const vol = this.hexVolume ? (m.vol * 16 + digit) % 256 : (m.vol * 10 + digit) % 100;
		return this.setVolume(pos, m, m.volcmd || D.VOLCMD_VOLUME, vol);
	}
	/** Enters a volume column command, keeping the parameter. */
	volumeCommand(pos: CellPosition, volcmd: number): boolean {
		const m = this.get(pos);
		if(isPcEvent(m)) return false;
		return this.setVolume(pos, m, volcmd, !m.volcmd && volcmd === this.lastVolume.volcmd ? this.lastVolume.vol : m.vol);
	}
	private setVolume(pos: CellPosition, m: ModCommand, volcmd: number, vol: number): boolean {
		const { snd, specs } = this.doc;
		if(!hasVolCommand(specs, volcmd)) return false;
		const max = volcmd === D.VOLCMD_PANNING ? 64 : volumeSliderMax(snd.m_nType, volcmd);
		if(vol > max) vol = Math.min(vol % (this.hexVolume ? 16 : 10), max);
		m.setVolume(volcmd, vol);
		this.lastVolume.assign(m);
		return this.write('Volume Entry', pos, m);
	}

	/** Enters an effect. If the cell has none and no parameter is given, the last parameter of the effect is used. */
	effect(pos: CellPosition, command: number, param?: number): boolean {
		const m = this.get(pos), last = this.lastEffect;
		if(isPcEvent(m) || (command && !hasCommand(this.doc.specs, command))) return false;
		if(command) {
			if(command === last.command && !m.param && !m.command) m.param = last.param;
			else last.param = 0;
			last.command = command;
		}
		m.command = command;
		if(param !== undefined) m.param = param;
		this.fixTempo(m);
		return this.write('Effect Entry', pos, m);
	}
	/** Enters a hexadecimal digit in the effect parameter, or a decimal digit in the value of a parameter control note. */
	paramDigit(pos: CellPosition, digit: number): boolean {
		const m = this.get(pos);
		if(isPcEvent(m)) {
			if(digit > 9) return false;
			setPcValue(m, PatternEntry.shiftDigit(pcValue(m), digit));
			this.lastPcEvent.assign(m);
			return this.write('Parameter Entry', pos, m);
		}
		m.param = ((m.param << 4) | digit) & 0xFF;
		if(m.command === this.lastEffect.command) this.lastEffect.param = m.param;
		this.fixTempo(m);
		return this.write('Parameter Entry', pos, m);
	}
	/** Speed and tempo are the same effect in MOD and XM. */
	private fixTempo(m: ModCommand): void {
		if(!(this.doc.snd.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM)) || (m.command !== D.CMD_SPEED && m.command !== D.CMD_TEMPO)) return;
		m.command = m.param <= this.doc.specs.speedMax ? D.CMD_SPEED : D.CMD_TEMPO;
	}

	/**
	 * Enters a typed character in a column other than the note column: digits, or the letter of a command in the current format.
	 * In the note column, digits change the octave.
	 */
	type(pos: CellPosition, column: Column, char: string): boolean {
		const { specs } = this.doc, digit = /^[0-9a-f]$/i.test(char) ? parseInt(char, 16) : -1;
		const isPc = isPcEvent(this.get(pos));
		switch(column) {
		case Column.Note: return digit >= 0 && digit <= 9 && this.octave(pos, digit);
		case Column.Instrument: return digit >= 0 && digit <= 9 && this.instrumentDigit(pos, digit);
		case Column.Volume: {
			if(digit >= 0 && digit <= 9) return this.volumeDigit(pos, digit);
			const volcmd = parseVolumeLetter(specs, char.toLowerCase());
			return volcmd !== undefined ? this.volumeCommand(pos, volcmd) : digit >= 0 && this.volumeDigit(pos, digit);
		}
		case Column.Effect: {
			if(isPc) return digit >= 0 && this.paramDigit(pos, digit);
			const command = parseEffectLetter(specs, char.toUpperCase());
			return command !== undefined && this.effect(pos, command);
		}
		default: return digit >= 0 && this.paramDigit(pos, digit);
		}
	}

	/** Copies a cell or some of its columns, for example the last entered one to the cursor. */
	setCell(pos: CellPosition, source: Readonly<Partial<ModCommand>>): boolean {
		const m = this.get(pos);
		return this.write('Cell Entry', pos, Object.assign(m, source));
	}

	/** Instrument that is used by a note at this position if it has none itself. */
	activeInstrument(pos: CellPosition): number { return activeInstrument(this.doc.getPattern(pos.pattern), pos.row, pos.channel); }
}
