// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the sample file readers in soundlib/SampleFormats.cpp and soundlib/SampleFormatBRR.cpp.

import { type Charset, decodeText, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, nullTerminated, roundHalfAway, spacePadded, toInt16 } from '../util.ts';
import { readSampleHeader } from './it.ts';
import { readMP3Sample, readMP3Waveform, readVorbisSample } from './lossy.ts';
import { convertS3MSample, readS3MSampleHeader, s3mSampleFormat } from './s3m.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import {
	ChunkList, convertCodePage, readIFFChunks, readRIFFChunks, setSampleName, unpackIMAADPCM,
	WAV_ALAW, WAV_FLOAT, WAV_IMA_ADPCM, WAV_MP3, WAV_PCM, WAV_ULAW, WAVReader,
} from './wavtools.ts';

/** Bit depth of the container */
const bitDepth = (bits: number): 8 | 16 | 24 | 32 | 64 => (bits < 1 ? 8 : ([8, 16, 24, 32] as const).find(b => bits <= b) ?? (bits > 56 ? 64 : 8));

/** Name from the title and artist, which must be Unicode strings. */
function setNameFromTags(smp: ModSample, charset: Charset, title: string, artist: string): void {
	setSampleName(smp, encodeText(artist ? `${title} (by ${artist})` : title, charset));
}

export function readWAVSample(data: Uint8Array, charset: Charset, mayNormalize = false): ModSample | null {
	const wav = new WAVReader(data), { format, bitsPerSample, numChannels } = wav;
	if(!wav.isValid || !numChannels || numChannels > 2 || (!bitsPerSample && format !== WAV_MP3) || bitsPerSample > 64 || (bitsPerSample < 32 && format === WAV_FLOAT)
		|| ![WAV_PCM, WAV_FLOAT, WAV_IMA_ADPCM, WAV_MP3, WAV_ALAW, WAV_ULAW].includes(format)) return null;

	const smp = new ModSample();
	smp.nLength = wav.sampleLength;
	smp.nC5Speed = wav.sampleRate;
	wav.applySampleSettings(smp, charset);

	const stereo = numChannels > 1, isFrame32 = !wav.isExtensible && format === WAV_PCM && wav.blockAlign === numChannels * 4;
	const base = { stereo, interleaved: true } as const;
	if(format === WAV_IMA_ADPCM) {
		smp.nLength = Math.min(smp.nLength, D.MAX_SAMPLE_LENGTH);
		smp.uFlags |= D.CHN_16BIT | (stereo ? D.CHN_STEREO : 0);
		if(!smp.allocate()) return null;
		unpackIMAADPCM(smp, wav.sampleData, wav.blockAlign);
	} else if(format === WAV_MP3) {
		if(!readMP3Waveform(smp, wav.sampleData.data)) return null;
	} else if(isFrame32 && wav.mayBeCoolEdit16_8 && bitsPerSample === 32) {
		// "16.8 float" of Cool Edit: The file claims to contain 32-bit integers, but these are floating point numbers with a full scale of 2^15.
		readSample(smp, wav.sampleData, { ...base, bits: 32, encoding: 'float', fullScale: 0x8000 });
	} else if(isFrame32 && bitsPerSample === 24) {
		// "24.0 float" of Cool Edit: Described as 24-bit integers in 32-bit blocks, but these are floating point numbers with a full scale of 2^23.
		readSample(smp, wav.sampleData, { ...base, bits: 32, encoding: 'float', fullScale: 0x800000 });
	} else if(format === WAV_ALAW || format === WAV_ULAW) {
		readSample(smp, wav.sampleData, { ...base, bits: 16, encoding: format === WAV_ALAW ? 'alaw' : 'ulaw' });
	} else {
		readSample(smp, wav.sampleData, { ...base, bits: bitDepth(bitsPerSample), encoding: format === WAV_FLOAT ? 'float' : bitsPerSample <= 8 ? 'unsigned' : 'signed', normalize: mayNormalize });
	}
	return smp;
}

const W64_RIFF = 'riff\x2E\x91\xCF\x11\xA5\xD6\x28\xDB\x04\xC1\x00\x00', W64_LIST = 'list\x2F\x91\xCF\x11\xA5\xD6\x28\xDB\x04\xC1\x00\x00';
const w64ID = (id: string): string => `${id}\xF3\xAC\xD3\x11\x8C\xD1\x00\xC0\x4F\x8E\xDB\x8A`;

/** Sony Wave64 */
export function readW64Sample(data: Uint8Array, charset: Charset): ModSample | null {
	const file = new FileReader(data), u64 = (f: FileReader): number => f.u32() + f.u32() * 2 ** 32;
	if(!file.canRead(40) || file.str(16) !== W64_RIFF || u64(file) !== data.length || file.str(16) !== w64ID('wave')) return null;
	const chunks = new ChunkList(file, 24, 8, f => [f.str(16), Math.max(0, u64(f) - 24)]);

	const fmt = chunks.get(w64ID('fmt '));
	if(!fmt.canRead(16)) return null;
	let format = fmt.u16();
	const numChannels = fmt.u16(), sampleRate = fmt.u32();
	fmt.skip(6);
	const bitsPerSample = fmt.u16();
	if(format === 0xFFFE) {
		if(!fmt.canRead(24)) return null;
		fmt.skip(8);
		format = fmt.u16();
	}
	if(!sampleRate || !numChannels || numChannels > 2 || (format !== WAV_PCM && format !== WAV_FLOAT)) return null;
	if(format === WAV_FLOAT ? bitsPerSample !== 32 && bitsPerSample !== 64 : bitsPerSample > 64) return null;

	const cset = chunks.get(w64ID('CSET')), codePage = cset.canRead(2) ? cset.u16() : 28591;
	const list = chunks.get(W64_LIST), info = list.magic('INFO') ? readRIFFChunks(list) : null;
	const tag = (id: string): string => {
		const chunk = info?.get(id);
		return chunk ? decodeText(convertCodePage(nullTerminated(chunk.str(chunk.length)).replace(/\r\n?/g, '\n'), codePage, 'utf-8'), 'utf-8') : '';
	};
	if(!chunks.has(w64ID('data'))) return null;
	const audio = chunks.get(w64ID('data')), bits = bitDepth(bitsPerSample);

	const smp = new ModSample();
	smp.nLength = Math.floor(audio.length / (bits / 8)); // Not divided by the number of channels
	smp.nC5Speed = sampleRate;
	readSample(smp, audio, { bits, stereo: numChannels > 1, interleaved: true, encoding: bitsPerSample <= 8 ? 'unsigned' : format === WAV_FLOAT ? 'float' : 'signed' });
	setNameFromTags(smp, charset, tag('INAM'), tag('IART'));
	return smp;
}

/** Apple Core Audio Format */
export function readCAFSample(data: Uint8Array, charset: Charset): ModSample | null {
	const file = new FileReader(data);
	if(!file.canRead(8) || !file.magic('caff') || file.u16be() !== 1) return null;
	file.skip(2);
	const chunks = new ChunkList(file, 12, 1, f => {
		const id = f.str(4), hi = f.i32be(), lo = f.u32be();
		return [id, hi < 0 ? Infinity : hi * 2 ** 32 + lo];
	});
	const desc = chunks.get('desc');
	if(!desc.canRead(32)) return null;
	const sampleRate = roundHalfAway(desc.f64be()), formatID = desc.str(4);
	const [flags, bytesPerPacket, framesPerPacket, numChannels, bitsPerChannel] = desc.array(5, 'u32be');
	if(!(sampleRate > 0 && sampleRate <= 0xFFFFFFFF) || !numChannels || numChannels > 2) return null;
	if(formatID !== 'lpcm' || framesPerPacket !== 1 || !bytesPerPacket || !bitsPerChannel) return null;
	const isFloat = (flags & 1) !== 0, bigEndian = !(flags & 2);
	if(isFloat && ((bitsPerChannel !== 32 && bitsPerChannel !== 64) || bytesPerPacket !== (numChannels * bitsPerChannel) / 8)) return null;
	const bits = ([8, 16, 24, 32, 64] as const).find(b => bytesPerPacket * 8 === b * numChannels);
	if(!bits) return null;

	const tags = new Map<string, string>(), info = chunks.get('info');
	for(let i = info.u32be(); i > 0 && info.canRead(2); i--) {
		const key = info.cstr(), value = key && info.cstr();
		if(!value) break;
		tags.set(key, decodeText(value, 'utf-8'));
	}
	if(!chunks.has('data')) return null;
	const audio = chunks.get('data');
	audio.skip(4); // Edit count

	const smp = new ModSample();
	smp.nLength = Math.floor(audio.bytesLeft / bytesPerPacket);
	smp.nC5Speed = sampleRate;
	readSample(smp, audio, { bits, stereo: numChannels > 1, interleaved: true, encoding: isFloat ? 'float' : 'signed', bigEndian });
	setNameFromTags(smp, charset, tags.get('title') ?? '', tags.get('artist') ?? '');
	return smp;
}

/** AIFF and AIFF-C */
export function readAIFFSample(data: Uint8Array, mayNormalize = false): ModSample | null {
	const file = new FileReader(data);
	if(!file.canRead(12) || !file.magic('FORM')) return null;
	file.skip(4);
	const type = file.str(4);
	if(type !== 'AIFF' && type !== 'AIFC') return null;
	const chunks = readIFFChunks(file);

	const comm = chunks.get('COMM');
	if(!comm.canRead(18)) return null;
	const numChannels = comm.u16be(), numFrames = comm.u32be(), sampleSize = comm.u16be();
	// Sample rate as 80-bit floating point number, of which only a part of the mantissa is used.
	comm.skip(1);
	let exponent = (30 - comm.u8()) & 0xFF, sampleRate = comm.u32be(), last = 0;
	comm.skip(4);
	while(exponent--) {
		last = sampleRate;
		sampleRate >>>= 1;
	}
	if(last & 1) sampleRate++;
	if(!numFrames || numChannels < 1 || numChannels > 2 || sampleSize < 1 || sampleSize > 64) return null;
	if(type === 'AIFC' && !comm.canRead(4)) return null;
	const compression = type === 'AIFC' ? comm.str(4) : 'NONE';

	const sound = chunks.get('SSND');
	if(!sound.canRead(8)) return null;
	const offset = sound.u32be();
	sound.skip(4);
	if(sound.canRead(offset)) sound.skip(offset);

	const format: SampleFormat = { bits: bitDepth(sampleSize), stereo: numChannels === 2, interleaved: true, encoding: 'signed', bigEndian: compression !== 'twos', normalize: mayNormalize };
	if(/^(fl32|FL32|fl64|FL64)$/.test(compression)) format.encoding = 'float';
	else if(compression === 'alaw' || compression === 'ALAW') Object.assign(format, { encoding: 'alaw', bits: 16 });
	else if(compression === 'ulaw' || compression === 'ULAW') Object.assign(format, { encoding: 'ulaw', bits: 16 });
	else if(compression === 'raw ') format.encoding = 'unsigned';

	const smp = new ModSample();
	smp.nLength = numFrames;
	smp.nC5Speed = sampleRate;
	readSample(smp, sound, format);

	// Extract sample loops
	const mark = chunks.get('MARK'), inst = chunks.get('INST');
	if(mark.length && inst.canRead(20)) {
		inst.skip(8);
		const [sustainMode, sustainBegin, sustainEnd, releaseMode, releaseBegin, releaseEnd] = inst.array(6, 'u16be');
		if(sustainMode) smp.uFlags |= D.CHN_SUSTAINLOOP | (sustainMode === 2 ? D.CHN_PINGPONGSUSTAIN : 0);
		if(releaseMode) smp.uFlags |= D.CHN_LOOP | (releaseMode === 2 ? D.CHN_PINGPONGLOOP : 0);
		for(let i = mark.u16be(); i > 0 && mark.canRead(7); i--) {
			const id = mark.u16be(), position = mark.u32be(), nameLength = mark.u8();
			mark.skip(nameLength + (nameLength % 2 ? 0 : 1));
			if(id === sustainBegin) smp.nSustainStart = position;
			if(id === sustainEnd) smp.nSustainEnd = position;
			if(id === releaseBegin) smp.nLoopStart = position;
			if(id === releaseEnd) smp.nLoopEnd = position;
		}
		smp.sanitizeLoops();
	}
	const name = chunks.get('NAME');
	setSampleName(smp, spacePadded(name.str(name.length)));
	return smp;
}

/** Impulse Tracker sample */
export function readITSSample(data: Uint8Array): ModSample | null {
	const file = new FileReader(data);
	if(!file.canRead(80) || !file.magic('IMPS')) return null;
	file.seek(0);
	const smp = new ModSample(D.MOD_TYPE_IT), info = readSampleHeader(file, smp, 0x0214);
	smp.name = spacePadded(file.sub(20, 25).str(25)); // The last character is ignored.
	file.seek(info.offset);
	if(smp.uFlags & D.CHN_ADLIB) smp.SetAdlib(true, file.exact(12));
	else if(!(smp.uFlags & D.SMP_KEEPONDISK)) readSample(smp, file, info.format); // External samples are not supported.
	return smp;
}

/**
 * 8SVX, 16SV and MAUD. 16SV files with little-endian data are detected if `allowLittleEndian` is set. In case of a sample with
 * several octaves, the one with the given number is loaded.
 */
export function readIFFSample(data: Uint8Array, allowLittleEndian = true, octave = 255): ModSample | null {
	const file = new FileReader(data);
	if(!file.canRead(12) || !file.magic('FORM')) return null;
	file.skip(4);
	const magic = file.str(4);
	if(magic !== '8SVX' && magic !== '16SV' && magic !== 'MAUD') return null;
	const chunks = new ChunkList(file, 8, 2, f => {
		const id = f.str(4), length = f.u32be();
		return [id, length || id !== 'BODY' ? length : 0xFFFFFFFE]; // Broken files
	});

	const format: SampleFormat = { bits: 8, stereo: false, encoding: 'signed', bigEndian: true };
	let numSamples: number, sampleRate: number, loopStart = 0, loopLength = 0, volume = 0, body: FileReader;
	if(magic === 'MAUD') {
		const header = chunks.get('MHDR');
		body = chunks.get('MDAT');
		if(header.length !== 32 || !body.length) return null;
		numSamples = header.u32be();
		const bitsPerSample = header.u16be();
		header.skip(2); // Bits per sample after decompression
		sampleRate = header.u32be();
		const [clockDivide, channelInformation, numChannels, compression] = header.array(4, 'u16be');
		if(!clockDivide || numChannels !== channelInformation + 1) return null;
		sampleRate = Math.floor(sampleRate / clockDivide);
		format.stereo = format.interleaved = numChannels === 2;
		if(bitsPerSample === 8 && compression === 0) format.encoding = 'unsigned';
		else if(bitsPerSample === 8 && compression === 2) format.encoding = 'alaw';
		else if(bitsPerSample === 8 && compression === 3) format.encoding = 'ulaw';
		else if(bitsPerSample === 16 && compression === 0) format.bits = 16;
		else return null;
	} else {
		const header = chunks.get('VHDR');
		body = chunks.get('BODY');
		if(!body.length || !header.canRead(20)) return null;
		const [oneShot, repeat, cycle] = header.array(3, 'u32be');
		sampleRate = header.u16be();
		const numOctaves = header.u8();
		header.skip(1);
		volume = header.u32be();
		if(magic === '16SV') format.bits = 16;
		format.stereo = chunks.get('CHAN').u32be() === 6;
		const frameSize = (format.bits / 8) * (format.stereo ? 2 : 1);

		loopStart = Math.floor(oneShot / frameSize);
		// Loops are a complicated mess in IFF samples. In some samples (e.g. from the Ensoniq Mirage), the repeat part includes garbage, but
		// the cycle length is appropriate, so that they loop cleanly if only one cycle is used. Other, non-musical samples have bogus cycle
		// lengths. They are 32 or lower, or the length of the repeat part is not a multiple of them.
		loopLength = Math.floor((cycle > 32 && cycle < repeat && repeat % cycle === 0 ? cycle : repeat) / frameSize);
		numSamples = Math.floor(body.length / frameSize);
		if(octave < numOctaves) {
			numSamples = (oneShot + repeat) >>> 0;
			for(let i = 0; i < octave; i++) {
				body.skip(Math.imul(numSamples, frameSize) >>> 0);
				numSamples = (numSamples * 2) >>> 0;
				loopStart = (loopStart * 2) >>> 0;
				loopLength = (loopLength * 2) >>> 0;
			}
		}
	}

	const smp = new ModSample();
	smp.nLength = numSamples;
	smp.nLoopStart = loopStart;
	smp.nLoopEnd = (loopStart + loopLength) >>> 0;
	if((loopStart + 4) >>> 0 < smp.nLoopEnd && smp.nLoopEnd <= smp.nLength) smp.uFlags |= D.CHN_LOOP;
	smp.nC5Speed = sampleRate > 1 ? sampleRate : 22050;
	smp.nVolume = (((volume + 128) >>> 0) >>> 8) & 0xFFFF;
	if(!smp.nVolume || smp.nVolume > 256) smp.nVolume = 256;
	const name = chunks.get('NAME');
	setSampleName(smp, name.str(name.length));
	readSample(smp, body, format);
	if(allowLittleEndian && magic === '16SV' && smp.HasSampleData()) fixByteOrder(smp);
	return smp;
}

/**
 * Fasttracker 2 (and also Awave Studio up to version 11.7) writes little-endian 16-bit data to 16SV files. Proper sample data usually has
 * some smoothness to it, so the first derivative is a lot more jumpy if it is interpreted with the wrong endianness. The data is
 * normalized for the comparison, otherwise 8-bit data converted to 16-bit will almost always be more optimal when byte-swapped.
 */
function fixByteOrder(smp: ModSample): void {
	const channels = smp.numChannels, data = smp.data!.subarray(smp.start, smp.start + smp.nLength * channels);
	const swap = (v: number): number => toInt16(((v & 0xFF) << 8) | ((v >> 8) & 0xFF));
	let peak = 1, peakSwapped = 1;
	for(const v of data) {
		peak = Math.max(peak, Math.abs(v));
		peakSwapped = Math.max(peakSwapped, Math.abs(swap(v)));
	}
	const factor = 1 / peak, factorSwapped = 1 / peakSwapped;
	let error = 0, errorSwapped = 0;
	for(let c = 0; c < channels; c++) {
		let prev = 0;
		for(let i = c; i < data.length; i += channels) {
			const diff = (data[i] - prev) * factor, diffSwapped = (swap(data[i]) - swap(prev)) * factorSwapped;
			error += diff * diff;
			errorSwapped += diffSwapped * diffSwapped;
			prev = data[i];
		}
	}
	if(error > errorSwapped) data.forEach((v, i) => { data[i] = swap(v); });
}

/** Scream Tracker 3 sample or AdLib instrument */
export function readS3ISample(data: Uint8Array): ModSample | null {
	const file = new FileReader(data);
	if(!file.canRead(80)) return null;
	const h = readS3MSampleHeader(file);
	if((h.type !== 1 && h.type !== 2) || (h.magic !== 'SCRS' && h.magic !== 'SCRI') || !file.seek(h.offset)) return null;
	const smp = new ModSample(D.MOD_TYPE_S3M);
	convertS3MSample(h, smp, false);
	smp.name = nullTerminated(h.name.slice(0, 27));
	if(h.type === 1) readSample(smp, file, s3mSampleFormat(h, false));
	return smp;
}

/** Sound Blaster instrument */
export function readSBISample(data: Uint8Array): ModSample | null {
	const file = new FileReader(data);
	// 1D is used by broken JuceOPLVSTi files. The upper limit is an arbitrary threshold to reject files that are unlikely to be SBI files.
	if((!file.magic('SBI\x1A') && !file.magic('SBI\x1D')) || !file.canRead(44) || file.canRead(64)) return null;
	const smp = new ModSample(D.MOD_TYPE_S3M);
	smp.name = nullTerminated(file.str(32).slice(0, 31));
	smp.SetAdlib(true, file.bytes(12));
	return smp;
}

/** Sun / NeXT audio */
export function readAUSample(data: Uint8Array, charset: Charset, mayNormalize = false): ModSample | null {
	const file = new FileReader(data), bigEndian = file.magic('.snd');
	if(!bigEndian && !file.magic('dns.')) return null;
	const [dataOffset, dataSize, encoding, sampleRate, numChannels] = file.array(5, bigEndian ? 'u32be' : 'u32');
	const format = ({
		1: [16, 'ulaw'], 2: [8, 'signed'], 3: [16, 'signed'], 4: [24, 'signed'], 5: [32, 'signed'], 6: [32, 'float'], 7: [64, 'float'], 27: [16, 'alaw'],
	} as const)[encoding];
	// The data offset must be at least 32 according to the specification, but there are files that violate this requirement.
	if(dataOffset < 24 || numChannels < 1 || numChannels > 2 || !format || dataOffset > data.length) return null;

	// Metadata as written by OpenMPT, sox and ffmpeg
	const annotation = nullTerminated(file.sub(24, dataOffset - 24).str(Math.min(dataOffset - 24, data.length)));
	const tags: Record<string, string[]> = { title: [], artist: [] };
	let field = '';
	for(const line of decodeAnnotation(annotation).split(/\r\n?|\n/)) {
		const match = /^([A-Za-z0-9_-]+)=(.*)$/s.exec(line);
		if(match) field = match[1].toLowerCase();
		if(Object.hasOwn(tags, field)) tags[field].push(match ? match[2] : line);
	}

	const [bits, enc] = format;
	const smp = new ModSample();
	smp.nLength = Math.floor(Math.min(data.length - dataOffset, dataSize) / ((enc === 'ulaw' || enc === 'alaw' ? 1 : bits / 8) * numChannels));
	smp.nC5Speed = sampleRate;
	setNameFromTags(smp, charset, tags.title.join('\n'), tags.artist.join('\n'));
	readSample(smp, file.sub(dataOffset), { bits, stereo: numChannels > 1, interleaved: true, encoding: enc, bigEndian, normalize: mayNormalize });
	return smp;
}
function decodeAnnotation(text: string): string {
	const decoded = decodeText(text, 'utf-8');
	return encodeText(decoded, 'utf-8') === text ? decoded : decodeText(text, 'latin1');
}

/** SNES bit rate reduction */
export function readBRRSample(data: Uint8Array): ModSample | null {
	const size = data.length, start = size % 9;
	if(size < 9 || size >= 65536 || (start !== 0 && start !== 2)) return null;
	const loopStart = start ? data[0] | (data[1] << 8) : 0;
	if(loopStart >= size || loopStart % 9) return null;

	// First scan the file for validity and consistency. There are some files with loop start set but ultimately the loop is never enabled.
	let enableLoop = false;
	for(let pos = start; pos < size; pos += 9) {
		const header = data[pos], isLoop = (header & 0x02) !== 0;
		if(((header & 0x01) !== 0) !== (pos + 9 === size)) return null;
		// In some files, the loop flag is only set for the blocks within the loop.
		if(pos !== start && enableLoop !== isLoop && (!start || enableLoop !== pos + 9 > loopStart + 11)) return null;
		// While a range of 13 is technically invalid as well, it can be found in the wild.
		if(header >> 4 > 13) return null;
		enableLoop = isLoop;
	}

	const smp = new ModSample();
	smp.uFlags = D.CHN_16BIT;
	smp.nLength = ((size - start) * 16) / 9;
	smp.nC5Speed = 32000;
	const loop = (loopStart * 16) / 9;
	if(enableLoop && loop < smp.nLength) {
		smp.nLoopStart = loop;
		smp.nLoopEnd = smp.nLength;
		smp.uFlags |= D.CHN_LOOP;
	}
	smp.allocate();
	const out = smp.data!;
	for(let pos = start, o = smp.start; pos < size; pos += 9) {
		const range = data[pos] >> 4, filter = (data[pos] >> 2) & 3;
		for(let i = 0; i < 16; i++, o++) {
			let v = (data[pos + 1 + (i >> 1)] >> (i & 1 ? 0 : 4)) & 0x0F;
			if(v >= 8) v -= 16;
			// Implementations do not fully agree on what to do with an invalid range. This is what bsnes does.
			v = range <= 12 ? (v << range) >> 1 : v < 0 ? -2048 : 0;
			// Prediction filter. All sample data is divided by 2, which is crucial for accuracy, as is the order of the shifts.
			if(filter === 1) v += (out[o - 1] * 15) >> 5;
			else if(filter === 2) v += ((out[o - 1] * 61) >> 6) + ((out[o - 2] * -15) >> 5);
			else if(filter === 3) v += ((out[o - 1] * 115) >> 7) + ((out[o - 2] * -13) >> 5);
			out[o] = clamp(v, -32768, 32767) * 2; // wraps to 16 bits
		}
	}
	return smp;
}

/** Reads a sample file of any of the formats above. */
export function readSampleFromFile(data: Uint8Array, charset: Charset, mayNormalize = false): ModSample | null {
	return readWAVSample(data, charset, mayNormalize)
		?? readW64Sample(data, charset)
		?? readCAFSample(data, charset)
		?? readAIFFSample(data, mayNormalize)
		?? readITSSample(data)
		?? readIFFSample(data)
		?? readS3ISample(data)
		?? readSBISample(data)
		?? readAUSample(data, charset, mayNormalize)
		?? readBRRSample(data)
		?? readVorbisSample(data)
		?? readMP3Sample(data);
}
