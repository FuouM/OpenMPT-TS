// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Integer arithmetic and binary reading helpers mirroring C++ semantics.

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** 32-bit truncating integer division, like C++ `a / b` on ints. */
export const idiv = (a: number, b: number): number => (a / b) | 0;

export const toInt8 = (v: number): number => (v << 24) >> 24;
export const toInt16 = (v: number): number => (v << 16) >> 16;

/** std::round: rounds halfway cases away from zero. */
export const roundHalfAway = (v: number): number => (v < 0 ? -Math.floor(-v + 0.5) : fixUp(v));
const fixUp = (v: number): number => {
	const f = Math.floor(v);
	return v - f >= 0.5 ? f + 1 : f;
};

export const saturateRoundInt32 = (v: number): number => {
	const a = Math.abs(v);
	const r = fixUp(a);
	return clamp(v < 0 ? -r : r, -2147483648, 2147483647) | 0;
};
export const saturateRoundUint32 = (v: number): number => (v <= 0 ? 0 : Math.min(fixUp(v), 0xFFFFFFFF));

/** (a * b) / c with a 64-bit intermediate, truncating. */
export function muldiv(a: number, b: number, c: number): number {
	const p = a * b;
	if(Number.isSafeInteger(p)) return Math.trunc(p / c);
	return Number((BigInt(a) * BigInt(b)) / BigInt(c));
}

/** (a * b + c / 2) / c with a 64-bit intermediate, truncating. Rounds to nearest for positive products. */
export function muldivr(a: number, b: number, c: number): number {
	const half = Math.trunc(c / 2);
	const p = a * b;
	if(Math.abs(p) < 2 ** 52) return Math.trunc((p + half) / c);
	return Number((BigInt(a) * BigInt(b) + BigInt(half)) / BigInt(c));
}

/** Upper-case hexadecimal number, padded with zeros. */
export const hex = (v: number, digits: number): string => v.toString(16).toUpperCase().padStart(digits, '0');

/** Fixed-size string where the unused part is filled with spaces or nulls. */
export const spacePadded = (s: string): string => s.replace(/\0/g, ' ').replace(/ +$/, '');
export const nullTerminated = (s: string): string => {
	const i = s.indexOf('\0');
	return i < 0 ? s : s.slice(0, i);
};

/** Bounds-checked little/big-endian reader. Reads past the end yield zero, as in OpenMPT's FileReader. */
export class FileReader {
	readonly data: Uint8Array;
	private pos = 0;

	constructor(data: Uint8Array) {
		this.data = data;
	}
	get length(): number { return this.data.length; }
	get position(): number { return this.pos; }
	get bytesLeft(): number { return this.data.length - this.pos; }
	canRead(n: number): boolean { return n >= 0 && n <= this.bytesLeft; }
	seek(pos: number): boolean {
		if(pos < 0 || pos > this.data.length) return false;
		this.pos = pos;
		return true;
	}
	/** Advances the cursor; stops at the end of the file if there is not enough data. */
	skip(n: number): boolean {
		if(this.canRead(n)) {
			this.pos += n;
			return true;
		}
		this.pos = this.data.length;
		return false;
	}
	skipBack(n: number): void { this.pos = Math.max(0, this.pos - n); }
	private le(n: number): number {
		if(!this.canRead(n)) return 0;
		let v = 0;
		for(let i = n - 1; i >= 0; i--) v = v * 256 + this.data[this.pos + i];
		this.pos += n;
		return v;
	}
	private be(n: number): number {
		if(!this.canRead(n)) return 0;
		let v = 0;
		for(let i = 0; i < n; i++) v = v * 256 + this.data[this.pos + i];
		this.pos += n;
		return v;
	}
	u8(): number { return this.le(1); }
	i8(): number { return toInt8(this.le(1)); }
	u16(): number { return this.le(2); }
	u32(): number { return this.le(4); }
	i16(): number { return toInt16(this.le(2)); }
	i32(): number { return this.le(4) | 0; }
	u24(): number { return this.le(3); }
	u16be(): number { return this.be(2); }
	i16be(): number { return toInt16(this.be(2)); }
	u24be(): number { return this.be(3); }
	u32be(): number { return this.be(4); }
	i32be(): number { return this.be(4) | 0; }
	f32(): number { return new DataView(this.bytes(4).buffer).getFloat32(0, true); }
	f32be(): number { return new DataView(this.bytes(4).buffer).getFloat32(0); }
	f64(): number { return new DataView(this.bytes(8).buffer).getFloat64(0, true); }
	f64be(): number { return new DataView(this.bytes(8).buffer).getFloat64(0); }
	/** Like `count` calls of u16, u16be, u32... */
	array(count: number, read: 'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'u16be' | 'i16be' | 'u32be'): number[] {
		return Array.from({ length: count }, () => this[read]());
	}
	/** Reads a null-terminated string and skips the terminator. */
	cstr(maxLength = Infinity): string {
		let s = '';
		while(this.pos < this.data.length && s.length < maxLength) {
			const c = this.data[this.pos++];
			if(!c) break;
			s += String.fromCharCode(c);
		}
		return s;
	}
	/** Variable-length integer as used in MIDI files. */
	varInt(): number {
		let v = 0, b: number;
		do {
			if(this.bytesLeft < 1) return 0;
			b = this.u8();
			v = v * 128 + (b & 0x7F);
		} while(b & 0x80);
		return v;
	}
	/** Reads `count` bytes; missing bytes are zero. */
	bytes(count: number): Uint8Array {
		const out = new Uint8Array(count);
		const avail = Math.min(count, this.bytesLeft);
		out.set(this.data.subarray(this.pos, this.pos + avail));
		this.pos += avail;
		return out;
	}
	/** Reads `count` bytes. If there are fewer bytes left, returns zeros and does not advance (upstream: ReadStruct, ReadArray). */
	exact(count: number): Uint8Array { return this.canRead(count) ? this.bytes(count) : new Uint8Array(count); }
	/** Reads `count` bytes as a byte string. */
	str(count: number): string {
		let s = '';
		for(const b of this.bytes(count)) s += String.fromCharCode(b);
		return s;
	}
	magic(m: string): boolean {
		if(!this.canRead(m.length)) return false;
		for(let i = 0; i < m.length; i++) {
			if(this.data[this.pos + i] !== m.charCodeAt(i)) return false;
		}
		this.pos += m.length;
		return true;
	}
	/** Sub-reader over the next `n` bytes (fewer at the end of the file), and skips them. */
	chunk(n: number): FileReader {
		const end = Math.min(this.pos + n, this.data.length);
		const r = new FileReader(this.data.subarray(this.pos, end));
		this.pos = end;
		return r;
	}
	/** Sub-reader over a structure of `n` bytes. If there is not enough data left, all fields are zero and the cursor does not move. */
	struct(n: number): FileReader { return this.canRead(n) ? this.chunk(n) : new FileReader(new Uint8Array(n)); }
	/** Sub-reader over the given part of the file. Does not move the cursor. */
	sub(pos: number, length = Infinity): FileReader {
		const start = Math.min(pos, this.data.length);
		return new FileReader(this.data.subarray(start, Math.min(start + length, this.data.length)));
	}
	/** Little-endian integer with a size taken from the file. Oversized values use the low bytes. */
	sizedInt(size: number, destSize = 4): number {
		if(!this.canRead(size)) return 0;
		const start = this.pos;
		const v = this.le(Math.min(size, destSize));
		this.pos = start + size;
		return v;
	}
}
