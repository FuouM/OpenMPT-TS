// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/RowVisitor.cpp.

import type { ModChannel } from './channel.ts';
import type { ModSequence } from './sequence.ts';
import type { SoundFileBase } from './soundfile.ts';

/** Remembers which rows have been played, together with the pattern loop state, to detect the song end. */
export class RowVisitor {
	private readonly snd: SoundFileBase;
	/** Per order: visited state of each row. */
	private visited: Uint8Array[] = [];
	private loopStates = new Map<number, Set<string>>();
	private rowsSpentInLoops = 0;
	private readonly sequence: ModSequence | null;

	/** Without a sequence, the current one of the module is used. */
	constructor(snd: SoundFileBase, sequence: ModSequence | null = null) {
		this.snd = snd;
		this.sequence = sequence;
		if(sequence) this.initialize();
	}

	private get order(): ModSequence { return this.sequence ?? this.snd.Order; }

	initialize(): void {
		this.visited = [];
		this.loopStates.clear();
		this.rowsSpentInLoops = 0;
		const end = this.order.lengthTailTrimmed();
		for(let ord = 0; ord < end; ord++) this.visited.push(new Uint8Array(this.rowCount(ord)));
	}

	private rowCount(ord: number): number {
		return this.snd.Patterns[this.order.at(ord)]?.numRows ?? 1;
	}

	/** Marks a row as visited. Returns true if it had been visited before in the same loop state. */
	visit(ord: number, row: number, channels: readonly ModChannel[], ignoreRow: boolean): boolean {
		const rows = this.visited[ord];
		if(!rows || row >= rows.length) return false;
		let state = ignoreRow ? 'i' : '';
		for(let i = 0; i < this.snd.GetNumChannels(); i++) {
			const count = channels[i].nPatternLoopCount;
			if(count) state += `${i}:${count},`;
		}
		const key = ord * 65536 + row;
		const states = this.loopStates.get(key);
		const wasVisited = rows[row] !== 0;
		if(!states && !state && wasVisited) return true;
		if(states?.has(state)) return true;
		if(state) this.rowsSpentInLoops++;
		if(states || state) {
			const set = states ?? new Set<string>();
			if(!states && wasVisited) set.add('');
			set.add(state);
			this.loopStates.set(key, set);
		}
		rows[row] = 1;
		return false;
	}

	/** Finds the first pattern in the order list of which no row has been played yet. */
	getFirstUnvisitedOrder(): number | null {
		for(let ord = 0; ord < this.visited.length; ord++) {
			if(this.snd.isPattern(this.order.at(ord)) && !this.visited[ord].includes(1)) return ord;
		}
		return null;
	}

	moveVisitedRowsFrom(other: RowVisitor): void {
		this.visited = other.visited;
		this.loopStates = other.loopStates;
	}

	/**
	 * Pattern loops can stack up exponentially, which can cause an effectively infinite amount of time to be spent on evaluating them.
	 * If this returns true, the evaluation should be aborted.
	 */
	isTooComplex(threshold: number): boolean { return this.rowsSpentInLoops >= threshold; }
	resetComplexity(): void { this.rowsSpentInLoops = 0; }
}
