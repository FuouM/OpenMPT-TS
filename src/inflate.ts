// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Synchronous decompression of zlib streams (RFC 1950 and RFC 1951).

const MAX_BITS = 15;
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huffman {
	/** Number of codes of each length */
	counts: Uint16Array;
	/** Symbols in the order of their codes */
	symbols: Uint16Array;
}

/** Creates the decoding tables for the given code lengths, or returns null if they are over-subscribed or incomplete. */
function createHuffman(lengths: ArrayLike<number>, allowSingleCode: boolean): Huffman | null {
	const counts = new Uint16Array(MAX_BITS + 1), offsets = new Uint16Array(MAX_BITS + 2), symbols = new Uint16Array(lengths.length);
	for(let i = 0; i < lengths.length; i++) counts[lengths[i]]++;
	const used = lengths.length - counts[0];
	counts[0] = 0;
	let left = 1;
	for(let bits = 1; bits <= MAX_BITS; bits++) {
		left = left * 2 - counts[bits];
		if(left < 0) return null;
		offsets[bits + 1] = offsets[bits] + counts[bits];
	}
	if(left > 0 && !(allowSingleCode && used === counts[1])) return null;
	for(let i = 0; i < lengths.length; i++) if(lengths[i]) symbols[offsets[lengths[i]]++] = i;
	return { counts, symbols };
}

const FIXED_LITERALS = createHuffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)), false)!;
const FIXED_DISTANCES = createHuffman(new Array<number>(32).fill(5), false)!;

function adler32(data: Uint8Array): number {
	let a = 1, b = 0;
	for(let i = 0; i < data.length;) {
		for(const end = Math.min(i + 3800, data.length); i < end; i++) b += a += data[i];
		a %= 65521;
		b %= 65521;
	}
	return ((b << 16) | a) >>> 0;
}

export interface InflateResult {
	data: Uint8Array;
	/** Size of the compressed stream, including its header and checksum */
	bytesRead: number;
	/** How much of the compressed stream is required to restore all of the data */
	dataEnd: number;
}

/** Decompresses a zlib stream. Returns null if it is damaged or incomplete, or if it contains more than `maxLength` bytes. */
export function inflate(src: Uint8Array, maxLength: number): InflateResult | null {
	if(src.length < 2 || (src[0] & 0x0F) !== 8 || src[0] >> 4 > 7 || (src[0] * 256 + src[1]) % 31 !== 0 || src[1] & 0x20) return null;
	let out = new Uint8Array(Math.min(maxLength, src.length * 4)), outPos = 0;
	let pos = 2, bitBuffer = 0, bitCount = 0, isTruncated = false, dataEnd = 0;

	const readBits = (count: number): number => {
		while(bitCount < count) {
			if(pos >= src.length) isTruncated = true;
			bitBuffer |= (src[pos++] ?? 0) << bitCount;
			bitCount += 8;
		}
		const value = bitBuffer & ((1 << count) - 1);
		bitBuffer >>>= count;
		bitCount -= count;
		return value;
	};
	/** Returns -1 for invalid codes. */
	const readSymbol = ({ counts, symbols }: Huffman): number => {
		let code = 0, first = 0, index = 0;
		for(let bits = 1; bits <= MAX_BITS; bits++) {
			code |= readBits(1);
			const count = counts[bits];
			if(code - first < count) return symbols[index + code - first];
			index += count;
			first = (first + count) << 1;
			code <<= 1;
		}
		return -1;
	};
	/** Makes room for more data. Returns false if it exceeds the maximum length. */
	const reserve = (count: number): boolean => {
		if(outPos + count > maxLength) return false;
		if(outPos + count > out.length) {
			const grown = new Uint8Array(Math.min(Math.max(out.length * 2, outPos + count), maxLength));
			grown.set(out);
			out = grown;
		}
		return true;
	};

	const readStored = (): boolean => {
		bitBuffer = bitCount = 0;
		const length = readBits(16), complement = readBits(16);
		if(length !== (complement ^ 0xFFFF) || pos + length > src.length || !reserve(length)) return false;
		out.set(src.subarray(pos, pos + length), outPos);
		outPos += length;
		pos += length;
		if(length) dataEnd = pos;
		return true;
	};
	const readCompressed = (literals: Huffman, distances: Huffman): boolean => {
		for(;;) {
			const symbol = readSymbol(literals);
			if(symbol === 256) return !isTruncated;
			if(symbol < 0 || symbol > 285 || isTruncated) return false;
			if(symbol < 256) {
				if(!reserve(1)) return false;
				out[outPos++] = symbol;
			} else {
				const length = LENGTH_BASE[symbol - 257] + readBits(LENGTH_EXTRA[symbol - 257]), code = readSymbol(distances);
				if(code < 0 || code > 29) return false;
				const distance = DISTANCE_BASE[code] + readBits(code < 4 ? 0 : (code >> 1) - 1);
				if(distance > outPos || isTruncated || !reserve(length)) return false;
				// The areas may overlap
				for(let i = 0; i < length; i++, outPos++) out[outPos] = out[outPos - distance];
			}
			dataEnd = pos;
		}
	};
	const readDynamic = (): boolean => {
		const numLiterals = readBits(5) + 257, numDistances = readBits(5) + 1, numCodeLengths = readBits(4) + 4;
		if(numLiterals > 286 || numDistances > 30) return false;
		const codeLengths = new Uint8Array(19);
		for(let i = 0; i < numCodeLengths; i++) codeLengths[CODE_LENGTH_ORDER[i]] = readBits(3);
		const huffman = createHuffman(codeLengths, false);
		if(!huffman) return false;
		const lengths = new Uint8Array(numLiterals + numDistances);
		for(let i = 0; i < lengths.length;) {
			const symbol = readSymbol(huffman);
			if(symbol < 0 || isTruncated) return false;
			if(symbol < 16) {
				lengths[i++] = symbol;
				continue;
			}
			if(symbol === 16 && i === 0) return false;
			const value = symbol === 16 ? lengths[i - 1] : 0;
			const count = symbol === 16 ? readBits(2) + 3 : symbol === 17 ? readBits(3) + 3 : readBits(7) + 11;
			if(i + count > lengths.length) return false;
			lengths.fill(value, i, i + count);
			i += count;
		}
		if(!lengths[256]) return false;
		const literals = createHuffman(lengths.subarray(0, numLiterals), true), distances = createHuffman(lengths.subarray(numLiterals), true);
		return literals !== null && distances !== null && readCompressed(literals, distances);
	};

	for(let isLast = false; !isLast;) {
		isLast = readBits(1) !== 0;
		const type = readBits(2);
		if(!(type === 0 ? readStored() : type === 1 ? readCompressed(FIXED_LITERALS, FIXED_DISTANCES) : type === 2 && readDynamic())) return null;
	}
	if(pos + 4 > src.length) return null;
	const data = out.subarray(0, outPos);
	const checksum = ((src[pos] << 24) | (src[pos + 1] << 16) | (src[pos + 2] << 8) | src[pos + 3]) >>> 0;
	return checksum === adler32(data) ? { data, bytesRead: pos + 4, dataEnd } : null;
}
