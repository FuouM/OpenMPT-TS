// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Fixed-width struct members. The replayer relies on C++ integer wrap-around in many places
// (uint8 vibrato positions, int16 fine-tunes, ...), so such members live in typed arrays.

type FieldType = 'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'i32';
export type Layout = Partial<Record<FieldType, readonly string[]>>;

const SIZES: Record<FieldType, number> = { u32: 4, i32: 4, u16: 2, i16: 2, u8: 1, i8: 1 };

/** Backing storage shared by all fixed-width members of one struct instance. */
export class FieldStore {
	readonly raw: Uint8Array;
	readonly u8: Uint8Array;
	readonly i8: Int8Array;
	readonly u16: Uint16Array;
	readonly i16: Int16Array;
	readonly u32: Uint32Array;
	readonly i32: Int32Array;
	constructor(size: number) {
		const buffer = new ArrayBuffer(size);
		this.raw = new Uint8Array(buffer);
		this.u8 = this.raw;
		this.i8 = new Int8Array(buffer);
		this.u16 = new Uint16Array(buffer);
		this.i16 = new Int16Array(buffer);
		this.u32 = new Uint32Array(buffer);
		this.i32 = new Int32Array(buffer);
	}
}

/** Defines accessors for all members on the prototype and returns the storage size in bytes. */
export function defineFields(proto: object, layout: Layout): number {
	let offset = 0;
	for(const type of ['u32', 'i32', 'u16', 'i16', 'u8', 'i8'] as const) {
		for(const name of layout[type] ?? []) {
			const index = offset / SIZES[type];
			offset += SIZES[type];
			Object.defineProperty(proto, name, { ...makeAccessor(type, index), enumerable: true, configurable: true });
		}
	}
	return (offset + 7) & ~7;
}

function makeAccessor(type: FieldType, i: number): PropertyDescriptor {
	type Self = { store: FieldStore };
	switch(type) {
	case 'u8': return { get(this: Self) { return this.store.u8[i]; }, set(this: Self, v: number) { this.store.u8[i] = v; } };
	case 'i8': return { get(this: Self) { return this.store.i8[i]; }, set(this: Self, v: number) { this.store.i8[i] = v; } };
	case 'u16': return { get(this: Self) { return this.store.u16[i]; }, set(this: Self, v: number) { this.store.u16[i] = v; } };
	case 'i16': return { get(this: Self) { return this.store.i16[i]; }, set(this: Self, v: number) { this.store.i16[i] = v; } };
	case 'u32': return { get(this: Self) { return this.store.u32[i]; }, set(this: Self, v: number) { this.store.u32[i] = v; } };
	case 'i32': return { get(this: Self) { return this.store.i32[i]; }, set(this: Self, v: number) { this.store.i32[i] = v; } };
	}
}

/** Type of the accessors that {@link defineFields} installs for a layout. */
export type Fields<L extends Layout> = Record<Extract<L[keyof L], readonly string[]>[number], number>;
