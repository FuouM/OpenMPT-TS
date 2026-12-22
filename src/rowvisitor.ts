// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/RowVisitor.cpp.

import type { ModChannel } from './channel.ts';
import type { SoundFileBase } from './soundfile.ts';

/** Remembers which rows have been played, together with the pattern loop state, to detect the song end. */
export class RowVisitor {
	private readonly snd: SoundFileBase;
	/** Per order: visited state of each row. */
	private visited: Uint8Array[] = [];
	private loopStates = new Map<number, Set<string>>();

	constructor(snd: SoundFileBase) {
		this.snd = snd;
	}

	initialize(): void {
		this.visited = [];
		this.loopStates.clear();
		const end = this.snd.Order.lengthTailTrimmed();
		for(let ord = 0; ord < end; ord++) this.visited.push(new Uint8Array(this.rowCount(ord)));
	}

	private rowCount(ord: number): number {
		return this.snd.Patterns[this.snd.Order.at(ord)]?.numRows ?? 1;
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
		if(states || state) {
			const set = states ?? new Set<string>();
			if(!states && wasVisited) set.add('');
			set.add(state);
			this.loopStates.set(key, set);
		}
		rows[row] = 1;
		return false;
	}
}
