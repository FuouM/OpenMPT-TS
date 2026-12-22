// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/WAVTools.cpp.

import { type Charset, decodeText, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import { clamp, FileReader, nullTerminated } from '../util.ts';

export const WAV_PCM = 1, WAV_FLOAT = 3, WAV_ALAW = 6, WAV_ULAW = 7, WAV_IMA_ADPCM = 17, WAV_MP3 = 85;
const WAV_EXTENSIBLE = 0xFFFE;

/** Chunks of an IFF-like file. If an ID exists several times, the first chunk is used. */
export class ChunkList {
	readonly chunks: { id: string, length: number, data: FileReader }[] = [];
	/** `readHeader` returns the ID and the size of the data that follows the header. */
	constructor(file: FileReader, headerSize: number, alignment: number, readHeader: (file: FileReader) => [string, number]) {
		while(file.canRead(headerSize)) {
			const [id, length] = readHeader(file);
			this.chunks.push({ id, length, data: file.chunk(length) });
			if(length % alignment) file.skip(alignment - (length % alignment));
		}
	}
	has(id: string): boolean { return this.chunks.some(c => c.id === id); }
	/** Contents of a chunk; empty if there is no such chunk. */
	get(id: string): FileReader { return this.chunks.find(c => c.id === id)?.data.sub(0) ?? new FileReader(new Uint8Array(0)); }
}

export const readRIFFChunks = (file: FileReader, alignment = 2): ChunkList => new ChunkList(file, 8, alignment, f => [f.str(4), f.u32()]);
/** Like RIFF, but big-endian */
export const readIFFChunks = (file: FileReader): ChunkList => new ChunkList(file, 8, 2, f => [f.str(4), f.u32be()]);

const CODE_PAGES: Readonly<Record<number, Charset>> = { 437: 'cp437', 1252: 'windows-1252', 28591: 'latin1', 65001: 'utf-8' };
/** Converts text from a Windows code page. */
export const convertCodePage = (text: string, codePage: number, charset: Charset): string => encodeText(decodeText(text, CODE_PAGES[codePage] ?? 'windows-1252'), charset);
export const setSampleName = (smp: ModSample, name: string): void => { smp.name = nullTerminated(name).slice(0, D.MAX_SAMPLENAME - 1); };

export class WAVReader {
	/** Sample format, one of the WAV_* constants */
	format = 0;
	isExtensible = false;
	numChannels = 0;
	sampleRate = 0;
	/** Size of a frame in bytes. Do not trust this value, it's incorrect in some files. */
	blockAlign = 0;
	bitsPerSample = 0;
	/** Length in frames */
	sampleLength = 0;
	mayBeCoolEdit16_8 = false;
	sampleData = new FileReader(new Uint8Array(0));
	/** Loop information in DLS banks */
	wsmpChunk = this.sampleData;
	private isDLS = false;
	private codePage = 28591;
	private smplChunk = this.sampleData;
	private cueChunk = this.sampleData;
	private xtraChunk = this.sampleData;
	private infoChunk: ChunkList | null = null;

	get isValid(): boolean { return this.sampleData.length > 0; }

	constructor(data: Uint8Array) {
		const file = new FileReader(data);
		const magic = file.str(4);
		file.skip(4);
		const type = file.str(4);
		// LIST and wave are used for samples in DLS banks.
		if((magic !== 'RIFF' && magic !== 'LIST') || (type !== 'WAVE' && type !== 'wave')) return;
		this.isDLS = magic === 'LIST';

		let chunks = readRIFFChunks(file);
		const c = chunks.chunks;
		if(c.length >= 4 && c[1].id === 'data' && c[1].length % 2 && c[2].length === 0 && c[3].id === '\0\0\0\0') {
			// Old versions of (Open)MPT didn't write RIFF padding bytes. The only chunk with an odd size they would ever write is the
			// "data" chunk. It is followed by a small "smpl" chunk which starts with eight null bytes, so with the wrong padding, we
			// find a chunk called "mpl?" with a length of 0, followed by a chunk ID that consists of four null bytes.
			file.seek(12);
			chunks = readRIFFChunks(file, 1);
		}

		const fmt = chunks.get('fmt ');
		if(!fmt.canRead(16)) return;
		const format = fmt.u16();
		this.format = format;
		this.numChannels = fmt.u16();
		this.sampleRate = fmt.u32();
		fmt.skip(4);
		this.blockAlign = fmt.u16();
		this.bitsPerSample = fmt.u16();
		if(!this.numChannels) return;
		if(format === WAV_PCM && fmt.bytesLeft === 4) {
			const size = fmt.u16(), value = fmt.u16();
			this.mayBeCoolEdit16_8 = size === 2 && value === 1;
		} else if(format === WAV_EXTENSIBLE) {
			if(!fmt.canRead(24)) return;
			this.isExtensible = true;
			fmt.skip(8);
			this.format = fmt.u16();
		}

		// Old IMA ADPCM files have a "pcm " chunk instead of the "data" chunk.
		this.sampleData = chunks.get('data');
		if(!this.sampleData.length) this.sampleData = chunks.get('pcm ');

		const dataLength = this.sampleData.length, { blockAlign, numChannels } = this;
		if(format === WAV_IMA_ADPCM && blockAlign >= 4 * numChannels) {
			// "fact" chunk should contain sample length of compressed samples.
			const expected = Math.ceil(dataLength / blockAlign) * (Math.floor(((blockAlign - 4 * numChannels) * 2) / numChannels) + 1);
			let length = chunks.get('fact').u32() || expected;
			// libsndfile divides the sample length by 2 for stereo samples (it gets confused about frames vs samples)
			if(numChannels === 2 && length * 2 <= expected) length *= 2;
			this.sampleLength = Math.min(length, expected);
		}
		const frameSize = ((numChannels * this.bitsPerSample + 7) >> 3) & 0xFFFF;
		if((format !== WAV_IMA_ADPCM || !this.sampleLength) && frameSize) {
			// Some samples have an incorrect block align / sample size set. If it is off by twice or more, it is unlikely to be describing
			// sample padding inside the block, so ignore it. Otherwise it is required for e.g. 20-bit samples.
			const ignoreAlign = !blockAlign || Math.floor(blockAlign / numChannels) >= 2 * frameSize;
			this.sampleLength = Math.floor(dataLength / (ignoreAlign ? frameSize : blockAlign));
		}

		const cset = chunks.get('CSET');
		if(cset.canRead(2)) this.codePage = cset.u16();
		this.smplChunk = chunks.get('smpl');
		this.cueChunk = chunks.get('cue ');
		const list = chunks.get('LIST');
		if(list.magic('INFO')) this.infoChunk = readRIFFChunks(list);
		this.xtraChunk = chunks.get('xtra');
		this.wsmpChunk = chunks.get('wsmp');
	}

	/** Applies the settings from the file (loop points, name, MPT extra settings...) to a sample. */
	applySampleSettings(smp: ModSample, charset: Charset): void {
		const name = this.infoChunk?.get('INAM');
		if(name?.length) setSampleName(smp, convertCodePage(nullTerminated(name.str(name.length - 1)), this.codePage, charset));
		if(this.isDLS) smp.filename = smp.name.slice(0, D.MAX_SAMPLEFILENAME - 1);

		const isOldMPT = this.infoChunk?.get('ISFT').magic('Modplug Tracker') ?? false;
		const smpl = this.smplChunk.sub(0);
		if(smpl.canRead(36)) {
			smpl.skip(28);
			const numLoops = smpl.u32();
			smpl.skip(4);
			// With more than one loop, the first one is the sustain loop.
			if(numLoops > 1 && smpl.canRead(24)) {
				const loop = readLoop(smpl, smp.nLength, isOldMPT);
				if(loop) {
					[smp.nSustainStart, smp.nSustainEnd] = loop;
					smp.uFlags |= D.CHN_SUSTAINLOOP | (loop[2] ? D.CHN_PINGPONGSUSTAIN : 0);
				}
			}
			if(smpl.canRead(24)) {
				const loop = readLoop(smpl, smp.nLength, isOldMPT);
				if(loop) {
					[smp.nLoopStart, smp.nLoopEnd] = loop;
					smp.uFlags |= D.CHN_LOOP | (loop[2] ? D.CHN_PINGPONGLOOP : 0);
				}
			}
			smp.sanitizeLoops();
		}

		// If the settings are applied to several samples, the following ones continue to read where the previous one stopped.
		if(this.cueChunk.length) {
			const numPoints = Math.min(this.cueChunk.u32(), smp.cues.length);
			for(let i = 0; i < smp.cues.length; i++) smp.cues[i] = i < numPoints ? new DataView(this.cueChunk.exact(24).buffer).getUint32(4, true) : D.MAX_SAMPLE_LENGTH;
		}

		const xtra = this.xtraChunk.sub(0);
		if(xtra.canRead(16)) {
			if(xtra.u32() & 0x20) smp.uFlags |= D.CHN_PANNING;
			smp.nPan = Math.min(xtra.u16(), 256);
			smp.nVolume = Math.min(xtra.u16(), 256);
			smp.nGlobalVol = Math.min(xtra.u16(), 64);
			xtra.skip(2);
			smp.nVibType = xtra.u8();
			smp.nVibSweep = xtra.u8();
			smp.nVibDepth = xtra.u8();
			smp.nVibRate = xtra.u8();
			if(xtra.canRead(D.MAX_SAMPLENAME)) {
				// Name present (clipboard only)
				smp.name = nullTerminated(xtra.str(D.MAX_SAMPLENAME)).slice(0, D.MAX_SAMPLENAME - 1);
				smp.filename = nullTerminated(xtra.str(Math.max(0, xtra.bytesLeft - 1))).slice(0, D.MAX_SAMPLEFILENAME - 1);
			}
		}
	}
}

/** Returns start, end and whether it is a ping-pong loop. */
function readLoop(file: FileReader, sampleLength: number, isOldMPT: boolean): [number, number, boolean] | null {
	file.skip(4);
	const type = file.u32(), loopStart = file.u32(), loopEnd = file.u32();
	file.skip(8);
	// Some WAV files seem to have loops going from 0 to 0... We should ignore those.
	if(!loopEnd) return null;
	const start = Math.min(loopStart, sampleLength), end = clamp(loopEnd, start, sampleLength);
	// RIFF loop end points are inclusive - old versions of MPT didn't consider this.
	return [start, !isOldMPT && end < sampleLength ? end + 1 : end, type === 1];
}

const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8];
const STEP_SIZES = [
	7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
	157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411,
	1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
	10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

/** Decodes IMA ADPCM into the allocated 16-bit waveform of a sample. */
export function unpackIMAADPCM(smp: ModSample, file: FileReader, blockAlign: number): void {
	const channels = smp.numChannels, headerSize = 4 * channels;
	if(blockAlign < headerSize) return;
	const out = smp.data!, end = smp.start + smp.nLength * channels;
	// Assume zero data for short blocks
	const chunksPerBlock = Math.ceil((blockAlign - headerSize) / headerSize);
	for(let base = smp.start; file.canRead(headerSize); base += (chunksPerBlock * 8 + 1) * channels) {
		const block = file.chunk(blockAlign);
		for(let c = 0; c < channels; c++) {
			block.seek(4 * c);
			let predicted = block.i16(), index = Math.min(block.u8(), 88);
			let pos = base + c;
			if(pos < end) out[pos] = predicted;
			for(let chunk = 0; chunk < chunksPerBlock; chunk++) {
				const start = headerSize * (chunk + 1) + 4 * c;
				for(let i = 0; i < 8; i++) {
					const step = STEP_SIZES[index], v = ((block.data[start + (i >> 1)] ?? 0) >> ((i & 1) * 4)) & 0x0F;
					const difference = (v & 4 ? step : 0) + (v & 2 ? step >> 1 : 0) + (v & 1 ? step >> 2 : 0) + (step >> 3);
					predicted = clamp(predicted + (v & 8 ? -difference : difference), -32768, 32767);
					index = clamp(index + INDEX_TABLE[v & 7], 0, 88);
					pos += channels;
					if(pos < end) out[pos] = predicted;
				}
			}
		}
	}
}
