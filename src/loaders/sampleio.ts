// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/SampleIO.cpp and soundlib/ITCompression.cpp (formats needed by MOD, S3M, XM and IT).

import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import type { FileReader } from '../util.ts';

export type Encoding = 'signed' | 'unsigned' | 'delta' | 'delta8to16' | 'adpcm' | 'it214' | 'it215';
export interface SampleFormat {
	bits: 8 | 16;
	stereo: boolean;
	/** Channels are interleaved instead of being stored after each other. */
	interleaved?: boolean;
	encoding: Encoding;
	bigEndian?: boolean;
}

export function encodedSize(f: SampleFormat, length: number): number {
	if(f.encoding === 'it214' || f.encoding === 'it215') return 0;
	const channels = f.stereo ? 2 : 1;
	if(f.encoding === 'adpcm') return 16 + ((length + 1) >> 1) * channels;
	return length * bytesPerPoint(f) * channels;
}
const bytesPerPoint = (f: SampleFormat): number => (f.encoding === 'delta8to16' ? 1 : f.bits / 8);

/** Reads the waveform of `sample`, whose length must have been set. Advances the reader past the consumed data. */
export function readSample(sample: ModSample, file: FileReader, f: SampleFormat): void {
	sample.nLength = Math.min(sample.nLength, D.MAX_SAMPLE_LENGTH);
	const channels = f.stereo ? 2 : 1;
	const compressed = f.encoding === 'it214' || f.encoding === 'it215';
	const start = file.position;
	const size = compressed ? file.bytesLeft : Math.min(encodedSize(f, sample.nLength), file.bytesLeft);
	if(size < 1) return;
	if(compressed) {
		sample.nLength = Math.min(sample.nLength, size * (8 / channels));
	} else if(sample.nLength > 0x40000) {
		const point = bytesPerPoint(f) * channels;
		const max = f.encoding === 'adpcm' ? Math.max(0, size - 16) * 2 : Math.floor((size + point - 1) / point);
		sample.nLength = Math.min(sample.nLength, max);
	}
	if(sample.nLength < 1) return;
	sample.setFlag(D.CHN_16BIT, f.bits === 16);
	sample.setFlag(D.CHN_STEREO, f.stereo);
	if(!sample.allocate()) {
		sample.nLength = 0;
		return;
	}
	const out = sample.data!;
	if(compressed) {
		decompressIT(sample, file, f.encoding === 'it215');
		return;
	}
	const src = file.data.subarray(start, start + size);
	if(f.encoding === 'adpcm') {
		if(size >= 16) {
			let delta = 0, o = sample.start;
			for(let i = 16; i < src.length; i++) {
				delta += src[src[i] & 0x0F];
				out[o++] = delta;
				delta += src[src[i] >> 4];
				out[o++] = delta;
			}
		}
		file.skip(size);
		return;
	}
	const bytes = bytesPerPoint(f);
	const offset = f.encoding === 'unsigned' ? (f.bits === 16 ? 0x8000 : 0x80) : 0;
	const hi = f.bigEndian ? 0 : 1;
	for(let c = 0; c < channels; c++) {
		let pos = f.interleaved ? c * bytes : c * sample.nLength * bytes;
		const inc = f.interleaved ? channels * bytes : bytes;
		let acc = 0, o = sample.start + c;
		for(let i = 0; i < sample.nLength && pos + bytes <= src.length; i++, pos += inc, o += channels) {
			let v = bytes === 2 ? src[pos + 1 - hi] | (src[pos + hi] << 8) : src[pos];
			if(f.encoding === 'delta8to16') v = (v << 24) >> 24;
			if(f.encoding !== 'signed' && f.encoding !== 'unsigned') v = acc = (acc + v) & 0xFFFF;
			out[o] = v - offset; // wraps to the element type
		}
	}
	file.skip(size);
}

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
