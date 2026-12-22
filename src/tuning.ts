// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/tuning.h, soundlib/tuning.cpp, soundlib/tuningCollection.h and soundlib/tuningCollection.cpp.
// All ratios are single precision numbers, as in upstream.

import { type Charset, decodeText, encodeText } from './charset.ts';
import { type InStream, type OutStream, SsbRead, SsbWrite } from './loaders/ssb.ts';
import { clamp, hex, toInt16 } from './util.ts';

const { fround } = Math;
const powf = (a: number, b: number): number => fround(Math.pow(a, b));

export const TuningType = { General: 0, GroupGeometric: 1, Geometric: 3 } as const;

export const SerializationResult = { Success: 1, NoMagic: 0, Failure: -1 } as const;

export interface NoteRange {
	first: number;
	last: number;
}

const FINESTEPCOUNT_MAX = 0xFFFF;
const NOTE_MIN = -32768;
const NOTE_MAX = 32767;
const DEFAULT_RATIO = 1;
const DEFAULT_FIRST_NOTE = -64;
const DEFAULT_TABLE_SIZE = 128;
const MAX_FINE_TABLE_SIZE = 1000;
const MIN_RATIO = fround(0.02);
const RATIO_EPSILON = fround(1e-15);

const isKnownType = (type: number): boolean =>
	type === TuningType.General || type === TuningType.GroupGeometric || type === TuningType.Geometric;
/** Excludes ratios that would lead to infinite or undefined values. */
const isValidRatio = (ratio: number): boolean => ratio > MIN_RATIO;
const sanitizeGroupRatio = (ratio: number): number => clamp(Math.abs(ratio), RATIO_EPSILON, 1e7);
const saturateNote = (v: number): number => clamp(v, NOTE_MIN, NOTE_MAX);
const wrappingModulo = (x: number, m: number): number => (x >= 0 ? x % m : m - 1 - ((-1 - x) % m));
const wrappingDivide = (x: number, d: number): number => (x >= 0 ? Math.trunc(x / d) : Math.trunc((x + 1) / d) - 1);
const defaultTable = (): Float32Array => new Float32Array(DEFAULT_TABLE_SIZE).fill(1);
const sameNumbers = (a: Float32Array, b: Float32Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** Frequency ratios of notes (relative to middle C, which is note 0) and of the fine steps between them. */
export class Tuning {
	name = '';
	private type: number = TuningType.General;
	private ratios = defaultTable();
	private fineRatios = new Float32Array(0);
	/** Lowest note in the table. */
	private noteMin = DEFAULT_FIRST_NOTE;
	private groupSize = 0;
	private groupRatio = 0;
	private fineSteps = 0;
	private readonly noteNames = new Map<number, string>();

	/** Fine steps between two consecutive notes. n fine steps divide the interval into n + 1 parts. */
	get fineStepCount(): number { return this.fineSteps; }
	GetType(): number { return this.type; }
	/** Number of notes after which the ratios repeat, multiplied by the group ratio; 0 for general tunings. */
	GetGroupSize(): number { return this.groupSize; }
	GetGroupRatio(): number { return this.groupRatio; }
	GetNoteRange(): NoteRange { return { first: this.noteMin, last: toInt16(this.noteMin + this.ratios.length - 1) }; }
	IsValidNote(note: number): boolean { return this.noteMin <= note && note <= toInt16(this.noteMin + this.ratios.length - 1); }

	/** Frequency ratio of a note plus a number of fine steps. */
	GetRatio(note: number, fineSteps = 0): number {
		const count = this.fineSteps;
		if(count === 0 || fineSteps === 0) return this.noteRatio(toInt16(note + fineSteps));
		// Fine step -1 of note x is the last fine step of note x - 1
		note = toInt16(note + wrappingDivide(fineSteps, count + 1));
		const fineStep = wrappingModulo(fineSteps, count + 1);
		if(!this.IsValidNote(note)) return DEFAULT_RATIO;
		const ratio = this.ratios[note - this.noteMin];
		if(fineStep === 0) return ratio;
		let fineRatio: number;
		if(this.type === TuningType.Geometric && this.fineRatios.length > 0) {
			fineRatio = this.fineRatios[fineStep - 1];
		} else if(this.type === TuningType.GroupGeometric && this.fineRatios.length > 0) {
			fineRatio = this.fineRatios[wrappingModulo(note, this.groupSize) * count + fineStep - 1];
		} else {
			fineRatio = powf(fround(this.noteRatio(toInt16(note + 1)) / this.noteRatio(note)), fround(fineStep / (count + 1)));
		}
		return fround(ratio * fineRatio);
	}
	private noteRatio(note: number): number {
		if(!this.IsValidNote(note)) return DEFAULT_RATIO;
		const ratio = this.ratios[note - this.noteMin];
		return ratio <= RATIO_EPSILON ? DEFAULT_RATIO : ratio;
	}

	/** Number of fine steps from one position to another. */
	GetStepDistance(noteFrom: number, stepFrom: number, noteTo: number, stepTo: number): number {
		return (noteTo - noteFrom) * (toInt16(this.fineSteps) + 1) + stepTo - stepFrom;
	}

	SetFineStepCount(count: number): void {
		this.fineSteps = clamp(count, 0, FINESTEPCOUNT_MAX);
		this.updateFineStepTable();
	}
	/** Multiplies all ratios by a number. */
	Multiply(r: number): boolean {
		r = fround(r);
		if(!isValidRatio(r)) return false;
		for(let i = 0; i < this.ratios.length; i++) this.ratios[i] *= r;
		return true;
	}
	/** Changes the ratio of a note, and of the corresponding notes in all other groups. */
	SetRatio(note: number, r: number): boolean {
		if(this.type !== TuningType.GroupGeometric && this.type !== TuningType.General) return false;
		if(!this.ratios.length) {
			this.ratios = defaultTable();
			this.noteMin = DEFAULT_FIRST_NOTE;
		}
		if(!this.IsValidNote(note)) return false;
		const ratio = (this.ratios[note - this.noteMin] = Math.abs(fround(r)));
		if(this.type === TuningType.GroupGeometric) {
			for(let i = 0; i < this.ratios.length; i++) {
				const distance = i + this.noteMin - note;
				if(distance !== 0 && distance % this.groupSize === 0) {
					this.ratios[i] = powf(this.groupRatio, fround(distance / this.groupSize)) * ratio;
				}
			}
			this.updateFineStepTable();
		}
		return true;
	}
	ChangeGroupsize(size: number): boolean {
		if(size < 1) return false;
		if(this.type === TuningType.GroupGeometric) return this.createGroupGeometricFromTable(size, this.groupRatio, 0);
		if(this.type === TuningType.Geometric) return this.createGeometric(size, this.groupRatio, this.GetNoteRange());
		return false;
	}
	ChangeGroupRatio(ratio: number): boolean {
		ratio = fround(ratio);
		if(!isValidRatio(ratio)) return false;
		if(this.type === TuningType.GroupGeometric) return this.createGroupGeometricFromTable(this.groupSize, ratio, 0);
		if(this.type === TuningType.Geometric) return this.createGeometric(this.groupSize, ratio, this.GetNoteRange());
		return false;
	}

	GetNoteName(note: number, addOctave = true): string {
		if(!this.IsValidNote(note)) return '';
		if(this.groupSize < 1) return this.noteNames.get(note) ?? String(note);
		const pos = wrappingModulo(note, this.groupSize);
		let name = this.noteNames.get(pos);
		if(name === undefined) {
			// By default, letters are used if there are enough of them, for example C:5 or R:7
			if(this.groupSize <= 26) {
				name = `${String.fromCharCode(65 + pos)}:`;
			} else {
				name = hex(pos % 16, 1) + hex((pos >> 4) % 16, 1);
				if(pos > 0xFF) name = name.toLowerCase();
			}
		}
		return addOctave ? name + (5 + wrappingDivide(note, this.groupSize)) : name;
	}
	/** Sets the name of a note, or restores the default one if it is empty. */
	SetNoteName(note: number, name: string): void {
		const pos = this.groupSize < 1 ? note : wrappingModulo(note, this.groupSize);
		if(name) this.noteNames.set(pos, name);
		else this.noteNames.delete(pos);
	}

	/** Creates an independent copy. */
	clone(): Tuning {
		return Object.assign(new Tuning(), this, { ratios: this.ratios.slice(), fineRatios: this.fineRatios.slice(), noteNames: new Map(this.noteNames) });
	}
	equals(other: Tuning): boolean {
		return this.type === other.type && this.noteMin === other.noteMin && this.groupSize === other.groupSize
			&& this.groupRatio === other.groupRatio && this.fineSteps === other.fineSteps
			&& sameNumbers(this.ratios, other.ratios) && sameNumbers(this.fineRatios, other.fineRatios)
			&& this.name === other.name && this.noteNames.size === other.noteNames.size
			&& [...this.noteNames].every(([note, name]) => other.noteNames.get(note) === name);
	}

	/** Tuning in which all ratios can be chosen freely. */
	static CreateGeneral(name: string): Tuning {
		const tuning = new Tuning();
		tuning.name = name;
		return tuning;
	}
	/**
	 * Tuning whose ratios repeat after each group, multiplied by the group ratio. The ratios of the group that starts at
	 * note 0 can be given instead of its size.
	 */
	static CreateGroupGeometric(name: string, group: number | ArrayLike<number>, groupRatio: number, fineStepCount: number): Tuning | null {
		const tuning = Tuning.CreateGeneral(name);
		groupRatio = fround(groupRatio);
		if(typeof group === 'number') {
			if(!tuning.createGroupGeometricFromTable(toInt16(group), groupRatio, 0)) return null;
		} else {
			const last = Math.max(DEFAULT_FIRST_NOTE + DEFAULT_TABLE_SIZE - 1, saturateNote(group.length - 1));
			if(!tuning.createGroupGeometric(Float32Array.from(group), groupRatio, { first: -last - 1, last }, 0)) return null;
		}
		tuning.SetFineStepCount(fineStepCount);
		return tuning;
	}
	/** Tuning with equal intervals between all notes. */
	static CreateGeometric(name: string, groupSize: number, groupRatio: number, fineStepCount: number): Tuning | null {
		const tuning = Tuning.CreateGeneral(name);
		if(!tuning.createGeometric(groupSize, fround(groupRatio), tuning.GetNoteRange())) return null;
		tuning.SetFineStepCount(fineStepCount);
		return tuning;
	}

	private createGroupGeometricFromTable(size: number, ratio: number, start: number): boolean {
		const range = this.GetNoteRange();
		if(size < 1 || !isValidRatio(ratio) || start < range.first) return false;
		return this.createGroupGeometric(Float32Array.from({ length: size }, (_, i) => this.noteRatio(start + i)), ratio, range, start);
	}
	private createGroupGeometric(group: Float32Array, groupRatio: number, range: NoteRange, start: number): boolean {
		const { first, last } = range, size = group.length;
		if(first > last || !size) return false;
		if(start < first || last < start || last - start < ((size - 1) & 0xFFFF)) return false;
		if(group.some(v => v < 0) || groupRatio <= 0) return false;
		this.type = TuningType.GroupGeometric;
		this.noteMin = first;
		this.groupSize = Math.min(size, NOTE_MAX);
		this.groupRatio = groupRatio;
		const ratios = new Float32Array(last - first + 1);
		ratios.set(group, start - first);
		for(let i = start - first - 1; i >= 0; i--) ratios[i] = ratios[i + this.groupSize] / groupRatio;
		for(let i = start - first + this.groupSize; i < ratios.length; i++) ratios[i] = groupRatio * ratios[i - this.groupSize];
		this.ratios = ratios;
		this.updateFineStepTable();
		return true;
	}
	private createGeometric(groupSize: number, groupRatio: number, range: NoteRange): boolean {
		const { first, last } = range;
		if(first > last || groupSize < 1 || !isValidRatio(groupRatio) || last - first + 1 > NOTE_MAX) return false;
		this.type = TuningType.Geometric;
		this.noteMin = first;
		this.groupSize = Math.min(groupSize, NOTE_MAX);
		this.groupRatio = groupRatio;
		const stepRatio = powf(groupRatio, fround(1 / this.groupSize));
		this.ratios = Float32Array.from({ length: last - first + 1 }, (_, i) => powf(stepRatio, first + i));
		this.updateFineStepTable();
		return true;
	}

	private updateFineStepTable(): void {
		const count = this.fineSteps, size = this.type === TuningType.Geometric ? 1 : this.groupSize;
		if(count <= 0 || this.type === TuningType.General || size > Math.trunc(MAX_FINE_TABLE_SIZE / count)) {
			// General tunings and very fine steps are calculated on demand
			this.fineRatios = new Float32Array(0);
			return;
		}
		this.fineRatios = new Float32Array(size * count);
		const first = this.noteMin;
		for(let i = 0; i < size; i++) {
			// All intervals of a geometric tuning are the same. Those of others are taken from the group at note 0.
			const note = this.type === TuningType.Geometric ? first : i;
			const step = powf(fround(this.noteRatio(toInt16(note + 1)) / this.noteRatio(note)), fround(1 / (count + 1)));
			for(let j = 1; j <= count; j++) this.fineRatios[i * count + j - 1] = powf(step, j);
		}
	}

	/** Reads a tuning, or returns null if it is invalid. `charset` applies to old files that do not use UTF-8. */
	static CreateDeserialize(stream: InStream, charset: Charset): Tuning | null {
		const tuning = new Tuning();
		return tuning.initDeserialize(stream, charset) ? tuning : null;
	}
	/** Reads a tuning in the format of OpenMPT versions before 1.17.02.49, or returns null if it is not one. */
	static CreateDeserializeOLD(stream: InStream, charset: Charset): Tuning | null {
		const tuning = new Tuning();
		return tuning.initDeserializeOLD(stream, charset) ? tuning : null;
	}

	private initDeserialize(stream: InStream, charset: Charset): boolean {
		if(stream.fail()) return false;
		const ssb = new SsbRead(stream);
		// Tunings are written with a lower version number
		ssb.beginRead('CTB244RTI', (5 << 24) + 4);
		if(ssb.readUint('UTF8', 1, 0)) charset = 'utf-8';
		ssb.readItem('0', s => { this.name = readTuningString(s, charset); });
		ssb.readUint('1', 2, 0xFFFF);
		this.type = ssb.readUint('2', 2, 0);
		ssb.readItem('3', s => {
			const count = Math.min(s.adaptive64(), 256);
			for(let i = 0; i < count; i++) {
				const note = s.i16();
				this.noteNames.set(note, decodeText(readShortString(s), charset));
			}
		});
		this.fineSteps = ssb.readUint('4', 4, this.fineSteps);

		ssb.readItem('RTI0', s => {
			this.ratios = new Float32Array(Math.min(s.adaptive64(), 256));
			for(let i = 0; i < this.ratios.length; i++) this.ratios[i] = s.f32();
		});
		this.noteMin = toInt16(ssb.readUint('RTI1', 2, this.noteMin));
		this.groupSize = toInt16(ssb.readUint('RTI2', 2, this.groupSize));
		this.groupRatio = sanitizeGroupRatio(ssb.readFloat('RTI3', this.groupRatio));
		const tableSize = ssb.readUint('RTI4', 2, 0);

		if(!Number.isFinite(this.groupRatio) || !this.ratios.every(Number.isFinite)) return false;
		if(ssb.hasFailed() || this.noteMin < -300 || this.noteMin > 300) return false;
		if(!isKnownType(this.type) || this.groupSize < 0) return false;
		this.fineSteps = clamp(this.fineSteps, 0, FINESTEPCOUNT_MAX);
		if(this.type === TuningType.General) {
			this.updateFineStepTable();
			return true;
		}
		if(tableSize < 1 || tableSize > NOTE_MAX) return false;
		const range = { first: this.noteMin, last: toInt16(this.noteMin + tableSize - 1) };
		return this.type === TuningType.Geometric
			? this.createGeometric(this.groupSize, this.groupRatio, range)
			: this.createGroupGeometric(this.ratios, this.groupRatio, range, this.noteMin);
	}

	private initDeserializeOLD(stream: InStream, charset: Charset): boolean {
		if(!stream.good()) return false;
		const startPos = stream.tell();
		if(stream.str(8) !== 'CTRTI_B.') {
			stream.seek(startPos);
			return false;
		}
		const version = stream.i16();
		if(version !== 2 && version !== 3) return false;
		if(stream.str(8) !== 'CT<sfs>B') return false;
		const version2 = stream.i16();
		if(version2 !== 3 && version2 !== 4) return false;
		const readString = (): string | null => (version2 <= 3 ? stream.sizedStr(4, 0xFFFF) : stream.sizedStr(1));

		const name = readString();
		if(name === null) return false;
		this.name = decodeText(name, charset);
		stream.i16();
		this.type = stream.u16();
		const numNames = version2 <= 3 ? stream.u32() : stream.u16();
		if(numNames > 0xFFFF) return false;
		for(let i = 0; i < numNames; i++) {
			const note = stream.i16(), noteName = readString();
			if(noteName === null) return false;
			this.noteNames.set(note, decodeText(noteName, charset));
		}
		if(stream.str(8) !== 'CT<sfs>E') return false;
		if(!isKnownType(this.type)) return false;

		const ratios = readRatios(stream, version), fineRatios = ratios && readRatios(stream, version);
		if(!ratios || !fineRatios) return false;
		this.ratios = ratios;
		this.fineRatios = fineRatios;
		this.fineSteps = fineRatios.length;
		this.noteMin = stream.i16();
		if(this.noteMin < -200 || this.noteMin > 200) return false;
		this.groupSize = stream.i16();
		if(this.groupSize < 0) return false;
		this.groupRatio = sanitizeGroupRatio(stream.f32());
		if(!Number.isFinite(this.groupRatio)) return false;
		if(stream.str(8) !== 'CTRTI_E.') return false;

		if(ratios.length > NOTE_MAX) return false;
		if(this.type !== TuningType.General && (this.groupSize <= 0 || ratios.length < this.groupSize)) return false;

		// The number of fine steps was counted differently
		this.fineSteps = clamp(this.fineSteps - 1, 0, FINESTEPCOUNT_MAX);
		this.updateFineStepTable();

		if(this.type === TuningType.Geometric) {
			// The ratio of note 0 could differ from 1 in old geometric tunings, so they are converted
			const range = this.GetNoteRange(), base = clamp(0, range.first, range.last);
			if(this.IsValidNote(base) && this.IsValidNote(saturateNote(base + this.groupSize - 1))) {
				const group = Float32Array.from({ length: this.groupSize }, (_, i) => this.noteRatio(base + i));
				this.createGroupGeometric(group, this.groupRatio, range, base);
			}
		}
		return true;
	}

	Serialize(stream: OutStream): number {
		const { type, ratios } = this;
		const writeRatios = (maxCount: number): void => ssb.writeItem('RTI0', s => {
			const count = Math.min(ratios.length, maxCount);
			s.adaptive64(count);
			for(let i = 0; i < count; i++) s.f32(ratios[i]);
		});
		const ssb = new SsbWrite(stream);
		ssb.beginWrite('CTB244RTI', (4 << 24) + 4);
		ssb.writeUint('UTF8', 1, 1);
		if(this.name) ssb.writeItem('0', s => writeTuningString(s, this.name));
		ssb.writeUint('1', 0xFFFF, 2);
		ssb.writeUint('2', type, 2);
		if(this.noteNames.size > 0) {
			ssb.writeItem('3', s => {
				s.adaptive64(this.noteNames.size);
				for(const [note, name] of [...this.noteNames].sort((a, b) => a[0] - b[0])) {
					s.uint(note, 2);
					s.sizedStr(encodeText(name, 'utf-8'), 1);
				}
			});
		}
		if(this.fineSteps > 0) ssb.writeUint('4', this.fineSteps, 4);
		if(this.groupRatio > 0) ssb.writeFloat('RTI3', this.groupRatio);
		if(type === TuningType.GroupGeometric) writeRatios(this.groupSize);
		if(type === TuningType.General) writeRatios(0xFFFF >> 2);
		if(type === TuningType.Geometric) ssb.writeUint('RTI2', this.groupSize, 2);
		if(type !== TuningType.General) ssb.writeUint('RTI4', ratios.length, 2);
		ssb.writeUint('RTI1', this.noteMin, 2);
		ssb.finishWrite();
		return ssb.hasFailed() ? SerializationResult.Failure : SerializationResult.Success;
	}
}

/** The only built-in tuning: regular tuning with twelve notes per octave (CSoundFile::CreateTuning12TET). */
export function createTuning12TET(name: string): Tuning {
	const tuning = Tuning.CreateGeometric(name, 12, 2, 15)!;
	['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'].forEach((n, i) => tuning.SetNoteName(i, n));
	return tuning;
}

function readTuningString(stream: InStream, charset: Charset): string {
	const s = stream.str(Math.min(stream.adaptive64(), 255)), end = s.indexOf('\0');
	return decodeText(end < 0 ? s : s.slice(0, end), charset);
}
function writeTuningString(stream: OutStream, s: string): void {
	const bytes = encodeText(s, 'utf-8');
	stream.adaptive64(bytes.length);
	stream.str(bytes);
}
/** Byte string with a length of one byte. If it is truncated, the part that exists is returned. */
function readShortString(stream: InStream): string {
	const count = stream.u8();
	let s = '';
	for(let i = 0; i < count && !stream.fail(); i++) {
		const c = stream.u8();
		if(!stream.fail()) s += String.fromCharCode(c);
	}
	return s;
}
/** List of ratios in the old format, or null if it is invalid. */
function readRatios(stream: InStream, version: number): Float32Array<ArrayBuffer> | null {
	if(!stream.good()) return null;
	const count = version <= 2 ? stream.u32() : stream.u16();
	if(count > 0xFFFF) return null;
	const v = new Float32Array(count);
	for(let i = 0; i < count; i++) v[i] = stream.f32();
	return stream.good() && v.every(Number.isFinite) ? v : null;
}

export class TuningCollection {
	static readonly MaxTuningCount = 255 + 255 + 2;
	readonly tunings: Tuning[] = [];

	/** Finds a tuning by its name. */
	GetTuning(name: string): Tuning | null { return this.tunings.find(t => t.name === name) ?? null; }
	FindIdenticalTuning(tuning: Tuning): Tuning | null { return this.tunings.find(t => t.equals(tuning)) ?? null; }
	/** Returns the tuning, or null if there is none or there are too many. */
	AddTuning(tuning: Tuning | null): Tuning | null {
		if(!tuning || this.tunings.length >= TuningCollection.MaxTuningCount) return null;
		this.tunings.push(tuning);
		return tuning;
	}
	/** Reads a tuning in the old or new format and adds it. */
	private readTuning(stream: InStream, charset: Charset): Tuning | null {
		if(this.tunings.length >= TuningCollection.MaxTuningCount || !stream.good()) return null;
		return this.AddTuning(Tuning.CreateDeserializeOLD(stream, charset) ?? Tuning.CreateDeserialize(stream, charset));
	}
	Remove(tuning: Tuning): boolean {
		const i = this.tunings.indexOf(tuning);
		if(i < 0) return false;
		this.tunings.splice(i, 1);
		return true;
	}

	Serialize(stream: OutStream, name: string): number {
		const ssb = new SsbWrite(stream);
		ssb.beginWrite('TC', 3);
		ssb.writeUint('UTF8', 1, 1);
		ssb.writeItem('0', s => writeTuningString(s, name));
		ssb.writeUint('1', 0xFFFF, 2);
		for(const tuning of this.tunings) ssb.writeItem('2', s => { tuning.Serialize(s); });
		ssb.finishWrite();
		return ssb.hasFailed() ? SerializationResult.Failure : SerializationResult.Success;
	}

	/** Adds all tunings from a file. Returns one of {@link SerializationResult} and the name of the collection. */
	Deserialize(stream: InStream, charset: Charset): { result: number; name: string } {
		const start = stream.tell();
		const old = this.deserializeOLD(stream, charset);
		if(old.result !== SerializationResult.NoMagic) return old;
		stream.clear();
		stream.seek(start);
		const ssb = new SsbRead(stream);
		let name = '';
		ssb.beginRead('TC', 3);
		if(ssb.readUint('UTF8', 1, 0)) charset = 'utf-8';
		for(const entry of ssb.allEntries()) {
			if(entry.id === '0') ssb.readEntry(entry, s => { name = readTuningString(s, charset); });
			else if(entry.id === '2') ssb.readEntry(entry, s => { this.readTuning(s, charset); });
		}
		return { result: ssb.hasFailed() ? SerializationResult.Failure : SerializationResult.Success, name };
	}
	private deserializeOLD(stream: InStream, charset: Charset): { result: number; name: string } {
		const failure = { result: SerializationResult.Failure, name: '' };
		if(stream.str(4) !== 'HSCT') return { result: SerializationResult.NoMagic, name: '' };
		const version = stream.u32();
		if(version > 2 || version < 1) return failure;
		const name = version < 2 ? stream.sizedStr(4, 256) : stream.sizedStr(1);
		if(name === null) return failure;
		stream.i16();
		const count = stream.u32();
		if(count > 50) return failure;
		for(let i = 0; i < count; i++) {
			if(!this.readTuning(stream, charset)) return failure;
		}
		if(stream.str(4) !== 'FSCT') return failure;
		return { result: SerializationResult.Success, name: decodeText(name, charset) };
	}
}
