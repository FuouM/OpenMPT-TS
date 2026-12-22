// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of common/serialization_utils.h and common/serialization_utils.cpp (container format "228" of the
// MPTM extensions), and of the integer encodings in src/mpt/io/io.hpp.

/**
 * Seekable input with the semantics of std::istream: reading past the end sets the `eof` and `fail` states, and nothing
 * can be read until they are cleared. Data that could not be read is zero.
 */
export class InStream {
	private readonly data: Uint8Array;
	private pos = 0;
	private eofbit = false;
	private failbit = false;

	constructor(data: Uint8Array) {
		this.data = data;
	}
	good(): boolean { return !this.eofbit && !this.failbit; }
	fail(): boolean { return this.failbit; }
	clear(): void { this.eofbit = this.failbit = false; }
	/** Current position, or -1 in failed state. */
	tell(): number {
		if(this.eofbit) this.failbit = true;
		return this.failbit ? -1 : this.pos;
	}
	seek(pos: number): void {
		this.eofbit = false;
		if(this.failbit) return;
		if(pos >= 0 && pos <= this.data.length) this.pos = pos;
		else this.failbit = true;
	}
	seekRelative(offset: number): void { this.seek(this.pos + offset); }
	/** Skips bytes. Reaching the end of the data is not a failure. */
	ignore(count: number): void {
		if(!this.good()) {
			this.failbit = true;
		} else if(count > this.data.length - this.pos) {
			this.pos = this.data.length;
			this.eofbit = true;
		} else {
			this.pos += count;
		}
	}
	/** Moves the position over `count` bytes and returns how many of them exist. */
	private advance(count: number): number {
		if(count <= 0) return 0;
		if(!this.good()) {
			this.failbit = true;
			return 0;
		}
		const available = Math.min(count, this.data.length - this.pos);
		if(available < count) this.eofbit = this.failbit = true;
		this.pos += available;
		return available;
	}

	/** Little-endian unsigned integer that is stored in `size` bytes. */
	uint(size: number): number {
		const start = this.pos, n = this.advance(size);
		let v = 0;
		for(let i = n - 1; i >= 0; i--) v = v * 256 + this.data[start + i];
		return v;
	}
	u8(): number { return this.uint(1); }
	u16(): number { return this.uint(2); }
	i16(): number { return (this.uint(2) << 16) >> 16; }
	u32(): number { return this.uint(4); }
	f32(): number {
		const u32 = new Uint32Array([this.uint(4)]);
		return new Float32Array(u32.buffer)[0];
	}
	/** Reads `count` bytes as a byte string. */
	str(count: number): string {
		const start = this.pos, n = this.advance(count);
		let s = '';
		for(let i = 0; i < n; i++) s += String.fromCharCode(this.data[start + i]);
		return s + '\0'.repeat(Math.max(0, count) - n);
	}
	private adaptive(lengthBits: number, additionalBytes: (length: number) => number): number {
		const first = this.u8(), scale = 1 << lengthBits;
		let v = first >> lengthBits, factor = 256 / scale;
		for(let i = additionalBytes(first & (scale - 1)); i > 0; i--, factor *= 256) v += this.u8() * factor;
		return v;
	}
	/** Integers of variable size; the number is the size of the integer type in upstream. */
	adaptive16(): number { return this.adaptive(1, n => n); }
	adaptive32(): number { return this.adaptive(2, n => n); }
	adaptive64(): number { return this.adaptive(2, n => (1 << n) - 1); }
	/** Byte string that follows its length, or null if it is truncated or longer than `maxLength`. */
	sizedStr(sizeBytes: number, maxLength = Infinity): string | null {
		if(this.tell() < 0) return null;
		const size = this.uint(sizeBytes);
		if(this.failbit || size > maxLength) return null;
		if(size > this.data.length - this.pos) {
			this.advance(size);
			return null;
		}
		return this.str(size);
	}
}

/** Growing, seekable output (std::ostringstream). */
export class OutStream {
	private data = new Uint8Array(256);
	private pos = 0;
	private size = 0;

	tell(): number { return this.pos; }
	/** Moves to a position within the data that has been written so far. */
	seek(pos: number): void { this.pos = Math.min(pos, this.size); }
	/** Everything that has been written. */
	bytes(): Uint8Array { return this.data.slice(0, this.size); }

	write(bytes: ArrayLike<number>): void {
		const end = this.pos + bytes.length;
		if(end > this.data.length) {
			const grown = new Uint8Array(Math.max(end, this.data.length * 2));
			grown.set(this.data);
			this.data = grown;
		}
		this.data.set(bytes, this.pos);
		this.pos = end;
		this.size = Math.max(this.size, end);
	}
	/** Little-endian integer; negative values are written as two's complement. */
	uint(v: number, size: number): void {
		const out = new Uint8Array(size);
		for(let i = 0; i < size; i++) {
			out[i] = v % 256;
			v = Math.floor(v / 256);
		}
		this.write(out);
	}
	u8(v: number): void { this.uint(v, 1); }
	u16(v: number): void { this.uint(v, 2); }
	u32(v: number): void { this.uint(v, 4); }
	f32(v: number): void { this.write(new Uint8Array(new Float32Array([v]).buffer)); }
	/** Writes a byte string. */
	str(s: string): void { this.write(Uint8Array.from(s, c => c.charCodeAt(0))); }
	/** Byte string that follows its length. Strings that are too long are not written at all. */
	sizedStr(s: string, sizeBytes: number): void {
		if(s.length >= 256 ** sizeBytes) return;
		this.uint(s.length, sizeBytes);
		this.str(s);
	}
	adaptive16(v: number): void {
		if(v < 0x80) this.u8(v * 2);
		else if(v < 0x8000) this.u16(v * 2 + 1);
	}
	adaptive32(v: number): void {
		const length = v < 0x40 ? 0 : v < 0x4000 ? 1 : v < 0x400000 ? 2 : 3;
		if(v < 0x40000000) this.uint(v * 4 + length, length + 1);
	}
	/** `minSize` reserves more space than necessary. */
	adaptive64(v: number, minSize = 1): void {
		const length = v < 0x40 && minSize <= 1 ? 0 : v < 0x4000 && minSize <= 2 ? 1 : v < 0x40000000 && minSize <= 4 ? 2 : 3;
		if(length < 3) {
			this.uint(v * 4 + length, 1 << length);
		} else {
			// Avoids losing the low bits of large numbers
			this.u32((v % 0x40000000) * 4 + length);
			this.u32(Math.floor(v / 0x40000000));
		}
	}
}

/** Size that is passed to item readers if the file does not contain it. */
export const INVALID_DATASIZE = -1;

/** Reasons for the failure of reading or writing, and notes about unusual files. */
export const SsbStatus = {
	SNR_ZEROENTRYCOUNT: 0x01,
	SNR_NO_ENTRYIDS_WITH_CUSTOMID_DEFINED: 0x02,
	SNR_LOADING_OBJECT_WITH_LARGER_VERSION: 0x04,

	SNR_BADSTREAM_AFTER_MAPHEADERSEEK: 0x0100,
	SNR_STARTBYTE_MISMATCH: 0x0200,
	SNR_BADSTREAM_AT_MAP_READ: 0x0400,
	SNR_OBJECTCLASS_IDMISMATCH: 0x1000,
	SNR_TOO_MANY_ENTRIES_TO_READ: 0x2000,
	SNR_INSUFFICIENT_RPOSTYPE: 0x4000,

	SNW_MAX_WRITE_COUNT_REACHED: 0x080000,
	SNRW_BADGIVEN_STREAM: 0x01000000,
} as const;
const FAILURE_MASK = 0xFFFFFF00;

const ENTRY_ID = '228';
const ID_SIZE_VARIABLE = 0xFFFF;
const FLAG_BYTE = 0;

/** Entry id for a number (upstream: ID::FromInt). */
export function intId(v: number, size: number): string {
	let s = '';
	for(let i = 0; i < size; i++) s += String.fromCharCode((v >> (i * 8)) & 0xFF);
	return s;
}

export interface SsbEntry {
	/** Byte string. */
	id: string;
	/** Relative to the start of the object; 0 if unknown. */
	start: number;
	/** {@link INVALID_DATASIZE} if unknown. */
	size: number;
}

/** Reads the data of an item. The stream is at its start; `size` may be {@link INVALID_DATASIZE}. */
export type ItemReader = (stream: InStream, size: number) => void;

/** Reads an object that consists of items with ids. */
export class SsbRead {
	/** Combination of {@link SsbStatus} values. */
	status = 0;
	/** Version of the program that wrote the object. */
	version = 0;
	private readonly stream: InStream;
	private entries: SsbEntry[] = [];
	private numEntries = 0;
	private nextEntry = 0;
	private counter = 0;
	private fixedEntrySize = 0;
	private idBytes = ID_SIZE_VARIABLE;
	private posStart = 0;
	private mapBegin = 0;
	private endOfHeader = 0;
	private posDataBegin = 0;
	private posMapEnd = 0;
	private mapCached = false;
	private hasMap = false;
	private hasIds = false;
	private hasStart = false;
	private hasSize = false;
	private hasDesc = false;
	private wideDesc = false;

	constructor(stream: InStream) {
		this.stream = stream;
	}
	hasFailed(): boolean { return (this.status & FAILURE_MASK) !== 0; }

	/** Reads the header. Must be called before anything else. */
	beginRead(id: string, version: number): void {
		const { stream } = this;
		this.status = 0;
		if(!stream.good()) {
			this.status |= SsbStatus.SNRW_BADGIVEN_STREAM;
			return;
		}
		this.posStart = stream.tell();
		if(stream.str(ENTRY_ID.length) !== ENTRY_ID) {
			this.status |= SsbStatus.SNR_STARTBYTE_MISMATCH;
			return;
		}
		if(stream.str(stream.u8()) !== id) {
			this.status |= SsbStatus.SNR_OBJECTCLASS_IDMISMATCH;
			return;
		}

		const header = stream.u8();
		this.idBytes = (header & 3) === 3 ? 4 : header & 3;
		this.wideDesc = (header & 0x40) !== 0;

		// Read the known part of the additional header data and ignore the rest
		const headerDataSize = stream.adaptive32();
		let flags = 0;
		if(headerDataSize >= 2) {
			const isFlags = stream.u8() === FLAG_BYTE;
			if(isFlags) flags = stream.u8();
			stream.ignore(headerDataSize - (isFlags ? 2 : 1));
		}
		if(header & 0x10) {
			this.version = stream.adaptive64();
			if(this.version > version) this.status |= SsbStatus.SNR_LOADING_OBJECT_WITH_LARGER_VERSION;
		}
		if(header & 0x20) stream.ignore(stream.u8());
		if(flags & 1) {
			const size = stream.u8();
			this.idBytes = size & 1 ? ID_SIZE_VARIABLE : size >> 1;
			if(!this.idBytes) this.status |= SsbStatus.SNR_NO_ENTRYIDS_WITH_CUSTOMID_DEFINED;
		}
		this.fixedEntrySize = flags & 2 ? stream.adaptive32() : 0;

		this.hasStart = (header & 0x04) !== 0;
		this.hasSize = (header & 0x08) !== 0;
		this.hasIds = this.idBytes > 0;
		this.hasDesc = (header & 0x80) !== 0;
		this.hasMap = this.hasIds || this.hasStart || this.hasSize || this.hasDesc;

		if(flags & 4) stream.ignore(stream.adaptive16() * (this.wideDesc ? 2 : 1));
		if(flags & 8) stream.ignore(5);

		const numEntries = stream.adaptive64();
		if(numEntries > 16000) {
			this.status |= SsbStatus.SNR_TOO_MANY_ENTRIES_TO_READ;
			return;
		}
		this.numEntries = numEntries;
		if(!numEntries) this.status |= SsbStatus.SNR_ZEROENTRYCOUNT;

		const mapBegin = this.hasMap ? stream.adaptive64() : 0;
		const endOfHeader = stream.tell() - this.posStart;
		if(endOfHeader < 0) {
			this.status |= SsbStatus.SNR_INSUFFICIENT_RPOSTYPE;
			return;
		}
		this.endOfHeader = endOfHeader;
		this.mapBegin = this.hasMap ? mapBegin : endOfHeader;
		if(!this.hasMap) this.posMapEnd = this.posStart + endOfHeader;
	}

	/** Calls `read` for the item with the given id. Returns false if there is no such item. */
	readItem(id: string, read: ItemReader): boolean {
		const entry = this.find(id);
		this.stream.tell();
		if(!entry && this.hasIds) return false;
		read(this.stream, entry ? entry.size : INVALID_DATASIZE);
		this.counter++;
		return true;
	}
	/** Reads an unsigned integer of up to `size` bytes, or returns `missing` if there is no such item. */
	readUint(id: string, size: number, missing: number): number {
		let v = missing;
		this.readItem(id, (stream, dataSize) => { v = stream.uint(dataSize === INVALID_DATASIZE ? size : Math.min(size, dataSize)); });
		return v;
	}
	/** Reads a float, or returns `missing` if there is no such item. */
	readFloat(id: string, missing: number): number {
		let v = missing;
		this.readItem(id, (stream, dataSize) => {
			if(dataSize === INVALID_DATASIZE || dataSize === 4) {
				v = stream.f32();
			} else {
				stream.seekRelative(Math.min(dataSize, 4));
				v = 0;
			}
		});
		return v;
	}
	/** Reads a byte string, or returns `missing` if there is no such item. */
	readString(id: string, missing: string): string {
		let v = missing;
		this.readItem(id, stream => { v = readItemString(stream); });
		return v;
	}

	/** All items in the order of the file, for files in which ids are not unique. */
	allEntries(): readonly SsbEntry[] {
		if(!this.mapCached) this.cacheMap();
		return this.entries;
	}
	/** Reads one of {@link allEntries}. */
	readEntry(entry: SsbEntry, read: ItemReader): void {
		this.stream.clear();
		if(entry.start !== 0) this.stream.seek(this.posStart + entry.start);
		read(this.stream, entry.size);
		this.counter++;
	}

	private cacheMap(): void {
		const { stream, entries } = this;
		if(this.hasMap || this.fixedEntrySize > 0) {
			stream.seek(this.posStart + this.mapBegin);
			if(stream.fail()) {
				this.status |= SsbStatus.SNR_BADSTREAM_AFTER_MAPHEADERSEEK;
				return;
			}
			while(entries.length < this.numEntries) entries.push({ id: '', start: 0, size: INVALID_DATASIZE });
			for(let i = 0; i < this.numEntries; i++) {
				if(stream.fail()) {
					this.status |= SsbStatus.SNR_BADSTREAM_AT_MAP_READ;
					return;
				}
				const entry = entries[i];
				entry.id = stream.str(this.idBytes === ID_SIZE_VARIABLE ? stream.adaptive16() : this.idBytes);
				if(this.hasStart) entry.start = stream.adaptive64();
				if(this.fixedEntrySize > 0) entry.size = this.fixedEntrySize;
				else if(this.hasSize) entry.size = stream.adaptive64();
				// Without positions, they follow from the sizes. They are relative to the start of the data here.
				if(entry.size !== INVALID_DATASIZE && !this.hasStart) entry.start = i > 0 ? entries[i - 1].start + entries[i - 1].size : 0;
				if(this.hasDesc) stream.ignore(stream.adaptive16() * (this.wideDesc ? 2 : 1));
			}
			this.posMapEnd = stream.tell();
		}
		this.mapCached = true;
		this.posDataBegin = this.mapBegin === this.endOfHeader ? this.posMapEnd : this.posStart + this.endOfHeader;
		stream.seek(this.posDataBegin);
		if(!this.hasStart && (this.hasSize || this.fixedEntrySize > 0)) {
			for(const entry of entries) entry.start += this.posDataBegin - this.posStart;
		}
	}

	private find(id: string): SsbEntry | null {
		const { stream } = this;
		stream.clear();
		if(!this.mapCached) this.cacheMap();
		if(this.fixedEntrySize > 0 && !this.hasStart && !this.hasSize) stream.seek(this.posDataBegin + this.fixedEntrySize * this.counter);
		if(!this.hasIds) return null;
		const { entries } = this;
		for(let n = 0; n < entries.length; n++) {
			const i = (n + this.nextEntry) % entries.length, entry = entries[i];
			if(entry.id !== id) continue;
			this.nextEntry = (i + 1) % entries.length;
			if(entry.start !== 0) stream.seek(this.posStart + entry.start);
			return entry;
		}
		return null;
	}
}

/** Reads a byte string whose first byte tells the size of the length field. */
function readItemString(stream: InStream): string {
	const first = stream.u8();
	const length = Math.floor((first + 256 * stream.uint(Math.min(3, (first & 12) >> 2))) / 16);
	const stored = Math.min(length, 1000000);
	const s = stream.str(stored);
	if(length > stored) stream.ignore(length - stored);
	return s;
}

/** Writes an object that consists of items with ids. */
export class SsbWrite {
	/** Combination of {@link SsbStatus} values. */
	status = 0;
	private readonly stream: OutStream;
	private readonly map = new OutStream();
	private counter = 0;
	private posStart = 0;
	private posEntryCount = 0;

	constructor(stream: OutStream) {
		this.stream = stream;
	}
	hasFailed(): boolean { return (this.status & FAILURE_MASK) !== 0; }

	/** Writes the header. */
	beginWrite(id: string, version: number): void {
		const { stream } = this;
		this.posStart = stream.tell();
		stream.str(ENTRY_ID);
		stream.sizedStr(id, 1);
		// Ids of variable size, positions, sizes, version number
		stream.u8(0x1F);
		stream.adaptive32(2);
		stream.u8(FLAG_BYTE);
		stream.u8(1);
		stream.adaptive64(version);
		stream.u8(1);
		// The number of entries and the position of the map are only known at the end
		this.posEntryCount = stream.tell();
		stream.u16(0);
		stream.uint(0, 8);
	}
	writeItem(id: string, write: (stream: OutStream) => void): void {
		const { stream, map } = this, start = stream.tell();
		write(stream);
		map.adaptive16(id.length);
		map.str(id);
		map.adaptive64(start - this.posStart);
		map.adaptive64(stream.tell() - start);
		if(++this.counter >= 0x3FFF) {
			this.finishWrite();
			this.status |= SsbStatus.SNW_MAX_WRITE_COUNT_REACHED;
		}
	}
	writeUint(id: string, v: number, size: number): void { this.writeItem(id, stream => stream.uint(v, size)); }
	writeFloat(id: string, v: number): void { this.writeItem(id, stream => stream.f32(v)); }
	/** Writes a byte string. */
	writeString(id: string, s: string): void {
		this.writeItem(id, stream => {
			stream.u32(s.length * 16 + 12);
			stream.str(s);
		});
	}
	/** Writes the map with the positions of all items. */
	finishWrite(): void {
		const { stream } = this, mapStart = stream.tell();
		stream.write(this.map.bytes());
		const end = stream.tell();
		stream.seek(this.posEntryCount);
		stream.adaptive64(this.counter, 2);
		stream.adaptive64(mapStart - this.posStart, 8);
		stream.seek(end);
	}
}
