// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/SampleIO.cpp and soundlib/ITCompression.cpp.

import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import type { Writer } from './writer.ts';

export interface SampleWriteFormat {
	bits: 8 | 16;
	/** Channels are stored after each other. Stereo samples are mixed down if this is not set. */
	stereo: boolean;
	encoding: 'signed' | 'unsigned' | 'delta' | 'it214' | 'it215';
}

/** Writes the waveform of a sample, or the registers of an AdLib instrument. Returns the number of bytes written. */
export function writeSample(f: Writer, smp: ModSample, format: SampleWriteFormat, maxSamples = 0): number {
	if(smp.uFlags & D.CHN_ADLIB) {
		f.write(smp.adlib.subarray(0, 12));
		return 12;
	}
	if(!smp.HasSampleData()) return 0;
	const count = maxSamples ? Math.min(maxSamples, smp.nLength) : smp.nLength;
	const { data: source, start, numChannels } = smp;
	const { bits, encoding } = format;
	if(encoding === 'it214' || encoding === 'it215') return compressIT(f, smp, encoding === 'it215', count);

	const channels = format.stereo ? 2 : 1;
	const out = bits === 16 ? new Int16Array(count * channels) : new Int8Array(count * channels);
	const shift = bits === 8 && smp.is16Bit ? 8 : 0;
	const offset = encoding === 'unsigned' ? 1 << (bits - 1) : 0;
	const downmix = !format.stereo && numChannels === 2;
	for(let chn = 0, o = 0; chn < channels; chn++) {
		let old = 0;
		for(let i = 0, p = start + chn; i < count; i++, p += numChannels) {
			let v = source![p] >> shift;
			if(downmix) v = Math.trunc((v + (source![p + 1] >> shift) + 1) / 2);
			if(encoding === 'delta') {
				out[o++] = v - old;
				old = v;
			} else {
				out[o++] = v + offset;
			}
		}
	}
	f.write(new Uint8Array(out.buffer));
	return out.byteLength;
}

/** Algorithm parameters for the two sample formats */
const PARAMS_16 = {
	lower: [0, -1, -3, -7, -15, -31, -56, -120, -248, -504, -1016, -2040, -4088, -8184, -16376, -32760, -32768],
	upper: [0, 1, 3, 7, 15, 31, 55, 119, 247, 503, 1015, 2039, 4087, 8183, 16375, 32759, 32767],
	fetchA: 4, lowerB: -8, defWidth: 17, mask: 0xFFFF, is16: true,
};
const PARAMS_8 = {
	lower: [0, -1, -3, -7, -15, -31, -60, -124, -128],
	upper: [0, 1, 3, 7, 15, 31, 59, 123, 127],
	fetchA: 3, lowerB: -4, defWidth: 9, mask: 0xFF, is16: false,
};
const WIDTH_CHANGE_SIZE = [4, 5, 6, 7, 8, 9, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
/** Size of the blocks in which samples are compressed, in bytes */
const BLOCK_SIZE = 0x8000;
const PACKED_SIZE_MAX = 2 + 0xFFFF;

const convertWidth = (from: number, to: number): number => (to > from ? to - 2 : to - 1);

class BlockCompressor {
	private readonly params: typeof PARAMS_16;
	private readonly data: Int8Array | Int16Array;
	/** Bit width of every sampling point */
	private readonly widths: Uint8Array;
	private readonly packed = new Uint8Array(PACKED_SIZE_MAX);
	private packedLength = 2;
	private bitPos = 0;
	private byte = 0;

	constructor(data: Int8Array | Int16Array) {
		this.data = data;
		this.params = data instanceof Int16Array ? PARAMS_16 : PARAMS_8;
		this.widths = new Uint8Array(data.length).fill(this.params.defWidth);
	}

	compress(): Uint8Array {
		const { data, widths } = this;
		const { defWidth, fetchA, lowerB, mask } = this.params;
		this.squish(defWidth, defWidth, defWidth, defWidth - 2, 0, data.length);
		let width = defWidth;
		for(let i = 0; i < data.length; i++) {
			const next = widths[i];
			if(next !== width) {
				if(width <= 6) {
					// Mode A: 1 to 6 bits
					this.writeBits(width, 1 << (width - 1));
					this.writeBits(fetchA, convertWidth(width, next));
				} else if(width < defWidth) {
					// Mode B: 7 to 8 / 16 bits
					this.writeBits(width, (1 << (width - 1)) + lowerB + convertWidth(width, next));
				} else {
					// Mode C: 9 / 17 bits
					this.writeBits(width, (1 << (width - 1)) + next - 1);
				}
				width = next;
			}
			this.writeBits(width, data[i] & mask);
		}
		this.writeByte(this.byte);
		this.packed[0] = (this.packedLength - 2) & 0xFF;
		this.packed[1] = (this.packedLength - 2) >> 8;
		return this.packed.subarray(0, this.packedLength);
	}

	private widthChangeSize(width: number): number {
		return WIDTH_CHANGE_SIZE[width - 1] + (width <= 6 && this.params.is16 ? 1 : 0);
	}

	/** Recursively finds ranges that can be stored with fewer bits. */
	private squish(sWidth: number, lWidth: number, rWidth: number, width: number, offset: number, length: number): void {
		const { data, widths } = this;
		if(width + 1 < 1) {
			widths.fill(sWidth, offset, offset + length);
			return;
		}
		const lower = this.params.lower[width], upper = this.params.upper[width];
		const end = offset + length;
		let i = offset;
		while(i < end) {
			if(data[i] < lower || data[i] > upper) {
				widths[i++] = sWidth;
				continue;
			}
			const start = i;
			while(i < end && data[i] >= lower && data[i] <= upper) i++;
			const blockLength = i - start;
			const left = start === offset ? lWidth : sWidth;
			const right = i === end ? rWidth : sWidth;
			const leftSize = this.widthChangeSize(left);
			let keepDown = leftSize + (width + 1) * blockLength;
			let levelLeft = (left === sWidth ? 0 : leftSize) + sWidth * blockLength;
			if(i !== data.length) {
				keepDown += this.widthChangeSize(width + 1);
				if(right !== sWidth) levelLeft += this.widthChangeSize(sWidth);
			}
			this.squish(keepDown <= levelLeft ? width + 1 : sWidth, left, right, width - 1, start, blockLength);
		}
	}

	private writeBits(width: number, v: number): void {
		while(width > 8 - this.bitPos) {
			const bits = 8 - this.bitPos;
			this.writeByte(this.byte | (v << this.bitPos));
			width -= bits;
			v >>= bits;
			this.bitPos = this.byte = 0;
		}
		if(width > 0) {
			this.byte |= (v & ((1 << width) - 1)) << this.bitPos;
			this.bitPos += width;
		}
	}
	private writeByte(v: number): void {
		if(this.packedLength < PACKED_SIZE_MAX) this.packed[this.packedLength++] = v;
	}
}

function deltafy(data: Int8Array | Int16Array): void {
	let old = 0;
	for(let i = 0; i < data.length; i++) {
		const v = data[i];
		data[i] = v - old;
		old = v;
	}
}

/** Compresses a sample with the algorithm of Impulse Tracker 2.14 or 2.15 (which stores double deltas). */
function compressIT(f: Writer, smp: ModSample, is215: boolean, count: number): number {
	const { data, start, numChannels, is16Bit } = smp;
	const blockLength = is16Bit ? BLOCK_SIZE / 2 : BLOCK_SIZE;
	let total = 0;
	for(let chn = 0; chn < numChannels; chn++) {
		for(let offset = 0; offset < count; offset += blockLength) {
			const length = Math.min(count - offset, blockLength);
			const block = is16Bit ? new Int16Array(length) : new Int8Array(length);
			for(let i = 0, p = start + offset * numChannels + chn; i < length; i++, p += numChannels) block[i] = data![p];
			deltafy(block);
			if(is215) deltafy(block);
			const packed = new BlockCompressor(block).compress();
			f.write(packed);
			total += packed.length;
		}
	}
	return total;
}
