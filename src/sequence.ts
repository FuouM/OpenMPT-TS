// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the playback related parts of soundlib/ModSequence.cpp.

import { MAX_TICKS_PER_ROW, ORDERINDEX_INVALID, PATTERNINDEX_INVALID, PATTERNINDEX_SKIP, TEMPO_FRACT } from './defs.ts';

export class ModSequence {
	readonly orders: number[] = [];
	name = '';
	restartPos = 0;
	/** Default tempo in units of 1 / TEMPO_FRACT BPM. */
	defaultTempo = 125 * TEMPO_FRACT;
	defaultSpeed = 6;

	get length(): number { return this.orders.length; }
	at(ord: number): number { return ord < this.orders.length ? this.orders[ord] : PATTERNINDEX_INVALID; }

	setDefaultTempoInt(bpm: number): void { this.defaultTempo = (bpm || 125) * TEMPO_FRACT; }
	/** Tempo in units of 1 / TEMPO_FRACT BPM. */
	setDefaultTempo(tempo: number): void {
		this.defaultTempo = tempo < TEMPO_FRACT ? 125 * TEMPO_FRACT : Math.min(tempo, 65535 * TEMPO_FRACT);
	}
	setDefaultSpeed(speed: number): void { this.defaultSpeed = Math.min(speed, MAX_TICKS_PER_ROW) || 6; }

	/** Reads one byte per order, translating the format's stop and skip markers. */
	assignBytes(bytes: Uint8Array, stopIndex = ORDERINDEX_INVALID, skipIndex = ORDERINDEX_INVALID): void {
		this.orders.length = 0;
		for(const b of bytes) {
			this.orders.push(b === stopIndex ? PATTERNINDEX_INVALID : b === skipIndex ? PATTERNINDEX_SKIP : b);
		}
	}
	lengthTailTrimmed(): number {
		let n = this.orders.length;
		while(n > 0 && this.orders[n - 1] === PATTERNINDEX_INVALID) n--;
		return n;
	}
	/** Finds an order item that contains a pattern, continuing at the start of the list if necessary. */
	findOrder(pat: number, startSearchAt = 0): number {
		const { orders } = this;
		if(startSearchAt >= orders.length) return ORDERINDEX_INVALID;
		let ord = orders.indexOf(pat, startSearchAt);
		if(ord < 0) ord = orders.indexOf(pat);
		return ord < 0 ? ORDERINDEX_INVALID : ord;
	}
	replace(from: number, to: number): void {
		for(let i = 0; i < this.orders.length; i++) if(this.orders[i] === from) this.orders[i] = to;
	}
	/** Removes unused trailing entries. */
	shrink(): void { this.orders.length = this.lengthTailTrimmed(); }
}
