// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the OpenMPT extensions of MPTM files: CSoundFile::LoadMPTMProperties and its counterpart for saving
// in soundlib/Load_it.cpp, and the serialization parts of soundlib/ModSequence.cpp, soundlib/patternContainer.cpp,
// soundlib/pattern.cpp and TempoSwing in soundlib/Sndfile.cpp.

import { decodeText, encodeText, type Charset } from '../charset.ts';
import * as D from '../defs.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import { ModSequence } from '../sequence.ts';
import type { SoundFileBase } from '../soundfile.ts';
import { createTuning12TET, SerializationResult, type Tuning } from '../tuning.ts';
import { clamp, muldivr } from '../util.ts';
import { InStream, intId, OutStream, SsbRead, SsbWrite } from './ssb.ts';

/** OpenMPT version that upstream's files are written with, 1.32.13.00. */
export const MPTM_WRITE_VERSION = 0x01321300;
const MAX_ORDERS_MPTM = 4000;
const MAX_PATTERNS_MPTM = 4000;

const ID_SEQUENCES = 'mptSeqC';
const ID_SEQUENCE = 'mptSeq';
const ID_PATTERNS = 'mptPc';
const ID_PATTERN = 'mptP';
const ORIGINAL_TUNING = '->MPT_ORIGINAL_IT<-';

/** Pattern with its own tempo swing, in units of 1 / 2^24 per row; empty if the pattern does not have one. */

// Tempo swing

const SWING_UNITY = 1 << 24;

/** Makes the coefficients add up to exactly the regular tempo. */
export function normalizeTempoSwing(swing: number[]): void {
	if(!swing.length) return;
	let sum = 0;
	for(let i = 0; i < swing.length; i++) sum += swing[i] = clamp(swing[i], SWING_UNITY / 4, SWING_UNITY * 4);
	sum = Math.floor(sum / swing.length);
	let remain = SWING_UNITY * swing.length;
	for(let i = 0; i < swing.length; i++) {
		swing[i] = muldivr(swing[i], SWING_UNITY, sum);
		remain -= swing[i];
	}
	swing[0] = (swing[0] + remain) >>> 0;
}
export function writeTempoSwing(stream: OutStream, swing: readonly number[]): void {
	stream.u16(swing.length);
	for(const v of swing) stream.u32(v);
}
export function readTempoSwing(stream: InStream): number[] {
	const swing = Array.from({ length: stream.u16() }, () => stream.u32());
	normalizeTempoSwing(swing);
	return swing;
}

// Order lists

function writeModSequenceOld(stream: OutStream, order: ModSequence): void {
	stream.u16(order.length);
	for(const pat of order.orders) stream.u16(pat);
}
function readModSequenceOld(stream: InStream, order: ModSequence): void {
	const size = Math.min(stream.u16(), MAX_ORDERS_MPTM);
	order.orders.length = 0;
	for(let i = 0; i < size; i++) order.orders.push(stream.u16());
}

export function writeModSequence(stream: OutStream, order: ModSequence): void {
	const ssb = new SsbWrite(stream), length = order.lengthTailTrimmed();
	ssb.beginWrite(ID_SEQUENCE, MPTM_WRITE_VERSION);
	ssb.writeUint('u', 1, 1);
	ssb.writeString('n', encodeText(order.name, 'utf-8'));
	ssb.writeUint('l', length, 2);
	ssb.writeItem('a', s => {
		for(let i = 0; i < length; i++) s.u16(order.orders[i]);
	});
	if(order.restartPos > 0) ssb.writeUint('r', order.restartPos, 2);
	ssb.writeUint('t', order.defaultTempo, 4);
	ssb.writeUint('s', order.defaultSpeed, 4);
	ssb.finishWrite();
}
export function readModSequence(stream: InStream, order: ModSequence, charset: Charset): void {
	const ssb = new SsbRead(stream);
	ssb.beginRead(ID_SEQUENCE, MPTM_WRITE_VERSION);
	if(ssb.hasFailed()) return;
	const isUTF8 = ssb.readUint('u', 1, 0) !== 0;
	order.name = decodeText(ssb.readString('n', ''), isUTF8 ? 'utf-8' : charset);
	const length = Math.min(ssb.readUint('l', 2, 0), MAX_ORDERS_MPTM);
	ssb.readItem('a', s => {
		order.orders.length = 0;
		for(let i = 0; i < length; i++) order.orders.push(s.u16());
	});
	const restartPos = ssb.readUint('r', 2, D.ORDERINDEX_INVALID);
	if(restartPos < length) order.restartPos = restartPos;
	const tempo = ssb.readUint('t', 4, 0);
	if(tempo > 0) order.setDefaultTempo(tempo);
	const speed = ssb.readUint('s', 4, 0);
	if(speed > 0) order.setDefaultSpeed(speed);
}

type SequenceOwner = Pick<SoundFileBase, 'Sequences' | 'currentSequence'>;

export function writeModSequences(stream: OutStream, snd: SequenceOwner): void {
	const ssb = new SsbWrite(stream);
	ssb.beginWrite(ID_SEQUENCES, MPTM_WRITE_VERSION);
	ssb.writeUint('n', snd.Sequences.length, 1);
	ssb.writeUint('c', snd.currentSequence, 1);
	snd.Sequences.forEach((order, i) => ssb.writeItem(intId(i, 1), s => writeModSequence(s, order)));
	ssb.finishWrite();
}
export function readModSequences(stream: InStream, snd: SequenceOwner, charset: Charset): void {
	const ssb = new SsbRead(stream), { Sequences } = snd;
	ssb.beginRead(ID_SEQUENCES, MPTM_WRITE_VERSION);
	if(ssb.hasFailed()) return;
	const count = Math.min(ssb.readUint('n', 1, 0), D.MAX_SEQUENCES);
	if(!count) return;
	const current = ssb.readUint('c', 1, 0);
	while(Sequences.length < count) Sequences.push(new ModSequence());

	// There used to be only one restart position, tempo and speed for all sequences
	const { restartPos, defaultTempo, defaultSpeed } = Sequences[0];
	for(let i = 0; i < count; i++) {
		const order = Sequences[i];
		order.restartPos = restartPos;
		order.setDefaultTempo(defaultTempo);
		order.setDefaultSpeed(defaultSpeed);
		ssb.readItem(intId(i, 1), s => readModSequence(s, order, charset));
	}
	snd.currentSequence = current < Sequences.length ? current : 0;
}

// Patterns. Only plugin control notes are stored here, everything else is in the patterns of the IT format.

const FIELDS = ['note', 'instr', 'volcmd', 'vol', 'command', 'param'] as const;
const EXTRA_DATA = 1 << 6;

const isPcNote = (m: ModCommand): boolean => m.note === D.NOTE_PC || m.note === D.NOTE_PCS;

/** Whether any pattern has data that the IT format cannot store. */
export function needsPatternExtension(patterns: readonly (Pattern | null)[]): boolean {
	const m = new ModCommand();
	return patterns.some(pat => {
		if(!pat) return false;
		if(pat.rowsPerBeat > 0) return true;
		for(let row = 0; row < pat.numRows; row++) {
			for(let chn = 0; chn < pat.numChannels; chn++) {
				if(isPcNote(pat.get(row, chn, m))) return true;
			}
		}
		return false;
	});
}

function writePatternData(stream: OutStream, pat: Pattern): void {
	const last = Array.from({ length: pat.numChannels }, () => new ModCommand());
	const m = new ModCommand();
	for(let row = 0; row < pat.numRows; row++) {
		for(let chn = 0; chn < pat.numChannels; chn++) {
			if(!isPcNote(pat.get(row, chn, m))) continue;
			const prev = last[chn];
			let mask = 0;
			FIELDS.forEach((field, i) => { if(m[field] !== prev[field]) mask |= 1 << i; });
			stream.u8(((chn + 1) & 0xFF) | (mask ? 0x80 : 0));
			if(!mask) continue;
			stream.u8(mask);
			FIELDS.forEach((field, i) => { if(mask & (1 << i)) stream.u8(m[field]); });
			prev.assign(m);
		}
		stream.u8(0);
	}
}
function readPatternData(stream: InStream, pat: Pattern): void {
	const last = Array.from({ length: pat.numChannels }, () => new ModCommand());
	const empty = new ModCommand();
	let row = 0;
	while(row < pat.numRows && stream.good()) {
		const t = stream.u8();
		if(t === 0) {
			row++;
			continue;
		}
		const chn = Math.max((t & 0x7F) - 1, 0);
		const mask = t & 0x80 ? stream.u8() : 0;
		const m = chn < pat.numChannels ? last[chn] : null;
		FIELDS.forEach((field, i) => {
			if(!(mask & (1 << i))) return;
			const v = stream.u8();
			if(m) m[field] = v;
		});
		if(mask & EXTRA_DATA) stream.ignore(stream.u8());
		if(m) pat.set(row, chn, isPcNote(m) ? m : empty);
	}
}

export function writeModPattern(stream: OutStream, pat: Pattern): void {
	const ssb = new SsbWrite(stream), swing = pat.tempoSwing;
	ssb.beginWrite(ID_PATTERN, MPTM_WRITE_VERSION);
	ssb.writeItem('data', s => writePatternData(s, pat));
	if(pat.rowsPerBeat > 0) {
		ssb.writeUint('RPB.', pat.rowsPerBeat, 4);
		ssb.writeUint('RPM.', pat.rowsPerMeasure, 4);
	}
	if(swing?.length) ssb.writeItem('SWNG', s => writeTempoSwing(s, swing));
	ssb.finishWrite();
}
export function readModPattern(stream: InStream, pat: Pattern): void {
	const ssb = new SsbRead(stream);
	ssb.beginRead(ID_PATTERN, MPTM_WRITE_VERSION);
	if(ssb.hasFailed()) return;
	ssb.readItem('data', s => readPatternData(s, pat));
	const rowsPerBeat = ssb.readUint('RPB.', 4, 0), rowsPerMeasure = ssb.readUint('RPM.', 4, 0);
	if(rowsPerBeat > 0 && rowsPerBeat <= D.MAX_ROWS_PER_BEAT && rowsPerBeat <= rowsPerMeasure && rowsPerMeasure <= D.MAX_ROWS_PER_MEASURE) {
		pat.rowsPerBeat = rowsPerBeat;
		pat.rowsPerMeasure = rowsPerMeasure;
	}
	let swing: number[] = [];
	ssb.readItem('SWNG', s => { swing = readTempoSwing(s); });
	if(swing.length) {
		swing = Array.from({ length: pat.rowsPerBeat }, (_, i) => swing[i] ?? SWING_UNITY);
		// Upstream does this when resizing and again when assigning the swing to the pattern, which is not idempotent
		normalizeTempoSwing(swing);
		normalizeTempoSwing(swing);
	}
	pat.tempoSwing = swing;
}

export function writeModPatterns(stream: OutStream, patterns: readonly (Pattern | null)[]): void {
	const ssb = new SsbWrite(stream);
	let count = 0;
	ssb.beginWrite(ID_PATTERNS, MPTM_WRITE_VERSION);
	patterns.forEach((pat, i) => {
		if(!pat) return;
		ssb.writeItem(intId(i, 2), s => writeModPattern(s, pat));
		count = i + 1;
	});
	ssb.writeUint('num', count, 2);
	ssb.finishWrite();
}
/** The patterns must already exist with their correct size. */
export function readModPatterns(stream: InStream, patterns: readonly (Pattern | null)[]): void {
	const ssb = new SsbRead(stream);
	ssb.beginRead(ID_PATTERNS, MPTM_WRITE_VERSION);
	if(ssb.hasFailed()) return;
	const count = Math.min(ssb.readUint('num', 2, patterns.length), MAX_PATTERNS_MPTM, patterns.length);
	for(let i = 0; i < count; i++) {
		const pat = patterns[i];
		if(pat) ssb.readItem(intId(i, 2), s => readModPattern(s, pat));
	}
}

// Tunings of the instruments

/** Upstream sorts the tunings by their address in memory. Here, they are in the order of the instruments. */
function writeTuningMap(stream: OutStream, snd: SoundFileBase): void {
	if(!snd.m_nInstruments) return;
	const ids = new Map<Tuning | null, number>();
	const tunings = Array.from({ length: snd.m_nInstruments }, (_, i) => snd.Instruments[i + 1]?.pTuning ?? null);
	for(const tuning of tunings) if(!ids.has(tuning)) ids.set(tuning, ids.size);
	stream.u16(ids.size);
	for(const [tuning, id] of [...ids].sort((a, b) => Number(a[0] !== null) - Number(b[0] !== null))) {
		stream.sizedStr(tuning ? encodeText(tuning.name, 'utf-8') : ORIGINAL_TUNING, 1);
		stream.u16(id);
	}
	for(const tuning of tunings) stream.u16(ids.get(tuning)!);
}
/** `old` is the format of files with a version below 0x88C. */
function readTuningMap(stream: InStream, snd: SoundFileBase, charset: Charset, old: boolean): void {
	const names = new Map<number, string>();
	const count = stream.uint(old ? 4 : 2);
	if(count <= 500) {
		for(let i = 0; i < count; i++) {
			const name = stream.sizedStr(old ? 4 : 1, 255);
			if(name === null) break;
			names.set(stream.u16(), decodeText(name, charset));
		}
	}
	for(let i = 1; i <= snd.m_nInstruments; i++) {
		const ins = snd.Instruments[i], name = names.get(stream.u16());
		if(!ins) continue;
		ins.pTuning = null;
		if(name === undefined || name === ORIGINAL_TUNING) continue;
		ins.pTuning = snd.m_tunings.GetTuning(name);
		if(!ins.pTuning && (name === '12TET' || name === '12TET [[fs15 1.17.02.49]]')) {
			// Like in upstream's library build, only the instruments after this one use the built-in tuning.
			snd.m_tunings.AddTuning(createTuning12TET(name));
		}
	}
}

/**
 * Reads the OpenMPT specific data at the end of an MPTM file: tunings, plugin control notes and settings of patterns,
 * and order lists. All other parts must have been loaded before. Returns false if an error occurred, in which case
 * some of the data may have been loaded.
 */
export function loadMPTMProperties(data: Uint8Array, snd: SoundFileBase, cwtv: number, charset: Charset = snd.charset): boolean {
	const stream = new InStream(data);
	if(cwtv < 0x88D) {
		if(snd.m_tunings.Deserialize(stream, charset).result !== SerializationResult.Success) return false;
		readTuningMap(stream, snd, charset, cwtv < 0x88C);
		return true;
	}
	const ssb = new SsbRead(stream);
	ssb.beginRead('mptm', MPTM_WRITE_VERSION);
	const tuningCharset = ssb.readUint('UTF8Tuning', 1, 0) ? 'utf-8' : charset;
	ssb.readItem('0', s => { snd.m_tunings.Deserialize(s, tuningCharset); });
	ssb.readItem('1', s => readTuningMap(s, snd, tuningCharset, false));
	ssb.readItem('2', s => readModSequenceOld(s, snd.Sequences[0]));
	ssb.readItem(ID_PATTERNS, s => readModPatterns(s, snd.Patterns));
	ssb.readItem(ID_SEQUENCES, s => readModSequences(s, snd, charset));
	return !ssb.hasFailed();
}

/** Counterpart of {@link loadMPTMProperties}. The file ends with the position of this data as a 32-bit number. */
export function saveMPTMProperties(snd: SoundFileBase): Uint8Array {
	const stream = new OutStream(), ssb = new SsbWrite(stream);
	const usesTunings = snd.Instruments.some((ins, i) => i <= snd.m_nInstruments && ins !== null && ins.pTuning !== null);
	const hasTunings = snd.m_tunings.tunings.length > 0;
	ssb.beginWrite('mptm', MPTM_WRITE_VERSION);
	if(hasTunings || usesTunings) ssb.writeUint('UTF8Tuning', 1, 1);
	if(hasTunings) ssb.writeItem('0', s => { snd.m_tunings.Serialize(s, 'Tune specific tunings'); });
	if(usesTunings) ssb.writeItem('1', s => writeTuningMap(s, snd));
	if(snd.m_nType === D.MOD_TYPE_MPT && snd.Patterns.some((pat, i) => i >= 0xFD && pat !== null)) {
		ssb.writeItem('2', s => writeModSequenceOld(s, snd.Order));
	}
	if(needsPatternExtension(snd.Patterns)) ssb.writeItem(ID_PATTERNS, s => writeModPatterns(s, snd.Patterns));
	ssb.writeItem(ID_SEQUENCES, s => writeModSequences(s, snd));
	ssb.finishWrite();
	return stream.bytes();
}
