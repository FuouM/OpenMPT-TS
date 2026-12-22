// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of TempoSwing in soundlib/Sndfile.cpp.

import { clamp, muldivr } from './util.ts';

/** Regular duration of a row. */
export const SWING_UNITY = 1 << 24;

/** Makes the coefficients add up to exactly the regular tempo. */
export function normalizeTempoSwing(swing: number[]): void {
	if(!swing.length) return;
	let sum = 0;
	for(let i = 0; i < swing.length; i++) sum += swing[i] = clamp(swing[i], SWING_UNITY / 4, SWING_UNITY * 4);
	sum = Math.floor(sum / swing.length);
	let remain = SWING_UNITY * swing.length;
	for(let i = 0; i < swing.length; i++) {
		swing[i] = muldivr(swing[i], SWING_UNITY, sum);
		remain -= swing[i];
	}
	swing[0] = (swing[0] + remain) >>> 0;
}

/** Truncates or extends the pattern to the given number of rows. */
export function resizeTempoSwing(swing: readonly number[], length: number): number[] {
	const out = Array.from({ length }, (_, i) => swing[i] ?? SWING_UNITY);
	normalizeTempoSwing(out);
	return out;
}
