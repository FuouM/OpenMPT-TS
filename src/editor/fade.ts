// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the fade laws in tracklib/Types.h.

export type FadeLaw = 'linear' | 'exponential' | 'squareRoot' | 'logarithmic' | 'quarterSine' | 'halfSine';

/** Map a position from 0 to 1 to a volume from 0 to 1. */
export const FADE_LAWS: Readonly<Record<FadeLaw, (pos: number) => number>> = {
	linear: pos => pos,
	exponential: pos => pos * pos,
	squareRoot: Math.sqrt,
	logarithmic: pos => Math.log10(1 + pos * 99) * 0.5,
	quarterSine: pos => Math.sin((0.5 * Math.PI) * pos),
	halfSine: pos => (1 + Math.cos(Math.PI + Math.PI * pos)) * 0.5,
};
