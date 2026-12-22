// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Output stream of the module writers.

import * as D from '../defs.ts';
import { OutStream } from '../loaders/ssb.ts';
import type { ModCommand, Pattern } from '../modcommand.ts';
import type { SoundFileBase } from '../soundfile.ts';
import type { ModSequence } from '../sequence.ts';

/** Version that is stored in saved modules, 1.32.13.00 */
export const SAVE_VERSION = 0x01321300;
export const SAVE_TRACKER_NAME = 'OpenMPT 1.32.13.00';

export interface SaveOptions {
	/** Only write what is understood by the original tracker, without any extensions of OpenMPT. */
	compat?: boolean;
	/** Use the sample compression of Impulse Tracker (only for IT and MPTM). */
	compress?: boolean;
}

export class Writer extends OutStream {
	/** Moves to any position. Seeking past the end fills the gap with zeros. */
	override seek(pos: number): void {
		super.seek(pos);
		if(pos > this.tell()) this.write(new Uint8Array(pos - this.tell()));
	}
	zeros(count: number): void { this.write(new Uint8Array(count)); }
	/** Fixed-size string field that is filled with zeros, or `fill`. It is not necessarily null-terminated. */
	field(s: string, size: number, fill = '\0'): void { this.str(s.slice(0, size).padEnd(size, fill)); }
	/** Fixed-size string field that always ends with a null character. */
	fieldZ(s: string, size: number): void { this.field(s.slice(0, size - 1), size); }
	u16be(v: number): void { this.write([(v >> 8) & 0xFF, v & 0xFF]); }
}

export const isEmptyCommand = (m: ModCommand): boolean => !m.note && !m.instr && !m.volcmd && !m.command;
export function isEmptyPattern(pattern: Pattern): boolean {
	let empty = true;
	pattern.forEach(m => { empty &&= isEmptyCommand(m); });
	return empty;
}
/** Number of patterns up to the last existing one. */
export function numPatterns(snd: SoundFileBase): number {
	let count = snd.Patterns.length;
	while(count > 0 && !snd.isPattern(count - 1)) count--;
	return count;
}
/** Order list with one byte per item. Missing items are filled with the stop marker. */
export function orderBytes(order: ModSequence, count: number, stopIndex = 0xFF, ignoreIndex = 0xFE): Uint8Array {
	const out = new Uint8Array(count).fill(stopIndex);
	for(let i = 0; i < Math.min(count, order.length); i++) {
		const pat = order.at(i);
		if(pat !== D.PATTERNINDEX_INVALID) out[i] = pat > 0xFF ? ignoreIndex : pat;
	}
	return out;
}
