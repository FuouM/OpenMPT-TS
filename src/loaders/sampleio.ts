// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/SampleIO.cpp, soundlib/ITCompression.cpp and the sample depacking of Load_ams.cpp and Load_dmf.cpp.

import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import { clamp, type FileReader, muldivr, roundHalfAway } from '../util.ts';

/**
 * How the sample points are stored. `delta8to16` is PolyTracker's byte-wise delta coding of 16-bit samples, `mt2` stores the right
 * channel as the difference to the left one, and the `normalized` flag of {@link SampleFormat} scales the loudest point to full scale.
 */
export type Encoding = 'signed' | 'unsigned' | 'delta' | 'delta8to16' | 'adpcm' | 'it214' | 'it215' | 'mt2' | 'ulaw' | 'alaw' | 'float' | 'ams' | 'mdl' | 'dmf';
export interface SampleFormat {
	/** Bit depth of the file. More than 16 bits are reduced to 16 while loading. */
	bits: 8 | 16 | 24 | 32 | 64;
	stereo: boolean;
	/** Channels are interleaved instead of being stored after each other. */
	interleaved?: boolean;
	encoding: Encoding;
	bigEndian?: boolean;
	/** Only for more than 16 bits. */
	normalize?: boolean;
	/** Value of a floating-point sample at full scale. Default: 1 */
	fullScale?: number;
}

const isPacked = (f: SampleFormat): boolean => f.encoding === 'it214' || f.encoding === 'it215' || f.encoding === 'ams' || f.encoding === 'mdl' || f.encoding === 'dmf';
const bytesPerPoint = (f: SampleFormat): number => (f.encoding === 'ulaw' || f.encoding === 'alaw' ? 1 : f.bits / 8);

export function encodedSize(f: SampleFormat, length: number): number {
	if(isPacked(f)) return 0;
	const channels = f.stereo ? 2 : 1;
	if(f.encoding === 'adpcm') return 16 + ((length + 1) >> 1) * channels;
	return length * bytesPerPoint(f) * channels;
}

/** Some formats store the properties of a sample in several fields. Combinations that make no sense result in silence. */
function isSupported({ bits, stereo, encoding, normalize }: SampleFormat): boolean {
	switch(encoding) {
	case 'float': return bits >= 32;
	case 'signed': return bits < 64 || !normalize;
	case 'unsigned': case 'delta': return bits <= 16;
	case 'ulaw': case 'alaw': return bits === 16;
	case 'adpcm': case 'delta8to16': return !stereo;
	default: return true;
	}
}

/** Reads the waveform of `sample`, whose length must have been set. Advances the reader past the consumed data. */
export function readSample(sample: ModSample, file: FileReader, f: SampleFormat): void {
	sample.nLength = Math.min(sample.nLength, D.MAX_SAMPLE_LENGTH);
	const channels = f.stereo ? 2 : 1;
	const compressed = isPacked(f);
	const start = file.position;
	const size = compressed ? file.bytesLeft : Math.min(encodedSize(f, sample.nLength), file.bytesLeft);
	if(size < 1 && f.encoding !== 'mdl' && f.encoding !== 'dmf' && f.encoding !== 'it214' && f.encoding !== 'it215') return;
	if(f.encoding === 'ams') {
		if(size <= 9) return;
		file.skip(4);
		const packedSize = Math.min(file.u32(), size);
		file.seek(start);
		sample.nLength = Math.min(sample.nLength, Math.floor((packedSize * 85) / (f.bits / 8)));
	} else if(compressed) {
		sample.nLength = Math.min(sample.nLength, size * (8 / channels));
	} else if(sample.nLength > 0x40000) {
		const point = bytesPerPoint(f) * channels;
		const max = f.encoding === 'adpcm' ? Math.max(0, size - 16) * 2 : Math.floor((size + point - 1) / point);
		sample.nLength = Math.min(sample.nLength, max);
	}
	if(sample.nLength < 1) return;
	sample.setFlag(D.CHN_16BIT, f.bits >= 16);
	sample.setFlag(D.CHN_STEREO, f.stereo);
	if(!sample.allocate()) {
		sample.nLength = 0;
		return;
	}
	if(!isSupported(f)) return;
	const out = sample.data!;
	switch(f.encoding) {
	case 'it214':
	case 'it215':
		decompressIT(sample, file, f.encoding === 'it215');
		return;
	case 'ams': {
		file.skip(4); // Size of the unpacked sample, which is already known
		const sourceSize = file.u32(), packCharacter = file.u8();
		storeBytes(sample, unpackAMS(file.chunk(sourceSize).data, sample.nLength * (f.bits / 8), packCharacter));
		return;
	}
	case 'mdl':
		decompressMDL(sample, file);
		return;
	case 'dmf':
		if(size > 4) storeBytes(sample, decompressDMF(file, sample.nLength * (f.bits / 8)));
		return;
	}
	let src = file.data.subarray(start, start + size);
	if(f.encoding === 'adpcm') {
		if(size >= 16) {
			file.skip(size);
			let delta = 0, o = sample.start;
			for(let i = 16; i < src.length; i++) {
				delta += src[src[i] & 0x0F];
				out[o++] = delta;
				delta += src[src[i] >> 4];
				out[o++] = delta;
			}
		}
		return;
	}
	const bytes = bytesPerPoint(f);
	// Incomplete frames at the end of the file are not consumed.
	const left = Math.min(sample.nLength * bytes, size);
	src = src.subarray(0, f.stereo && !f.interleaved ? size - (left % bytes) - ((size - left) % bytes) : size - (size % (bytes * channels)));
	file.skip(src.length);
	if(f.bits > 16) {
		readWide(sample, src, f, channels);
		return;
	}
	const offset = f.encoding === 'unsigned' ? (f.bits === 16 ? 0x8000 : 0x80) : 0;
	const hi = f.bigEndian ? 0 : 1;
	const isDelta = f.encoding === 'delta' || f.encoding === 'mt2';
	const table = f.encoding === 'ulaw' ? U_LAW : f.encoding === 'alaw' ? A_LAW : null;
	for(let c = 0; c < channels; c++) {
		let pos = f.interleaved ? c * bytes : c * sample.nLength * bytes;
		const inc = f.interleaved ? channels * bytes : bytes;
		let acc = 0, o = sample.start + c;
		for(let i = 0; i < sample.nLength && pos + bytes <= src.length; i++, pos += inc, o += channels) {
			let v = bytes === 2 ? src[pos + 1 - hi] | (src[pos + hi] << 8) : src[pos];
			if(f.encoding === 'delta8to16') {
				const lo = acc = (acc + src[pos]) & 0xFF;
				acc = (acc + src[pos + 1]) & 0xFF;
				v = lo | (acc << 8);
			}
			if(isDelta) v = acc = (acc + v) & 0xFFFF;
			if(table) v = table[v];
			out[o] = v - offset; // wraps to the element type
		}
	}
	if(f.encoding === 'mt2' && f.stereo) {
		for(let i = 0, o = sample.start; i < sample.nLength; i++, o += 2) out[o + 1] = out[o] + out[o + 1];
	}
}

/** Reads integer or floating point samples with more than 16 bits and converts them to 16 bits. */
function readWide(sample: ModSample, src: Uint8Array, f: SampleFormat, channels: number): void {
	const out = sample.data!, view = new DataView(src.buffer, src.byteOffset, src.byteLength);
	const bytes = f.bits / 8, le = !f.bigEndian, isFloat = f.encoding === 'float';
	// 64-bit integers are always rounded down to 16 bits, so that only their upper half matters.
	const readInt = (pos: number): number =>
		bytes === 3 ? (le ? (src[pos] << 8) | (src[pos + 1] << 16) | (src[pos + 2] << 24) : (src[pos + 2] << 8) | (src[pos + 1] << 16) | (src[pos] << 24))
			: view.getInt32(bytes === 8 && le ? pos + 4 : pos, le);
	const round = f.bits === 32 ? Math.fround : (v: number): number => v;
	const scale = round(1 / (f.fullScale ?? 1));
	const readFloat = (pos: number): number => {
		const v = bytes === 4 ? view.getFloat32(pos, le) : view.getFloat64(pos, le);
		if(Number.isNaN(v)) return 0;
		return round(scale * (v === Infinity ? 1 : v === -Infinity ? -1 : v));
	};
	const read = isFloat ? readFloat : readInt;
	const store = isFloat ? (v: number): number => Math.min(roundHalfAway(clamp(v, -1, 1) * 32768), 32767) : (v: number): number => v >> 16;
	const count = Math.min(sample.nLength * channels, Math.floor(src.length / bytes));
	if(!f.normalize) {
		for(let i = 0; i < count; i++) out[sample.start + i] = store(read(i * bytes));
		return;
	}
	let peak = 0;
	for(let i = 0; i < count; i++) peak = Math.max(peak, Math.abs(read(i * bytes)));
	if(peak !== 0) {
		const inv = round(1 / peak);
		for(let i = 0; i < count; i++) {
			const v = read(i * bytes);
			if(isFloat) out[sample.start + i] = store(round(v * inv));
			else out[sample.start + i] = clamp(Number((BigInt(v) * 0x80000000n + BigInt(peak >>> 1) - (v < 0 ? BigInt(peak - 1) : 0n)) / BigInt(peak)), -2147483648, 2147483647) >> 16;
		}
	}
	// Adjust the volume so that the relative loudness of the sample stays the same. Normalizing is only done to increase precision.
	const full = isFloat ? 1 : 2 ** 31;
	if(count && peak !== full) {
		sample.nGlobalVol = isFloat ? roundHalfAway(clamp(round(sample.nGlobalVol * peak), 1, 64)) : clamp(muldivr(sample.nGlobalVol, peak, full), 1, 64);
	}
}

/** Interprets the bytes as the (little-endian) waveform of a mono sample. */
function storeBytes(sample: ModSample, bytes: Uint8Array): void {
	const out = sample.data!;
	for(let i = 0; i < sample.nLength; i++) out[sample.start + i] = sample.is16Bit ? bytes[i * 2] | (bytes[i * 2 + 1] << 8) : bytes[i];
}

/** Velvet Studio / AMS: run-length encoding and separated bit planes. */
export function unpackAMS(src: Uint8Array, size: number, packCharacter: number): Uint8Array {
	const temp = new Uint8Array(size);
	let pos = 0, o = 0;
	while(pos < src.length && o < size) {
		let ch = src[pos++];
		if(pos < src.length && ch === packCharacter) {
			const count = Math.min(src[pos++], size - o);
			if(pos < src.length && count) {
				ch = src[pos++];
				temp.fill(ch, o, o + count);
				o += count;
			} else {
				temp[o++] = packCharacter;
			}
		} else {
			temp[o++] = ch;
		}
	}
	const dest = new Uint8Array(size);
	let bitcount = 0x80, k = 0, dh = 0;
	for(let i = 0; i < o; i++) {
		const al = temp[i];
		dh = 0;
		for(let count = 0; count < 8; count++) {
			let bl = al & bitcount;
			bl = (bl | (bl << 8)) >> ((dh + 8 - count) & 7);
			bitcount = ((bitcount | (bitcount << 8)) >> 1) & 0xFF;
			dest[k++] |= bl & 0xFF;
			if(k >= size) {
				k = 0;
				dh++;
			}
		}
		bitcount = ((bitcount | (bitcount << 8)) >> dh) & 0xFF;
	}
	let old = 0;
	for(let i = 0; i < o; i++) {
		// Sign and magnitude, delta-coded
		const pdval = dest[i];
		const v = pdval !== 128 && pdval & 0x80 ? -(pdval & 0x7F) & 0xFF : pdval;
		old = (old - v) & 0xFF;
		dest[i] = old;
	}
	return dest;
}

/** Digitrakker: variable-length codes for the difference of the high bytes. */
function decompressMDL(sample: ModSample, file: FileReader): void {
	if(!file.canRead(8)) return;
	const size = file.u32();
	if(size < 4) {
		file.skipBack(4);
		return;
	}
	const bits = new BitReader(file.chunk(size).data);
	const out = sample.data!, is16 = sample.is16Bit;
	let dlt = 0;
	for(let j = 0; j < sample.nLength; j++) {
		const low = is16 ? bits.read(8) : 0;
		const sign = bits.read(1);
		let hi: number;
		if(bits.read(1)) {
			hi = bits.read(3);
		} else {
			hi = 8;
			while(!bits.read(1) && !bits.eof) hi += 0x10;
			hi += bits.read(4);
		}
		if(bits.eof) return; // Not enough data for the whole sample
		dlt = (dlt + (sign ? ~hi : hi)) & 0xFF;
		out[sample.start + j] = is16 ? low | (dlt << 8) : dlt;
	}
}

/** X-Tracker: Huffman coding of the difference between bytes. */
function decompressDMF(file: FileReader, size: number): Uint8Array {
	const start = file.position;
	const bits = new BitReader(file.data.subarray(start));
	const out = new Uint8Array(size);
	const value = new Uint8Array(256), left = new Int16Array(256), right = new Int16Array(256);
	let last = 0, count = 0;
	const newNode = (): void => {
		if(count > 255) return;
		value[count] = bits.read(7);
		const isLeft = bits.read(1), isRight = bits.read(1);
		const act = last;
		if(act > 255 || bits.eof) return;
		last = ++count;
		left[act] = isLeft ? last : -1;
		if(isLeft) newNode();
		last = count;
		right[act] = isRight ? last : -1;
		if(isRight) newNode();
	};
	newNode();
	if(!bits.eof && left[0] >= 0 && right[0] >= 0) {
		let v = 0, delta = 0;
		for(let i = 0; i < size; i++) {
			const sign = bits.read(1);
			let act = 0;
			do {
				act = bits.read(1) ? right[act] : left[act];
				if(act > 255 || bits.eof) break;
				delta = value[act];
			} while(left[act] >= 0 && right[act] >= 0);
			if(bits.eof) break;
			if(sign) delta ^= 0xFF;
			v = (v + delta) & 0xFF;
			out[i] = v;
		}
	}
	file.seek(start + bits.position);
	return out;
}

/** Reads bits starting from the least significant one. After the end of the data, `eof` is set and all bits are zero. */
export class BitReader {
	private readonly data: Uint8Array;
	private buffer = 0;
	private count = 0;
	/** Number of bytes that were read. */
	position = 0;
	eof = false;
	constructor(data: Uint8Array) { this.data = data; }
	/** Up to 24 bits. */
	read(n: number): number {
		while(this.count < n) {
			if(this.position >= this.data.length) {
				this.eof = true;
				return 0;
			}
			this.buffer |= this.data[this.position++] << this.count;
			this.count += 8;
		}
		const v = this.buffer & ((1 << n) - 1);
		this.buffer >>>= n;
		this.count -= n;
		return v;
	}
}

// G.711 logarithmic compression
const U_LAW = Int16Array.of(
	-32124, -31100, -30076, -29052, -28028, -27004, -25980, -24956, -23932, -22908, -21884, -20860, -19836, -18812, -17788, -16764,
	-15996, -15484, -14972, -14460, -13948, -13436, -12924, -12412, -11900, -11388, -10876, -10364, -9852, -9340, -8828, -8316,
	-7932, -7676, -7420, -7164, -6908, -6652, -6396, -6140, -5884, -5628, -5372, -5116, -4860, -4604, -4348, -4092,
	-3900, -3772, -3644, -3516, -3388, -3260, -3132, -3004, -2876, -2748, -2620, -2492, -2364, -2236, -2108, -1980,
	-1884, -1820, -1756, -1692, -1628, -1564, -1500, -1436, -1372, -1308, -1244, -1180, -1116, -1052, -988, -924,
	-876, -844, -812, -780, -748, -716, -684, -652, -620, -588, -556, -524, -492, -460, -428, -396,
	-372, -356, -340, -324, -308, -292, -276, -260, -244, -228, -212, -196, -180, -164, -148, -132,
	-120, -112, -104, -96, -88, -80, -72, -64, -56, -48, -40, -32, -24, -16, -8, -1,
	32124, 31100, 30076, 29052, 28028, 27004, 25980, 24956, 23932, 22908, 21884, 20860, 19836, 18812, 17788, 16764,
	15996, 15484, 14972, 14460, 13948, 13436, 12924, 12412, 11900, 11388, 10876, 10364, 9852, 9340, 8828, 8316,
	7932, 7676, 7420, 7164, 6908, 6652, 6396, 6140, 5884, 5628, 5372, 5116, 4860, 4604, 4348, 4092,
	3900, 3772, 3644, 3516, 3388, 3260, 3132, 3004, 2876, 2748, 2620, 2492, 2364, 2236, 2108, 1980,
	1884, 1820, 1756, 1692, 1628, 1564, 1500, 1436, 1372, 1308, 1244, 1180, 1116, 1052, 988, 924,
	876, 844, 812, 780, 748, 716, 684, 652, 620, 588, 556, 524, 492, 460, 428, 396,
	372, 356, 340, 324, 308, 292, 276, 260, 244, 228, 212, 196, 180, 164, 148, 132,
	120, 112, 104, 96, 88, 80, 72, 64, 56, 48, 40, 32, 24, 16, 8, 0,
);
const A_LAW = Int16Array.of(
	-5504, -5248, -6016, -5760, -4480, -4224, -4992, -4736, -7552, -7296, -8064, -7808, -6528, -6272, -7040, -6784,
	-2752, -2624, -3008, -2880, -2240, -2112, -2496, -2368, -3776, -3648, -4032, -3904, -3264, -3136, -3520, -3392,
	-22016, -20992, -24064, -23040, -17920, -16896, -19968, -18944, -30208, -29184, -32256, -31232, -26112, -25088, -28160, -27136,
	-11008, -10496, -12032, -11520, -8960, -8448, -9984, -9472, -15104, -14592, -16128, -15616, -13056, -12544, -14080, -13568,
	-344, -328, -376, -360, -280, -264, -312, -296, -472, -456, -504, -488, -408, -392, -440, -424,
	-88, -72, -120, -104, -24, -8, -56, -40, -216, -200, -248, -232, -152, -136, -184, -168,
	-1376, -1312, -1504, -1440, -1120, -1056, -1248, -1184, -1888, -1824, -2016, -1952, -1632, -1568, -1760, -1696,
	-688, -656, -752, -720, -560, -528, -624, -592, -944, -912, -1008, -976, -816, -784, -880, -848,
	5504, 5248, 6016, 5760, 4480, 4224, 4992, 4736, 7552, 7296, 8064, 7808, 6528, 6272, 7040, 6784,
	2752, 2624, 3008, 2880, 2240, 2112, 2496, 2368, 3776, 3648, 4032, 3904, 3264, 3136, 3520, 3392,
	22016, 20992, 24064, 23040, 17920, 16896, 19968, 18944, 30208, 29184, 32256, 31232, 26112, 25088, 28160, 27136,
	11008, 10496, 12032, 11520, 8960, 8448, 9984, 9472, 15104, 14592, 16128, 15616, 13056, 12544, 14080, 13568,
	344, 328, 376, 360, 280, 264, 312, 296, 472, 456, 504, 488, 408, 392, 440, 424,
	88, 72, 120, 104, 24, 8, 56, 40, 216, 200, 248, 232, 152, 136, 184, 168,
	1376, 1312, 1504, 1440, 1120, 1056, 1248, 1184, 1888, 1824, 2016, 1952, 1632, 1568, 1760, 1696,
	688, 656, 752, 720, 560, 528, 624, 592, 944, 912, 1008, 976, 816, 784, 880, 848,
);

/** Impulse Tracker 2.14 / 2.15 sample compression. */
function decompressIT(sample: ModSample, file: FileReader, is215: boolean): void {
	const is16 = sample.is16Bit, channels = sample.numChannels, out = sample.data!;
	const defWidth = is16 ? 17 : 9, fetchA = is16 ? 4 : 3, lowerB = is16 ? -8 : -4, upperB = is16 ? 7 : 3;
	for(let c = 0; c < channels; c++) {
		let written = 0, pos = sample.start + c;
		while(written < sample.nLength && file.canRead(2)) {
			const compressedSize = file.u16();
			if(!compressedSize) continue;
			const block = file.chunk(compressedSize).data;
			let bitBuffer = 0, bitCount = 0, bytePos = 0, eof = false;
			const readBits = (n: number): number => {
				while(bitCount < n) {
					if(bytePos >= block.length) {
						eof = true;
						return 0;
					}
					bitBuffer |= block[bytePos++] << bitCount;
					bitCount += 8;
				}
				const v = bitBuffer & ((1 << n) - 1);
				bitBuffer >>>= n;
				bitCount -= n;
				return v;
			};
			let mem1 = 0, mem2 = 0, width = defWidth;
			let left = Math.min(sample.nLength - written, is16 ? 0x4000 : 0x8000);
			const changeWidth = (w: number): void => {
				w++;
				if(w >= width) w++;
				width = w;
			};
			while(left > 0 && width <= defWidth) {
				let v = readBits(width);
				if(eof) break;
				let topBit = 1 << (width - 1);
				if(width <= 6) {
					if(v === topBit) {
						const w = readBits(fetchA);
						if(eof) break;
						changeWidth(w);
						continue;
					}
				} else if(width < defWidth) {
					if(v >= topBit + lowerB && v <= topBit + upperB) {
						changeWidth(v - (topBit + lowerB));
						continue;
					}
				} else if(v & topBit) {
					width = (v & ~topBit) + 1;
					continue;
				} else {
					topBit = 0;
				}
				if(v & topBit) v -= topBit << 1;
				mem1 = (mem1 + v) | 0;
				mem2 = (mem2 + mem1) | 0;
				out[pos] = is215 ? mem2 : mem1;
				pos += channels;
				written++;
				left--;
			}
		}
	}
}
