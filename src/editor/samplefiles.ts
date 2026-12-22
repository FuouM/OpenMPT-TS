// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the instrument readers and all writers in soundlib/SampleFormats.cpp, and of WAVSampleWriter in soundlib/WAVTools.cpp.

import { type Charset, decodeText, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { loadExtendedInstrumentProperties } from '../loaders/extensions.ts';
import { readInstrument, readSampleHeader } from '../loaders/it.ts';
import { readSampleFromFile } from '../loaders/sampleformats.ts';
import { readSample, type SampleFormat } from '../loaders/sampleio.ts';
import { loadXM } from '../loaders/xm.ts';
import { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { convertInstrument, convertSample } from '../savers/convert.ts';
import { hasCustomCuePoints, writeInstrumentExtensions } from '../savers/extensions.ts';
import { writeInstrument, writeSampleHeader as writeITSampleHeader } from '../savers/it.ts';
import { sampleHeader as s3mSampleHeader } from '../savers/s3m.ts';
import { writeSample } from '../savers/sample.ts';
import { SAVE_TRACKER_NAME, Writer } from '../savers/writer.ts';
import { sampleList, writeInstrumentData, writeSampleHeader as writeXMSampleHeader } from '../savers/xm.ts';
import { FileReader, nullTerminated, saturateRoundInt32 } from '../util.ts';
import { type SongDocument, fail } from './document.ts';
import { existingSample, sampleRate, waveform } from './sampleedit.ts';
import { type FileProvider, readSFZ } from './sfz.ts';
import { cloneInstrument, copySample, stopNotes } from './undo.ts';

export type { FileProvider } from './sfz.ts';

const { MOD_TYPE_IT: IT, MOD_TYPE_XM: XM, MOD_TYPE_S3M: S3M, MOD_TYPE_MPT: MPT } = D;

export interface SampleFileOptions {
	/** Character set of the names; it should be that of the module (SoundFile.charset). */
	charset?: Charset;
	/** Uses the whole range of 16 bits for samples with a higher bit depth. */
	normalize?: boolean;
	/** Loads the files that an SFZ instrument refers to. Without it, only its synthetic samples are available. */
	loadFile?: FileProvider;
}

// ---------------------------------------------------------------- Instruments

/** Creates a module that only contains one instrument with its samples. */
function createContainer(type: number, ins: ModInstrument | null, samples: readonly ModSample[], charset: Charset): SoundFile {
	const snd = new SoundFile(type, 4);
	snd.charset = charset;
	snd.setNumSamples(samples.length);
	samples.forEach((smp, i) => { snd.Samples[i + 1] = smp; });
	if(ins) {
		snd.m_nInstruments = 1;
		snd.Instruments[1] = ins;
	}
	return snd;
}

const XI_SIZE = 298, XM_SAMPLE_SIZE = 40;

/** FastTracker 2 instrument. The data has the same structure as in a module. */
function readXI(data: Uint8Array): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(XI_SIZE) || !file.magic('Extended Instrument: ')) return null;
	const name = file.bytes(22);
	if(file.u8() !== 0x1A) return null;
	file.skip(20);
	if(file.u16() !== 0x0102) return null;
	const instrument = file.bytes(230), numSamples = file.u16();
	const f = new Writer();
	f.str('Extended Module: ');
	f.zeros(20);
	f.u8(0x1A);
	f.field('XI', 20, ' ');
	f.u16(0x0104);
	f.u32(20);
	for(const v of [0, 0, 1, 0, 1, 1, 6, 125]) f.u16(v);
	f.u32(263);
	f.write(name);
	f.u8(0);
	f.u16(numSamples);
	f.u32(XM_SAMPLE_SIZE);
	f.write(instrument);
	f.write(data.subarray(XI_SIZE));
	const snd = loadXM(f.bytes(), (type, numChannels) => new SoundFile(type, numChannels));
	for(const smp of snd?.Samples ?? []) smp.filename = smp.name;
	return snd;
}

const ITS_SIZE = 80;

/** Impulse Tracker instrument */
function readITI(data: Uint8Array): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(554) || !file.magic('IMPI')) return null;
	file.seek(30);
	const numSamplesInHeader = file.u8();
	file.seek(0);
	const ins = new ModInstrument();
	readInstrument(file, ins, IT);
	// Old versions of Schism Tracker do not write the number of samples.
	const numSamples = Math.max(numSamplesInHeader, ...ins.Keyboard.subarray(0, 120)), start = file.position, samples: ModSample[] = [];
	let end = start;
	for(let i = 0; i < numSamples; i++) {
		if(!file.seek(start + i * ITS_SIZE) || !file.canRead(ITS_SIZE) || !file.magic('IMPS')) {
			samples.push(new ModSample(IT));
			continue;
		}
		file.skipBack(4);
		const smp = new ModSample(IT), info = readSampleHeader(file, smp, 0x0214);
		end = Math.max(end, file.position);
		file.seek(info.offset);
		if(smp.uFlags & D.CHN_ADLIB) smp.SetAdlib(true, file.exact(12));
		else if(!(smp.uFlags & D.SMP_KEEPONDISK)) readSample(smp, file, info.format);
		end = Math.max(end, file.position);
		samples.push(smp);
	}
	const snd = createContainer(IT, ins, samples, 'cp437');
	// The extended properties follow after the last sample.
	if(file.seek(end)) loadExtendedInstrumentProperties(snd, file);
	return snd;
}

const patchNote = (freq: number): number => Math.log2(freq / 2044) * 12;

/** Gravis UltraSound patch */
function readPAT(data: Uint8Array): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(129 + 63 + 47) || !file.magic('GF1PATCH')) return null;
	const version = file.str(4), id = file.str(10);
	if((version !== '110\0' && version !== '100\0') || id !== 'ID#000002\0') return null;
	file.skip(60);
	const numInstruments = file.u8();
	file.skip(2);
	const numPatchSamples = file.u16();
	file.seek(129 + 2);
	const name = nullTerminated(file.str(16));
	file.seek(129 + 63 + 6);
	const numSamples = file.u8();
	file.skip(40);
	if(!numInstruments || !numPatchSamples || !numSamples) return null;

	const ins = new ModInstrument(), samples: ModSample[] = [];
	ins.NoteMap.fill(0);
	ins.name = name;
	ins.nFadeOut = 2048;
	ins.nNNA = D.NewNoteAction.NoteOff;
	ins.nDNA = D.DuplicateNoteAction.NoteFade;
	let minNote = 0xFF, minSample = 1;
	for(let index = 1; index <= numSamples && file.canRead(96); index++) {
		const smp = new ModSample();
		smp.name = nullTerminated(file.str(7));
		file.skip(1);
		smp.nLength = file.u32();
		smp.nLoopStart = file.u32();
		smp.nLoopEnd = file.u32();
		smp.nC5Speed = file.u16();
		const lowFreq = file.u32(), highFreq = file.u32(), rootFreq = file.u32();
		file.skip(2);
		const pan = Math.trunc((file.u8() * 256 + 8) / 15);
		smp.nPan = pan > 256 ? 128 : pan;
		smp.setFlag(D.CHN_PANNING, pan <= 256);
		file.skip(15);
		smp.nVibSweep = file.u8();
		smp.nVibRate = file.u8() >> 2;
		smp.nVibDepth = file.u8();
		const flags = file.u8();
		file.skip(2);
		const scaleFactor = file.u16();
		file.skip(36);
		if(scaleFactor && rootFreq) smp.Transpose((84 - patchNote(rootFreq)) / 12);
		smp.setFlag(D.CHN_LOOP, (flags & 4) !== 0);
		smp.setFlag(D.CHN_PINGPONGLOOP, (flags & 8) !== 0);
		smp.setFlag(D.CHN_REVERSE, (flags & 16) !== 0);
		if(flags & 1) for(const key of ['nLength', 'nLoopStart', 'nLoopEnd'] as const) smp[key] >>>= 1;
		readSample(smp, file, { bits: flags & 1 ? 16 : 8, stereo: false, encoding: flags & 2 ? 'unsigned' : 'signed' });
		samples.push(smp);

		const note = (freq: number, fallback: number): number => (freq > 100 ? saturateRoundInt32(patchNote(freq)) : fallback);
		const usesAll = !scaleFactor && numSamples === 1, low = usesAll ? 0 : note(lowFreq, 0), high = usesAll ? D.NOTE_MAX : note(highFreq, D.NOTE_MAX), root = note(rootFreq, -1);
		for(let k = 0; k < D.NOTE_MAX; k++) {
			if(k !== root && (ins.Keyboard[k] || k < low || k > high)) continue;
			if(!scaleFactor) ins.NoteMap[k] = D.NOTE_MIDDLEC;
			ins.Keyboard[k] = index;
			if(k < minNote) {
				minNote = k;
				minSample = index;
			}
		}
	}
	if(!samples.length) return null;
	// Fill the gaps
	for(let k = 0; k < D.NOTE_MAX; k++) {
		ins.NoteMap[k] ||= k + D.NOTE_MIN;
		if(ins.Keyboard[k]) minSample = ins.Keyboard[k];
		else ins.Keyboard[k] = minSample;
	}
	return createContainer(IT, ins, samples, 'cp437');
}

/**
 * Reads an instrument in the XI, ITI, PAT or SFZ format, or a sample in any format, which becomes an instrument.
 * Returns a module that contains only this instrument with the number 1, or null if the format is unknown.
 */
export function readInstrumentFile(data: Uint8Array, options: SampleFileOptions = {}): SoundFile | null {
	const snd = readXI(data) ?? readITI(data) ?? readPAT(data);
	if(snd) return snd;
	const { charset = 'windows-1252', normalize = false } = options;
	const smp = readSampleFromFile(data, charset, normalize);
	if(smp) {
		const ins = new ModInstrument(1);
		ins.name = smp.name;
		return createContainer(sampleType(data), ins, [smp], charset);
	}
	const sfz = readSFZ(data, path => {
		const file = options.loadFile?.(path);
		if(!file) return null;
		const sample = readSampleFromFile(file, charset, normalize);
		return sample && { sample, data: file };
	}, path => options.loadFile?.(path) ?? null, charset);
	return sfz && createContainer(MPT, sfz.instrument, sfz.samples, charset);
}

/** S3I and SBI files have the properties of S3M samples. */
const sampleType = (data: Uint8Array): number => {
	const magic = (pos: number, length: number): string => String.fromCharCode(...data.subarray(pos, pos + length));
	return /^SCR[SI]$/.test(magic(76, 4)) || /^SBI[\x1A\x1D]$/.test(magic(0, 4)) ? S3M : IT;
};

/** Reads a sample in any format, or one of an instrument, preferably that of the middle C. The result is a module that contains only this sample with the number 1. */
export function readSampleFile(data: Uint8Array, { charset = 'windows-1252', normalize = false }: SampleFileOptions = {}): SoundFile | null {
	const smp = readSampleFromFile(data, charset, normalize);
	if(smp) return createContainer(sampleType(data), null, [smp], charset);
	const patch = readPAT(data);
	if(patch) {
		patch.Samples[1].name = patch.Instruments[1]!.name || patch.Samples[1].name;
		return createContainer(IT, null, [patch.Samples[1]], patch.charset);
	}
	const container = readXI(data) ?? readITI(data);
	if(!container?.m_nSamples) return null;
	const index = container.Instruments[1]!.Keyboard[D.NOTE_MIDDLEC - D.NOTE_MIN], source = container.Samples[index] ?? container.Samples[1];
	return createContainer(container.m_nType, null, [source], container.charset);
}

/** Reads any data as a waveform. `offset` is the number of bytes to skip at the beginning. */
export function readRawSample(data: Uint8Array, format: SampleFormat, { offset = 0, rate = 8363, length }: { offset?: number; rate?: number; length?: number } = {}): SoundFile {
	const smp = new ModSample(), file = new FileReader(data.subarray(offset)), channels = format.stereo ? 2 : 1;
	const available = format.encoding === 'adpcm' ? Math.max(0, file.length - 16) * 2
		: Math.floor(file.length / ((format.encoding === 'ulaw' || format.encoding === 'alaw' ? 1 : format.bits / 8) * channels));
	smp.nLength = Math.min(length ?? available, available, D.MAX_SAMPLE_LENGTH);
	smp.nC5Speed = Math.round(rate);
	if(!smp.nLength) fail('The file is too short.');
	readSample(smp, file, format);
	if(!smp.HasSampleData()) fail('This sample format is not supported.');
	return createContainer(IT, null, [smp], 'windows-1252');
}

// ---------------------------------------------------------------- Import

function convertName(name: string, from: SoundFile, to: SoundFile): string {
	return from.charset === to.charset ? name : encodeText(decodeText(name, from.charset), to.charset);
}

/** Puts a sample from another module into an existing slot (CSoundFile::ReadSampleFromSong). */
export function importSample(doc: SongDocument, index: number, source: SoundFile, sourceIndex = 1): void {
	const { snd } = doc, target = existingSample(doc, index), smp = source.Samples[sourceIndex];
	if(!smp || sourceIndex < 1 || sourceIndex > source.m_nSamples) fail('The sample does not exist.');
	if(smp.uFlags & D.CHN_ADLIB && !(snd.m_nType & (S3M | MPT))) fail(`The ${doc.formatName} format does not support OPL instruments.`);
	doc.edit('Replace Sample', `sample:${index}`, () => {
		stopNotes(snd, target);
		copySample(target, smp);
		target.name = convertName(smp.name, source, snd);
		target.filename = convertName(smp.filename, source, snd);
		convertSample(target, source.m_nType, snd.m_nType);
		// XM samples always have a panning position, but a single one does not need it.
		if(source.m_nType === XM && snd.m_nType !== XM && source.m_nSamples === 1) target.setFlag(D.CHN_PANNING, false);
	});
}

/**
 * Copies an instrument with its samples from another module (CSoundFile::ReadInstrumentFromSong). Returns its index.
 * `index` 0 adds a new instrument. Otherwise, the instrument and the samples that only it uses are replaced.
 */
export function importInstrument(doc: SongDocument, index: number, source: SoundFile, sourceIndex = 1): number {
	const { snd } = doc, from = source.Instruments[sourceIndex] ?? fail('The instrument does not exist.');
	return doc.edit('Replace Instrument', ['instrument:*', 'instrument:count', 'sample:*', 'sample:count', 'song'], () => {
		if(!index) index = doc.insertInstrument({ sample: 0 });
		const old = snd.Instruments[index] ?? fail(`Instrument ${index} does not exist.`);
		const oldSamples = new Set(old.Keyboard.subarray(0, 120));
		for(const [i, ins] of snd.Instruments.entries()) if(ins && i !== index) for(const smp of ins.Keyboard.subarray(0, 120)) oldSamples.delete(smp);
		stopNotes(snd, old);
		for(const smp of oldSamples) {
			if(!smp || smp > snd.m_nSamples) continue;
			stopNotes(snd, snd.Samples[smp]);
			copySample(snd.Samples[smp], new ModSample(snd.m_nType));
		}

		const ins = snd.Instruments[index] = cloneInstrument(from), newIndex = new Map<number, number>([[0, 0]]);
		// The new samples are assigned when all of them have been copied.
		ins.Keyboard.fill(0);
		ins.name = convertName(from.name, source, snd);
		ins.filename = convertName(from.filename, source, snd);
		// The plugin belongs to the other module.
		ins.nMixPlug = 0;
		for(const smp of from.Keyboard) {
			if(newIndex.has(smp) || smp > source.m_nSamples || (source.Samples[smp].uFlags & D.CHN_ADLIB && !(snd.m_nType & (S3M | MPT)))) continue;
			const slot = doc.nextFreeSample();
			if(slot > snd.m_nSamples) snd.setNumSamples(slot);
			importSample(doc, slot, source, smp);
			// Empty slots would be found again.
			if(!snd.Samples[slot].HasSampleData() && !snd.Samples[slot].name) snd.Samples[slot].name = 'untitled';
			newIndex.set(smp, slot);
		}
		from.Keyboard.forEach((smp, key) => { ins.Keyboard[key] = newIndex.get(smp) ?? 0; });
		if(snd.m_nType === XM && source.m_nType !== XM) {
			// The format has no note map, but samples can be transposed instead if the difference is the same for all keys.
			for(const [old, slot] of newIndex) {
				const offsets = new Set<number>();
				from.Keyboard.subarray(0, 120).forEach((smp, key) => { if(slot && smp === old) offsets.add(from.NoteMap[key] - D.NOTE_MIN - key); });
				const smp = snd.Samples[slot], [offset] = offsets;
				if(offsets.size === 1) smp.RelativeTone = Math.min(Math.max(smp.RelativeTone + offset, -128), 127);
			}
		}
		convertInstrument(ins, source.m_nType, snd.m_nType);
		ins.sanitize(snd.m_nType);
		if(ins.pTuning && !snd.m_tunings.tunings.includes(ins.pTuning)) snd.m_tunings.tunings.push(ins.pTuning);
		return index;
	});
}

// ---------------------------------------------------------------- Export

const u32be = (f: Writer, v: number): void => f.write([v >>> 24, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
/** Writes a chunk whose size is a multiple of two. */
function chunk(f: Writer, id: string, content: Uint8Array | string, bigEndian = false): void {
	f.str(id);
	if(bigEndian) u32be(f, content.length);
	else f.u32(content.length);
	if(typeof content === 'string') f.str(content);
	else f.write(content);
	if(content.length % 2) f.u8(0);
}
function build(fn: (f: Writer) => void): Uint8Array {
	const f = new Writer();
	fn(f);
	return f.bytes();
}

/** Waveform with interleaved channels */
function interleaved(smp: ModSample, unsigned8Bit: boolean): Uint8Array {
	const data = waveform(smp);
	if(data instanceof Int8Array) return Uint8Array.from(data, unsigned8Bit ? v => v + 128 : v => v);
	const out = new DataView(new ArrayBuffer(data.byteLength));
	data.forEach((v, i) => out.setInt16(i * 2, v, true));
	return new Uint8Array(out.buffer);
}

const WAV_PANNING = 0x20, UTF8_CODE_PAGE = 65001;

/** WAV file with loops, cue points and the other properties of the sample. */
function writeWAV(snd: SoundFile, smp: ModSample): Uint8Array {
	const rate = sampleRate(snd, smp), { numChannels } = smp, bytes = smp.is16Bit ? 2 : 1;
	const has = (flag: number): boolean => (smp.uFlags & flag) !== 0;
	const content = build(f => {
		f.str('WAVE');
		chunk(f, 'fmt ', build(fmt => {
			fmt.u16(1);
			fmt.u16(numChannels);
			fmt.u32(rate);
			fmt.u32(rate * numChannels * bytes);
			fmt.u16(numChannels * bytes);
			fmt.u16(bytes * 8);
		}));
		chunk(f, 'data', interleaved(smp, true));

		const loops: [start: number, end: number, pingpong: boolean][] = [];
		if(has(D.CHN_SUSTAINLOOP)) loops.push([smp.nSustainStart, smp.nSustainEnd, has(D.CHN_PINGPONGSUSTAIN)]);
		if(has(D.CHN_LOOP)) loops.push([smp.nLoopStart, smp.nLoopEnd, has(D.CHN_PINGPONGLOOP)]);
		// With two loops, the first one is the sustain loop.
		else if(loops.length) loops.push([0, 0, false]);
		if(loops.length) {
			chunk(f, 'smpl', build(smpl => {
				for(const v of [0, 0, Math.trunc(1000000000 / rate), D.NOTE_MIDDLEC - D.NOTE_MIN, 0, 0, 0, loops.length, 0]) smpl.u32(v);
				// The end is the last point of the loop.
				for(const [start, end, pingpong] of loops) for(const v of [0, pingpong ? 1 : 0, start, end > start ? end - 1 : start, 0, 0]) smpl.u32(v);
			}));
		}
		chunk(f, 'xtra', build(xtra => {
			xtra.u32(has(D.CHN_PANNING) ? WAV_PANNING : 0);
			for(const v of [smp.nPan, smp.nVolume, smp.nGlobalVol, 0]) xtra.u16(v);
			const invertSweep = snd.m_nType === XM && smp.nVibDepth | smp.nVibRate;
			xtra.write([smp.nVibType, invertSweep ? 255 - smp.nVibSweep : smp.nVibSweep, smp.nVibDepth, smp.nVibRate]);
		}));
		if(hasCustomCuePoints(smp)) {
			const cues = smp.cues.filter(cue => cue < smp.nLength);
			chunk(f, 'cue ', build(cue => {
				cue.u32(cues.length);
				cues.forEach((position, i) => {
					cue.u32(i);
					cue.u32(position);
					cue.str('data');
					cue.u32(0);
					cue.u32(0);
					cue.u32(position);
				});
			}));
		}
		chunk(f, 'CSET', build(cset => {
			cset.u16(UTF8_CODE_PAGE);
			cset.zeros(6);
		}));
		chunk(f, 'LIST', build(list => {
			list.str('INFO');
			chunk(list, 'ISFT', `${SAVE_TRACKER_NAME}\0`);
			const name = encodeText(decodeText(smp.name, snd.charset), 'utf-8');
			if(name) chunk(list, 'INAM', `${name}\0`);
		}));
	});
	return build(f => chunk(f, 'RIFF', content));
}

/** 8SVX or 16SV file. It can have a single loop and a sample rate of up to 65535 Hz. */
function writeIFF(snd: SoundFile, smp: ModSample): Uint8Array {
	const bytes = (smp.is16Bit ? 2 : 1) * smp.numChannels, isStereo = smp.numChannels === 2;
	const [loopStart, loopEnd] = smp.uFlags & D.CHN_LOOP ? [smp.nLoopStart, smp.nLoopEnd] : smp.uFlags & D.CHN_SUSTAINLOOP ? [smp.nSustainStart, smp.nSustainEnd] : [smp.nLength, smp.nLength];
	const content = build(f => {
		f.str(smp.is16Bit ? '16SV' : '8SVX');
		chunk(f, 'VHDR', build(vhdr => {
			u32be(vhdr, loopStart * bytes);
			u32be(vhdr, (loopEnd - loopStart) * bytes);
			u32be(vhdr, 0);
			vhdr.u16be(Math.min(sampleRate(snd, smp), 0xFFFF));
			vhdr.write([1, 0]);
			u32be(vhdr, smp.nVolume * 256);
		}), true);
		if(isStereo) chunk(f, 'CHAN', Uint8Array.of(0, 0, 0, 6), true);
		if(smp.name) chunk(f, 'NAME', encodeText(decodeText(smp.name, snd.charset), 'amiga_no_c1'), true);
		chunk(f, 'ANNO', SAVE_TRACKER_NAME, true);
		const body = build(b => { writeSample(b, smp, { bits: smp.is16Bit ? 16 : 8, stereo: isStereo, encoding: 'signed' }); });
		if(smp.is16Bit) for(let i = 0; i < body.length; i += 2) [body[i], body[i + 1]] = [body[i + 1], body[i]];
		chunk(f, 'BODY', body, true);
	});
	return build(f => chunk(f, 'FORM', content, true));
}

/** Writes an IT sample header with the waveform at `dataOffset`. */
function writeITS(snd: SoundFile, smp: ModSample, compress: boolean, dataOffset = ITS_SIZE): { header: Uint8Array; data: Uint8Array } {
	const compression = compress && !(smp.uFlags & D.CHN_ADLIB) && smp.HasSampleData() ? 215 : 0;
	return {
		header: build(f => writeITSampleHeader(f, snd, converted(snd, smp), dataOffset, compression)),
		data: build(f => { writeSample(f, smp, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: compression ? 'it215' : 'signed' }); }),
	};
}
/** Formats without transpose need the frequency. */
function converted(snd: SoundFile, smp: ModSample): ModSample {
	if(!snd.UseFinetuneAndTranspose()) return smp;
	const copy = copySample(new ModSample(), smp, false);
	copy.nC5Speed = sampleRate(snd, smp);
	return copy;
}

export type SampleFileFormat = 'wav' | 'iff' | 'raw' | 'its' | 's3i';
/** Creates a file with a sample. `compress` only has an effect for ITS files. */
export function exportSample(doc: SongDocument, index: number, format: SampleFileFormat, { compress = false }: { compress?: boolean } = {}): Uint8Array {
	const { snd } = doc, smp = existingSample(doc, index), isOPL = (smp.uFlags & D.CHN_ADLIB) !== 0;
	if(!smp.HasSampleData()) fail('The sample is empty.');
	if(isOPL && format !== 'its' && format !== 's3i') fail('OPL instruments can only be saved as S3I or ITS files.');
	switch(format) {
	case 'wav': return writeWAV(snd, smp);
	case 'iff': return writeIFF(snd, smp);
	case 'raw': return interleaved(smp, false);
	case 'its': {
		const { header, data } = writeITS(snd, smp, compress);
		return build(f => {
			f.write(header);
			f.write(data);
		});
	}
	case 's3i': return build(f => {
		f.write(s3mSampleHeader(converted(snd, smp), isOPL ? 0 : 80));
		if(!isOPL) writeSample(f, smp, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: 'unsigned' });
	});
	}
}

export type InstrumentFileFormat = 'xi' | 'iti';
/** Creates a file with an instrument and its samples. XI files cannot contain pitch envelopes and other features that the XM format does not have. */
export function exportInstrument(doc: SongDocument, index: number, format: InstrumentFileFormat, { compress = false }: { compress?: boolean } = {}): Uint8Array {
	const { snd } = doc, ins = snd.Instruments[index] ?? fail(`Instrument ${index} does not exist.`);
	/** Module without the other instruments */
	const single = (copy: ModInstrument): SoundFile => Object.create(snd, { m_nInstruments: { value: 1 }, Instruments: { value: [null, copy] } }) as SoundFile;
	return build(f => {
		if(format === 'xi') {
			const samples = sampleList(ins, 32).filter(smp => smp <= snd.m_nSamples);
			f.str('Extended Instrument: ');
			f.field(ins.name, 22, ' ');
			f.u8(0x1A);
			f.field(SAVE_TRACKER_NAME, 20, ' ');
			f.u16(0x0102);
			writeInstrumentData(f, snd, ins, samples, snd.Samples[samples[0]] ?? null);
			f.u16(samples.length);
			for(const smp of samples) writeXMSampleHeader(f, snd, snd.Samples[smp], false);
			for(const i of samples) {
				const smp = snd.Samples[i];
				writeSample(f, smp, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: 'delta' });
			}
			writeInstrumentExtensions(f, single(ins), XM);
			return;
		}
		const samples = [...new Set(ins.Keyboard.subarray(0, 120))].filter(smp => smp && smp <= snd.m_nSamples).slice(0, 255);
		const copy = cloneInstrument(ins);
		copy.Keyboard.forEach((smp, i) => { copy.Keyboard[i] = samples.indexOf(smp) + 1; });
		if(snd.m_nType === XM) convertInstrument(copy, XM, MPT);
		writeInstrument(f, single(copy), copy, false);
		let offset = f.tell() + samples.length * ITS_SIZE;
		const parts = samples.map(i => {
			const part = writeITS(snd, snd.Samples[i], compress, offset);
			offset += part.data.length;
			return part;
		});
		for(const { header } of parts) f.write(header);
		for(const { data } of parts) f.write(data);
		writeInstrumentExtensions(f, single(copy), MPT);
	});
}

/** Whether a file might be an instrument with several samples, to decide between {@link readInstrumentFile} and {@link readSampleFile}. */
export const isInstrumentFile = (data: Uint8Array): boolean => {
	const start = String.fromCharCode(...data.subarray(0, 21));
	return start === 'Extended Instrument: ' || start.startsWith('IMPI') || start.startsWith('GF1PATCH') || /^\s*(\/\/|\/\*|<(region|group|global|control|master)>|#define)/.test(start);
};
