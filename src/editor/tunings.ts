// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/TuningDialog.cpp and CTuning::WriteSCL in soundlib/tuning.cpp.

import { decodeText, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { InStream, OutStream } from '../loaders/ssb.ts';
import { SerializationResult, Tuning, TuningCollection, TuningType } from '../tuning.ts';
import { fail, type SongDocument } from './document.ts';
import type { EditOptions } from './undo.ts';

const DEFAULT_NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const FINE_STEPS = 15;
const MAX_SCL_NOTES = 256;
const INT32_MAX = 0x7FFFFFFF;
/** Longest name of a note in the pattern editor */
export const MAX_TUNING_NOTE_NAME = 3;

export const TUNING_TYPES = { groupGeometric: 'Repeating ratios', geometric: 'Equal intervals', general: 'Free ratios' } as const;
export type TuningKind = keyof typeof TUNING_TYPES;
export const tuningKind = (tuning: Tuning): TuningKind =>
	(tuning.GetType() === TuningType.GroupGeometric ? 'groupGeometric' : tuning.GetType() === TuningType.Geometric ? 'geometric' : 'general');

export const ratioToCents = (ratio: number): number => Math.log2(ratio) * 1200;
export const centsToRatio = (cents: number): number => 2 ** (cents / 1200);

// ---------------------------------------------------------------- Editing

/** Creates a tuning with twelve equal notes per octave (except for general tunings), as a base for changes. */
export function createTuning(kind: TuningKind, name = 'Unnamed'): Tuning {
	if(kind === 'general') return Tuning.CreateGeneral(name);
	if(kind === 'geometric') return Tuning.CreateGeometric(name, 12, 2, FINE_STEPS)!;
	return Tuning.CreateGroupGeometric(name, Array.from({ length: 12 }, (_, n) => 2 ** (n / 12)), 2, FINE_STEPS)!;
}

/** Instruments refer to tunings by their name in files, so it has to be unique. */
function uniqueName(doc: SongDocument, name: string, except?: Tuning): string {
	const isUsed = (s: string): boolean => doc.snd.m_tunings.tunings.some(t => t !== except && t.name === s);
	name = name.trim() || 'Unnamed';
	if(!isUsed(name)) return name;
	let i = 2;
	while(isUsed(`${name} (${i})`)) i++;
	return `${name} (${i})`;
}

/** Adds tunings to the song, and returns the added objects. */
export function addTunings(doc: SongDocument, tunings: readonly Tuning[]): Tuning[] {
	const { snd } = doc;
	if(snd.m_nType !== D.MOD_TYPE_MPT) fail(`The ${doc.formatName} format does not support tunings.`);
	return doc.edit('Add Tuning', 'song', () => tunings.map(source => {
		const tuning = source.clone();
		tuning.name = uniqueName(doc, source.name);
		return snd.m_tunings.AddTuning(tuning) ?? fail(`A song can only have ${TuningCollection.MaxTuningCount} tunings.`);
	}));
}

/** Replaces a tuning by a changed copy, also in all instruments that use it. Returns the new object, or the old one if `change` returns false. */
export function editTuning(doc: SongDocument, tuning: Tuning, change: (copy: Tuning) => boolean | void, options?: EditOptions): Tuning {
	const { tunings } = doc.snd.m_tunings, index = tunings.indexOf(tuning), copy = tuning.clone();
	if(index < 0) fail('The tuning does not exist anymore.');
	if(change(copy) === false) fail('Invalid value.');
	if(copy.equals(tuning)) return tuning;
	copy.name = uniqueName(doc, copy.name, tuning);
	doc.edit('Change Tuning', ['song', 'instrument:*'], () => {
		tunings[index] = copy;
		for(const ins of doc.snd.Instruments) if(ins?.pTuning === tuning) ins.pTuning = copy;
	}, options);
	return copy;
}

/** Removes a tuning. Instruments that use it get the regular one. */
export function removeTuning(doc: SongDocument, tuning: Tuning): void {
	doc.edit('Remove Tuning', ['song', 'instrument:*'], () => {
		doc.snd.m_tunings.Remove(tuning);
		for(const ins of doc.snd.Instruments) if(ins?.pTuning === tuning) ins.pTuning = null;
	});
}
/** Selects the tuning of an instrument; null = regular. */
export function assignTuning(doc: SongDocument, instrument: number, tuning: Tuning | null): void {
	const ins = doc.snd.Instruments[instrument] ?? fail(`Instrument ${instrument} does not exist.`);
	if(tuning && !doc.snd.m_tunings.tunings.includes(tuning)) fail('The tuning does not exist anymore.');
	doc.edit('Select Tuning', `instrument:${instrument}`, () => { ins.pTuning = tuning; });
}
export const instrumentsWithTuning = (doc: SongDocument, tuning: Tuning): number[] =>
	doc.snd.Instruments.flatMap((ins, i) => (ins?.pTuning === tuning && i <= doc.snd.m_nInstruments ? [i] : []));

// ---------------------------------------------------------------- Files

/** Reads the tunings of a .tun, .tc or .scl file. */
export function importTunings(data: Uint8Array, fileName: string): Tuning[] {
	const text = String.fromCharCode(...data.subarray(0, 16)), stream = new InStream(data), charset = 'windows-1252';
	if(text.startsWith('228\x02TC') || /^HSCT[\x01\x02]\0\0\0/.test(text)) {
		const collection = new TuningCollection(), { result } = collection.Deserialize(stream, charset);
		if(result !== SerializationResult.Success) fail(`“${fileName}” is damaged.`);
		return collection.tunings.slice();
	}
	if(/^CTRTI_B\.[\x02\x03]\0/.test(text)) return [Tuning.CreateDeserializeOLD(stream, charset) ?? fail(`“${fileName}” is damaged.`)];
	if(text.startsWith('228\x09CTB244RTI')) return [Tuning.CreateDeserialize(stream, charset) ?? fail(`“${fileName}” is damaged.`)];
	if(/\.scl$/i.test(fileName)) return [importScala(data, fileName.replace(/^.*[/\\]/, '').replace(/\.scl$/i, ''))];
	return fail(`“${fileName}” is not a tuning file. OpenMPT tunings (.tun, .tc) and Scala scales (.scl) are supported.`);
}

/** Reads a scale of the Scala software. `name` is used if the file contains no description. */
export function importScala(data: Uint8Array, name = ''): Tuning {
	const lines = decodeText(Array.from(data, b => String.fromCharCode(b)).join(''), 'latin1').split(/\r?\n/);
	let pos = 0, fileName = '';
	/** Lines starting with ! are comments. */
	const nextLine = (): string | null => {
		while(pos < lines.length) {
			const line = lines[pos++].trim();
			if(line.startsWith('!')) {
				if(pos === 1) fileName = line.slice(1).trim();
			} else {
				return line;
			}
		}
		return null;
	};
	const description = nextLine();
	let countLine = nextLine();
	while(countLine === '') countLine = nextLine();
	const count = parseInt(countLine ?? '', 10);
	if(!(count >= 1)) fail('The Scala file has no valid number of notes.');
	if(count > MAX_SCL_NOTES) fail(`The Scala file has too many notes. Up to ${MAX_SCL_NOTES} are supported.`);

	const ratios = [1], names: string[] = [];
	for(let line = nextLine(); line !== null; line = nextLine()) {
		if(!line) continue;
		const delimiter = /^\d*(\D?)/.exec(line)![1];
		if(delimiter === '.') {
			ratios.push(centsToRatio(parseFloat(line)));
		} else if(delimiter === '/') {
			const [numerator, denominator] = line.split('/').map(v => parseInt(v, 10));
			if(numerator > INT32_MAX || denominator > INT32_MAX) fail('The Scala file contains too large numbers.');
			if(!denominator) fail('The Scala file contains an invalid ratio.');
			ratios.push(numerator / denominator);
		} else {
			ratios.push(parseInt(line, 10));
		}
		const rest = /^\S+\s*(.*)$/.exec(line)![1].replace(/^!\s*/, '').trim();
		names.push(/^cents?$/i.test(rest) ? '' : rest);
	}
	if(ratios.length !== count + 1) fail('The number of notes in the Scala file is wrong.');
	if(ratios.some(r => !(r >= 0))) fail('The Scala file contains an invalid ratio.');

	const groupRatio = ratios.pop()!;
	const tuning = Tuning.CreateGroupGeometric(description || fileName || name || `${count} notes: ${groupRatio.toFixed(6)}:1`, ratios, groupRatio, FINE_STEPS)
		?? fail('The Scala file does not contain a usable scale.');
	if(count === 12 && !names.every(Boolean)) names.forEach((_, note) => tuning.SetNoteName(note, DEFAULT_NOTE_NAMES[note]));
	// The first name in the file is that of note 1.
	else names.forEach((_, note) => tuning.SetNoteName(note, names[(note - 1 + names.length) % names.length]));
	return tuning;
}

/** Writes an OpenMPT tuning file (.tun). */
export function exportTuning(tuning: Tuning): Uint8Array {
	const stream = new OutStream();
	if(tuning.Serialize(stream) !== SerializationResult.Success) fail('The tuning could not be exported.');
	return stream.bytes();
}
/** Writes a scale for the Scala software. General tunings lose information. */
export function exportScala(tuning: Tuning, fileName: string): Uint8Array {
	const { first, last } = tuning.GetNoteRange(), size = tuning.GetGroupSize(), kind = tuningKind(tuning), base = tuning.GetRatio(0);
	const note = (ratio: number, index: number): string => ` ${ratioToCents(ratio).toFixed(6)} ! ${tuning.GetNoteName(index, false)}`;
	const isLast = (n: number): boolean => n === size - 1;
	let notes: string[];
	if(kind === 'general') {
		const ratios = Array.from({ length: last - first + 1 }, (_, i) => tuning.GetRatio(first + i)), min = Math.min(1, ...ratios);
		notes = [...ratios.map((ratio, i) => note(ratio / min, first + i)), ' 1 ! '];
	} else {
		notes = Array.from({ length: size }, (_, n) => note(kind === 'geometric' ? tuning.GetGroupRatio() ** ((n + 1) / size)
			: (isLast(n) ? tuning.GetGroupRatio() : tuning.GetRatio(n + 1)) / base, (n + 1) % size));
	}
	// Control characters or a comment sign would make the name invalid.
	const name = tuning.name.replace(/[\0-\x1F]/g, ' ').replace(/^!/, '?');
	const bytes = encodeText([`! ${fileName}`, '!', name, ` ${notes.length}`, '!', ...notes, ''].join('\r\n'), 'latin1');
	return Uint8Array.from(bytes, c => c.charCodeAt(0));
}
/** Writes a collection of all tunings of the song (.tc). */
export function exportTuningCollection(doc: SongDocument, name: string): Uint8Array {
	const stream = new OutStream();
	if(doc.snd.m_tunings.Serialize(stream, name) !== SerializationResult.Success) fail('The tunings could not be exported.');
	return stream.bytes();
}
