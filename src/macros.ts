// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/MIDIMacros.cpp and soundlib/MIDIMacroParser.cpp.
// There is no MIDI output, so the global macros are only kept for saving.

const MACRO_LENGTH = 32;
const hex2 = (v: number): string => v.toString(16).toUpperCase().padStart(2, '0');

/** Zxx macro configuration: 16 parametered macros (SFx) and 128 fixed macros (Zxx). */
export class MidiMacroConfig {
	/** Start, stop, clock tick, note on, note off, volume, panning, bank and program. */
	readonly Global: string[] = [];
	readonly SFx: string[] = [];
	readonly Zxx: string[] = [];

	constructor() { this.reset(); }

	reset(): void {
		['FF', 'FC', '', '9c n v', '9c n 0', '', '', '', 'Cc p'].forEach((macro, i) => { this.Global[i] = macro; });
		for(let i = 0; i < 16; i++) this.SFx[i] = i === 0 ? 'F0F000z' : '';
		for(let i = 0; i < 128; i++) this.Zxx[i] = i < 16 ? 'F0F001' + hex2(i * 8) : '';
	}
	clearZxxMacros(): void {
		this.SFx.fill('');
		this.Zxx.fill('');
	}
	/** Loads the 4896 byte on-disk structure (9 global, 16 SFx and 128 Zxx macros of 32 characters). */
	load(raw: Uint8Array): void {
		for(let i = 0; i < 9 + 16 + 128; i++) {
			let s = '';
			for(let j = 0; j < MACRO_LENGTH - 1; j++) {
				const c = raw[i * MACRO_LENGTH + j] ?? 0;
				if(c === 0) break;
				s += c < 32 || c >= 127 ? ' ' : String.fromCharCode(c);
			}
			if(i < 9) this.Global[i] = s;
			else if(i < 9 + 16) this.SFx[i - 9] = s;
			else this.Zxx[i - 9 - 16] = s;
		}
	}
	/** Creates the structure that is read by {@link load}. */
	serialize(): Uint8Array {
		const out = new Uint8Array((9 + 16 + 128) * MACRO_LENGTH);
		[...this.Global, ...this.SFx, ...this.Zxx].forEach((macro, i) => {
			for(let j = 0; j < Math.min(macro.length, MACRO_LENGTH - 1); j++) out[i * MACRO_LENGTH + j] = macro.charCodeAt(j);
		});
		return out;
	}
	isDefault(): boolean {
		const other = new MidiMacroConfig().serialize();
		return this.serialize().every((v, i) => v === other[i]);
	}
	/** Translates macros of old ModPlug Tracker versions to the current syntax. */
	upgrade(): void {
		const fix = (s: string): string => s.replace(/[a-fKkXxYy]/g, c => (/[a-f]/.test(c) ? c.toUpperCase() : /[Kk]/.test(c) ? 'c' : 'z'));
		for(let i = 0; i < 16; i++) this.SFx[i] = fix(this.SFx[i]);
		for(let i = 0; i < 128; i++) this.Zxx[i] = fix(this.Zxx[i]);
	}
}

/**
 * Expands a macro string to MIDI bytes. Hexadecimal digits are literal nibbles; `variable` supplies
 * the value of any letter, or null if the letter is not known.
 */
export function expandMacro(macro: string, variable: (name: string, out: readonly number[]) => number | null): number[] {
	const out: number[] = [];
	let highNibble = -1;
	for(const c of macro) {
		if(out.length >= macro.length + 1) break;
		if(/[0-9A-F]/.test(c)) {
			const v = parseInt(c, 16);
			if(highNibble < 0) {
				highNibble = v;
			} else {
				out.push((highNibble << 4) | v);
				highNibble = -1;
			}
			continue;
		}
		if(c === 'c') {
			const v = variable(c, out)!;
			if(highNibble < 0) {
				highNibble = v;
			} else {
				out.push(((highNibble << 4) | v) & 0xFF);
				highNibble = -1;
			}
			continue;
		}
		const v = variable(c, out);
		if(v === null) continue;
		if(highNibble >= 0) {
			out.push(highNibble);
			highNibble = -1;
		}
		out.push(v & 0xFF);
	}
	if(highNibble >= 0) out.push(highNibble);
	return out;
}

function eventLength(firstByte: number): number {
	switch(firstByte & 0xF0) {
	case 0xC0:
	case 0xD0:
		return 2;
	case 0xF0:
		return firstByte === 0xF1 || firstByte === 0xF3 ? 2 : firstByte === 0xF2 ? 3 : 1;
	default:
		return 3;
	}
}

/** Splits a macro's bytes into messages. OpenMPT's internal messages are F0 F0 xx yy and F0 F1 xx yy. */
export function* splitMessages(data: readonly number[]): Generator<readonly number[]> {
	let pos = 0;
	let runningStatus = 0;
	while(pos < data.length) {
		let len: number;
		if(data[pos] === 0xF0) {
			if(data.length - pos >= 4 && (data[pos + 1] === 0xF0 || data[pos + 1] === 0xF1)) {
				len = 4;
			} else {
				const end = data.indexOf(0xF7, pos + 1);
				len = end < 0 ? data.length - pos : end - pos + 1;
			}
		} else if(!(data[pos] & 0x80)) {
			if(!runningStatus) {
				pos++;
				continue;
			}
			len = Math.min(eventLength(runningStatus) - 1, data.length - pos);
		} else {
			len = Math.min(eventLength(data[pos]), data.length - pos);
		}
		if(len === 0) return;
		if(data[pos] < 0xF0) runningStatus = data[pos];
		yield data.slice(pos, pos + len);
		pos += len;
	}
}
