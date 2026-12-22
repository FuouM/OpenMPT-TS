// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/ContainerMMCMP.cpp, ContainerPP20.cpp, ContainerUMX.cpp and ContainerXPK.cpp.

import { FileReader } from '../util.ts';
import { BitReader } from './sampleio.ts';
import { UnrealPackage } from './umx.ts';

type Unpacker = (data: Uint8Array) => Uint8Array | null;

/** Unpacks a compressed file or package. Returns null if the file is not packed, or if the packed data is invalid. */
export function unpackContainer(data: Uint8Array): { type: string, data: Uint8Array } | null {
	const unpackers: [string, Unpacker][] = [['xpk', unpackXPK], ['ppm', unpackPP20], ['mmcmp', unpackMMCMP], ['umx', unpackUMX]];
	for(const [type, unpack] of unpackers) {
		const unpacked = unpack(data);
		if(unpacked) return { type, data: unpacked };
	}
	return null;
}

/** Output of unknown size. */
class GrowingBuffer {
	private data = new Uint8Array(65536);
	length = 0;
	/** Appends zeros if the buffer is shorter than `length`. */
	extend(length: number): void {
		if(length <= this.length) return;
		if(length > this.data.length) {
			const grown = new Uint8Array(Math.max(length, this.data.length * 2));
			grown.set(this.data);
			this.data = grown;
		}
		this.length = length;
	}
	push(value: number): void {
		this.extend(this.length + 1);
		this.data[this.length - 1] = value;
	}
	at(pos: number): number { return this.data[pos]; }
	bytes(): Uint8Array { return this.data.subarray(0, this.length); }
}

/** First music object of an Unreal package. */
function unpackUMX(data: Uint8Array): Uint8Array | null {
	for(const object of UnrealPackage.open(data, 'music')?.objects('music') ?? []) return object.data.data;
	return null;
}

// Music Module Compressor

const MMCMP_COMP = 0x0001;
const MMCMP_DELTA = 0x0002;
const MMCMP_16BIT = 0x0004;
const MMCMP_ABS16 = 0x0200;
const MMCMP_ENDIAN = 0x0400;

const MMCMP_8BIT_COMMANDS = [0x01, 0x03, 0x07, 0x0F, 0x1E, 0x3C, 0x78, 0xF8];
const MMCMP_8BIT_FETCH = [3, 3, 3, 3, 2, 1, 0, 0];
const MMCMP_16BIT_COMMANDS = [0x01, 0x03, 0x07, 0x0F, 0x1E, 0x3C, 0x78, 0xF0, 0x1F0, 0x3F0, 0x7F0, 0xFF0, 0x1FF0, 0x3FF0, 0x7FF0, 0xFFF0];
const MMCMP_16BIT_FETCH = [4, 4, 4, 4, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0];

function unpackMMCMP(data: Uint8Array): Uint8Array | null {
	const file = new FileReader(data);
	if(!file.canRead(24) || !file.magic('ziRCONia') || file.u16() !== 14) return null;
	file.skip(2); // Version
	const numBlocks = file.u16(), unpackedSize = file.u32(), blockTable = file.u32();
	if(!numBlocks || !unpackedSize || unpackedSize >= 0x80000000 || blockTable < 24 || blockTable + 4 * numBlocks > data.length) return null;

	const out = new GrowingBuffer();
	/** Makes room for a sub-block. */
	const prepare = ({ position, size }: { position: number, size: number }): boolean => {
		if(position >= unpackedSize || !size || size > unpackedSize - position) return false;
		out.extend(position + size);
		return true;
	};
	const deltas = new Uint8Array(256);
	for(let block = 0; block < numBlocks; block++) {
		file.seek(blockTable + 4 * block);
		if(!file.seek(file.u32()) || !file.canRead(20)) return null;
		file.skip(4); // Unpacked size
		const packedSize = file.u32();
		file.skip(4); // Checksum
		const [numSubBlocks, flags, tableSize, initialBits] = file.array(4, 'u16');
		if(!file.canRead(numSubBlocks * 8 + 1)) return null;
		const subBlocks = Array.from({ length: numSubBlocks }, () => ({ position: file.u32(), size: file.u32() }));
		const start = file.position;

		if(!(flags & MMCMP_COMP)) {
			for(const sub of subBlocks) {
				if(!prepare(sub)) return null;
				file.seek(start);
				if(!file.canRead(sub.size)) return null;
				out.bytes().set(file.bytes(sub.size), sub.position);
			}
			continue;
		}

		const is16Bit = (flags & MMCMP_16BIT) !== 0;
		if(!numSubBlocks || !prepare(subBlocks[0])) return null;
		if(initialBits > (is16Bit ? 15 : 7)) return null;
		if(is16Bit) {
			if(!file.skip(tableSize)) return null;
		} else {
			if(tableSize > deltas.length || !file.canRead(tableSize)) return null;
			deltas.set(file.bytes(tableSize));
		}
		if(packedSize < tableSize || !file.canRead(packedSize - tableSize)) return null;

		const bits = new BitReader(file.chunk(packedSize - tableSize).data);
		const [commands, fetch] = is16Bit ? [MMCMP_16BIT_COMMANDS, MMCMP_16BIT_FETCH] : [MMCMP_8BIT_COMMANDS, MMCMP_8BIT_FETCH];
		// The highest values have to be escaped, as they collide with the command for changing the bit width.
		const [escapeBits, escapeBase] = is16Bit ? [4, 0xFFF0] : [3, 0xF8];
		const escapeMask = (1 << escapeBits) - 1;
		let numBits = initialBits, oldValue = 0, dest = out.bytes();
		for(let i = 0, pos = 0; i < numSubBlocks;) {
			const { position, size } = subBlocks[i];
			const end = is16Bit ? size & ~1 : size;
			if(!end) return null;

			let value = bits.read(numBits + 1);
			const command = commands[numBits];
			let hasValue = true;
			if(value >= command) {
				const newBits = bits.read(fetch[numBits]) + ((value - command) << fetch[numBits]);
				if(newBits !== numBits) {
					numBits = newBits & (is16Bit ? 15 : 7);
					hasValue = false;
				} else {
					value = bits.read(escapeBits);
					if(value === escapeMask && bits.read(1)) break;
					value += escapeBase;
				}
			}
			if(bits.eof) break;

			if(hasValue && is16Bit) {
				value = value & 1 ? -((value + 1) >> 1) : value >> 1;
				if(flags & MMCMP_DELTA) value = oldValue = (value + oldValue) & 0xFFFF;
				else if(!(flags & MMCMP_ABS16)) value ^= 0x8000;
				const swap = flags & MMCMP_ENDIAN ? 1 : 0;
				dest[position + pos + swap] = value;
				dest[position + pos + 1 - swap] = value >> 8;
				pos += 2;
			} else if(hasValue) {
				value = deltas[value];
				if(flags & MMCMP_DELTA) value = oldValue = (value + oldValue) & 0xFF;
				dest[position + pos++] = value;
			}
			if(pos >= end) {
				pos = 0;
				if(++i < numSubBlocks) {
					if(!prepare(subBlocks[i])) return null;
					dest = out.bytes();
				}
			}
		}
	}
	return out.bytes();
}

// PowerPacker

function unpackPP20(data: Uint8Array): Uint8Array | null {
	const file = new FileReader(data);
	if(!file.canRead(12) || !file.magic('PP20')) return null;
	const offsetBits = file.array(4, 'u8');
	if(offsetBits.some(n => n < 9 || n > 15)) return null;
	// Length word must be aligned
	if(data.length % 2) return null;
	file.seek(data.length - 4);
	const size = file.u24be();
	if(!size) return null;

	// The data is stored backwards.
	let pos = data.length - 4, bitCount = 0, bitBuffer = 0;
	const getBits = (n: number): number => {
		let result = 0;
		while(n--) {
			if(!bitCount) {
				bitCount = 8;
				if(pos > 4) pos--;
				bitBuffer = data[pos];
			}
			result = (result << 1) | (bitBuffer & 1);
			bitBuffer >>= 1;
			bitCount--;
		}
		return result;
	};
	getBits(data[data.length - 1]);

	const out = new Uint8Array(size);
	let left = size;
	while(left > 0) {
		if(!getBits(1)) {
			let count = 1, add: number;
			do {
				add = getBits(2);
				count += add;
			} while(add === 3);
			for(count = Math.min(count, left); count > 0; count--) out[--left] = getBits(8);
			if(!left) break;
		}
		const mode = getBits(2);
		let count = mode + 2, offset: number;
		if(mode === 3) {
			offset = getBits(getBits(1) ? offsetBits[mode] : 7);
			let add: number;
			do {
				add = getBits(3);
				count += add;
			} while(add === 7);
		} else {
			offset = getBits(offsetBits[mode]);
		}
		for(count = Math.min(count, left); count > 0; count--) {
			out[left - 1] = left + offset < size ? out[left + offset] : 0;
			left--;
		}
	}
	return out;
}

// XPK with SQSH compression

const XPK_HEADER_SIZE = 36;
const XPK_BIT_WIDTHS = [
	2, 3, 4, 5, 6, 7, 8, 0,
	3, 2, 4, 5, 6, 7, 8, 0,
	4, 3, 5, 2, 6, 7, 8, 0,
	5, 4, 6, 2, 3, 7, 8, 0,
	6, 5, 7, 2, 3, 4, 8, 0,
	7, 6, 8, 2, 3, 4, 5, 0,
	8, 7, 6, 2, 3, 4, 5, 0,
];

function unpackXPK(data: Uint8Array): Uint8Array | null {
	const file = new FileReader(data);
	if(!file.canRead(XPK_HEADER_SIZE) || !file.magic('XPKF')) return null;
	const packedSize = file.u32be();
	if(!file.magic('SQSH')) return null;
	const unpackedSize = file.i32be();
	if(packedSize < XPK_HEADER_SIZE - 8 || packedSize + 8 > data.length || unpackedSize <= 0) return null;
	return unpackSQSH(data.subarray(XPK_HEADER_SIZE, packedSize + 8), unpackedSize);
}

/** Unpacks SQSH data, which consists of delta values with varying bit widths, and copies of previous output. Returns null if it is invalid. */
function unpackSQSH(src: Uint8Array, bytesLeft: number): Uint8Array | null {
	const out = new GrowingBuffer();
	let invalid = false;
	const byteAt = (pos: number): number => {
		if(pos >= src.length) invalid = true;
		return src[pos] ?? 0;
	};
	let start = 0, bitPos = 0;
	/** Reads up to 16 bits, starting with the most significant one. */
	const getBits = (n: number): number => {
		const pos = start + (bitPos >> 3);
		const v = ((byteAt(pos) << 16 | byteAt(pos + 1) << 8 | byteAt(pos + 2)) << (bitPos & 7)) & 0xFFFFFF;
		bitPos += n;
		return v >> (24 - n);
	};

	for(let chunk = 0; bytesLeft > 0;) {
		const type = byteAt(chunk);
		let packed = byteAt(chunk + 4) << 8 | byteAt(chunk + 5);
		let left = byteAt(chunk + 6) << 8 | byteAt(chunk + 7);
		if(invalid) return null;
		chunk += 8;
		if(type === 0) {
			// Raw chunk
			if(packed > bytesLeft || chunk + packed > src.length) return null;
			bytesLeft -= packed;
			while(packed--) out.push(src[chunk++]);
			continue;
		}
		if(type !== 1) break;

		left = Math.min(left, bytesLeft);
		bytesLeft -= left;
		start = chunk + 2;
		chunk += (packed + 3) & 0xFFFC;
		let value = byteAt(start++);
		bitPos = 0;
		if(invalid) return null;
		out.push(value);
		left--;
		let deltaRun = 0, wideRun = 0, lastWidth = 0;
		while(left > 0) {
			let width = 8, count = 0; // Zero: Copy previous output
			if(deltaRun < 8) {
				if(!getBits(1)) count = 1;
			} else {
				let isDelta = true;
				if(getBits(1)) {
					if(lastWidth !== 8) width = lastWidth;
				} else if(getBits(1)) {
					const code = !getBits(1) ? 2 : !getBits(1) ? 3 : 4 + getBits(2);
					const index = 8 * lastWidth + code - 17;
					if(invalid || index < 0 || index >= XPK_BIT_WIDTHS.length) return null;
					width = XPK_BIT_WIDTHS[index];
				} else {
					isDelta = false;
				}
				if(isDelta) count = width !== 8 ? 5 : wideRun >= 20 ? 2 : 1;
				if(count > 1) wideRun += 8;
			}

			if(count) {
				for(; count > 0 && left > 0; count--, left--) {
					value -= width ? getBits(width) << (32 - width) >> (32 - width) : getBits(0);
					if(invalid) return null;
					out.push(value);
				}
				if(deltaRun !== 31) deltaRun++;
				lastWidth = width;
			} else {
				if(!getBits(1)) count = 2 + getBits(1);
				else if(!getBits(1)) count = 4 + getBits(1);
				else if(!getBits(1)) count = 6 + getBits(1);
				else if(!getBits(1)) count = 8 + getBits(3);
				else count = 16 + getBits(5);
				const distance = getBits(1) ? 0x100 + getBits(12) : getBits(1) ? 0x1100 + getBits(14) : getBits(8);
				if(count >= 3) deltaRun = Math.max(0, deltaRun - (count > 3 ? 2 : 1));
				let pos = out.length - distance - 1;
				if(invalid || pos < 0) return null;
				for(; count > 0 && left > 0; count--, left--) {
					value = out.at(pos++);
					out.push(value);
				}
			}
			wideRun -= wideRun >> 3;
		}
	}
	return out.length ? out.bytes() : null;
}
