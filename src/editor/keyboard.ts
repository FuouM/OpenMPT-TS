// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Chords and split keyboard, from CChordEditor, CSplitKeyboardSettings and TrackerSettings in mptrack/.

import * as D from '../defs.ts';
import { clamp } from '../util.ts';
import type { SongDocument } from './document.ts';
import { instrumentGroupSize } from './pattern.ts';

export interface Chord {
	/**
	 * Base note in semitones from the first note of the current octave, or `relative` to use the note that is already in the pattern.
	 * Its octave is that of the further notes.
	 */
	key: number | 'relative';
	/** Further notes in semitones: from the base note in relative chords, otherwise from the C below it */
	notes: readonly number[];
}

export const NUM_CHORDS = 60;
export const MAX_CHORD_NOTES = 3;
/** Range of the notes of a chord: the first and (excluded) last value */
export const CHORD_RANGE = [-24, 24] as const;
const MAX_CHORD_KEY = 3 * 12;

/** Chords of the keys for the notes from C in the current octave: major chords in the first octave and minor chords in the second one */
export const defaultChords = (): Chord[] => Array.from({ length: NUM_CHORDS }, (_, i) => ({
	key: i, notes: i < 12 ? [i + 4, i + 7, i + 10] : i < 24 ? [i - 9, i - 5, i - 2] : [],
}));

/** Adds or removes a note of a chord. The notes are sorted; nothing happens if there are already too many. */
export function toggleChordNote(chord: Chord, note: number): Chord {
	if(chord.notes.includes(note)) return { ...chord, notes: chord.notes.filter(n => n !== note) };
	if(chord.notes.length >= MAX_CHORD_NOTES || note < CHORD_RANGE[0] || note >= CHORD_RANGE[1]) return chord;
	return { ...chord, notes: [...chord.notes, note].sort((a, b) => a - b) };
}

/** Reads chords that have been stored as JSON. Invalid ones are replaced by the default. */
export function parseChords(data: unknown): Chord[] {
	const list = Array.isArray(data) ? data as unknown[] : [];
	const isInRange = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) < max;
	return defaultChords().map((chord, i) => {
		const { key, notes } = (list[i] ?? {}) as Partial<Chord>;
		if((key !== 'relative' && !isInRange(key, 0, NUM_CHORDS)) || !Array.isArray(notes)) return chord;
		return { key, notes: notes.filter(n => isInRange(n, ...CHORD_RANGE)).slice(0, MAX_CHORD_NOTES) };
	});
}
/** Base notes that can be selected */
export const CHORD_KEYS: readonly Chord['key'][] = ['relative', ...Array.from({ length: MAX_CHORD_KEY }, (_, i) => i)];

/** Different settings for the lower part of the keyboard */
export interface SplitKeyboard {
	/** Highest note of the lower part */
	note: number;
	/** The notes are moved by this number of octaves. */
	octaves: number;
	/** 0 = as in the upper part */
	instr: number;
	/** 1 to 64; 0 = as in the upper part */
	volume: number;
}
export const MAX_SPLIT_OCTAVES = 9;
export const defaultSplit = (): SplitKeyboard => ({ note: D.NOTE_MIDDLEC - 1, octaves: 0, instr: 0, volume: 0 });
/** Reads settings that have been stored as JSON. */
export function parseSplit(data: unknown): SplitKeyboard {
	const split = defaultSplit(), stored = (data ?? {}) as Partial<SplitKeyboard>;
	const limits = { note: [D.NOTE_MIN, D.NOTE_MAX], octaves: [-MAX_SPLIT_OCTAVES, MAX_SPLIT_OCTAVES], instr: [0, D.MAX_INSTRUMENTS - 1], volume: [0, 64] } as const;
	for(const key of Object.keys(limits) as (keyof SplitKeyboard)[]) {
		const v = stored[key];
		if(Number.isInteger(v)) split[key] = clamp(v!, limits[key][0], limits[key][1]);
	}
	return split;
}
export const isSplitActive = (split: SplitKeyboard): boolean => split.octaves !== 0 || split.instr !== 0 || split.volume !== 0;

/** Applies the settings of the lower part of the keyboard to a note (CViewPattern::HandleSplit). */
export function splitNote(doc: SongDocument, split: SplitKeyboard, note: number, instr: number, volume?: number): { note: number; instr: number; volume: number | undefined } {
	if(note > split.note || !isSplitActive(split)) return { note, instr, volume };
	const { noteMin, noteMax } = doc.specs, instrument = split.instr || instr;
	return {
		note: split.octaves ? clamp(note + split.octaves * instrumentGroupSize(doc.snd, instrument), noteMin, noteMax) : note,
		instr: instrument, volume: split.volume || volume,
	};
}
