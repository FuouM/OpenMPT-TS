// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Different lengths of the rows of a beat, from mptrack/TempoSwingDialog.cpp.

import * as D from '../defs.ts';
import { normalizeTempoSwing, SWING_UNITY } from '../temposwing.ts';
import { fail, type SongDocument } from './document.ts';
import type { EditOptions } from './undo.ts';

/** Largest difference from the regular length of a row */
export const MAX_SWING = 0.5;

/** Length of each row in a beat, where 1 is the regular one. Uses the settings of a pattern if it has any, and otherwise those of the song. */
export function getTempoSwing({ snd }: SongDocument, pattern?: number): number[] {
	const pat = pattern === undefined ? null : snd.Patterns[pattern];
	const swing = pat?.tempoSwing.length ? pat.tempoSwing : snd.m_tempoSwing;
	return Array.from({ length: pat?.rowsPerBeat || snd.m_nDefaultRowsPerBeat }, (_, i) => (swing[i] ?? SWING_UNITY) / SWING_UNITY);
}
/** Adjusts the lengths so that the tempo stays the same. */
function normalized(rows: readonly number[]): number[] {
	const swing = rows.map(v => Math.round(v * SWING_UNITY));
	normalizeTempoSwing(swing);
	return swing;
}
/** The relative lengths that rows get, because the tempo stays the same */
export const normalizeSwing = (rows: readonly number[]): number[] => normalized(rows).map(v => v / SWING_UNITY);

/** Sets the length of each row in a beat for the song or for a pattern; null removes the setting. It only has an effect in the modern tempo mode. */
export function setTempoSwing(doc: SongDocument, rows: readonly number[] | null, pattern?: number, options?: EditOptions): void {
	const { snd } = doc;
	if(snd.m_nType !== D.MOD_TYPE_MPT) fail(`The ${doc.formatName} format does not support tempo swing.`);
	let swing = rows ? normalized(rows) : [];
	if(pattern === undefined) {
		if(swing.every(v => v === SWING_UNITY)) swing = [];
		doc.setSongProperties({ tempoSwing: swing }, options);
		return;
	}
	const pat = doc.getPattern(pattern), song = snd.m_tempoSwing;
	if(swing.length === (song.length || swing.length) && swing.every((v, i) => v === (song[i] ?? SWING_UNITY))) swing = [];
	// Patterns can only have their own swing together with their own time signature.
	const signature = swing.length && !pat.rowsPerBeat ? { rowsPerBeat: snd.m_nDefaultRowsPerBeat, rowsPerMeasure: snd.m_nDefaultRowsPerMeasure } : {};
	doc.setPatternProperties(pattern, { ...signature, tempoSwing: swing }, options);
}
