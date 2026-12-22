// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/DMOUtils.cpp.

/** Computes (log2(x) + 1) * 2 ^ (shiftL - shiftR) (x = -2^31...2^31) */
export function logGain(x: number, shiftL: number, shiftR: number): number {
	const value = x > -2147483648 && x < 2147483648 ? x | 0 : -2147483648;
	const magnitude = value < 0 ? -value : value;
	// Multiply until overflow (or edge shift factor is reached)
	const shift = Math.min(shiftL, Math.clz32(magnitude));
	let mantissa = (magnitude << shift) | 0;
	shiftL -= shift;
	// Unsign clipped sample
	if(mantissa < 0) {
		mantissa &= 0x7FFFFFFF;
		shiftL++;
	}
	const result = (shiftL << (31 - shiftR)) | (mantissa >> shiftR);
	return Math.fround(value < 0 ? ~result | 0x80000000 : result);
}
