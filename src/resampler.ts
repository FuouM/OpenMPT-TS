// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the interpolation table generators in soundlib/Tables.cpp and soundlib/WindowedFIR.cpp.

import { clamp, roundHalfAway } from './util.ts';

const PHASES = 4096;

/** Modified Bessel function of the first kind and order zero. */
export function izero(y: number): number {
	let s = 1, ds = 1, d = 0;
	do {
		d += 2;
		ds = (ds * (y * y)) / (d * d);
		s += ds;
	} while(ds > 1e-7 * s);
	return s;
}

/** 4096 phases of an 8-tap Kaiser windowed sinc, in 1.15 fixed point. */
function kaiserSinc(beta: number, cutoff: number): Int16Array {
	const table = new Int16Array(8 * PHASES);
	const izeroBeta = izero(beta);
	const kPi = 4.0 * Math.atan(1.0) * cutoff;
	for(let i = 0; i < table.length; i++) {
		const ix = (7 - (i & 7)) * PHASES + (i >> 3);
		let fsinc = 1;
		if(ix !== 4 * PHASES) {
			const x = (ix - 4 * PHASES) * (1.0 / PHASES);
			const xPi = x * kPi;
			fsinc = (Math.sin(xPi) * izero(beta * Math.sqrt(1 - x * x * (1.0 / 16.0)))) / (izeroBeta * xPi);
		}
		table[i] = clamp(roundHalfAway(fsinc * cutoff * 32768), -32768, 32767);
	}
	return table;
}

export interface PolyphaseTables {
	readonly normal: Int16Array;
	readonly downsample13x: Int16Array;
	readonly downsample2x: Int16Array;
}

let polyphase: PolyphaseTables | undefined;
export function polyphaseTables(): PolyphaseTables {
	polyphase ??= {
		normal: kaiserSinc(9.6377, 0.97),
		downsample13x: kaiserSinc(8.5, 0.5),
		downsample2x: kaiserSinc(7.0, 0.425),
	};
	return polyphase;
}

let fir: Int16Array | undefined;
/** Windowed FIR table: 8193 phases, 8 taps, 4-term Kaiser window, cutoff 0.97. */
export function firTable(): Int16Array {
	if(fir) return fir;
	const cut = 0.97, width = 8, half = 0.5 * (width - 1), idl = (2.0 * Math.PI) / (width - 1);
	fir = new Int16Array(8193 * width);
	const coefs = new Float64Array(width);
	for(let phase = 0; phase < 8193; phase++) {
		const ofs = (phase - PHASES) / (2 * PHASES);
		let gain = 0;
		for(let i = 0; i < width; i++) {
			const posU = i - ofs;
			const pos = posU - half;
			if(Math.abs(pos) < 1e-8) {
				coefs[i] = cut;
			} else {
				const window = 0.40243 - 0.49804 * Math.cos(idl * posU) + 0.09831 * Math.cos(2.0 * idl * posU) - 0.00122 * Math.cos(3.0 * idl * posU);
				coefs[i] = window * (Math.sin(cut * (pos * Math.PI)) / (pos * Math.PI));
			}
			gain += coefs[i];
		}
		gain = 1 / gain;
		for(let i = 0; i < width; i++) {
			// As in upstream, a coefficient of exactly 1.0 would wrap around.
			fir[phase * width + i] = clamp(Math.floor(0.5 + 32768 * coefs[i] * gain), -32768, 32768);
		}
	}
	return fir;
}
