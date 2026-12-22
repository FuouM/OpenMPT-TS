// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/UMXTools.cpp.

import { FileReader } from '../util.ts';

const HEADER_SIZE = 36;

/** Unreal package (UMX / UAX), see https://wiki.beyondunreal.com/Legacy:Package_File_Format */
export class UnrealPackage {
	readonly version: number;
	private readonly file: FileReader;
	private readonly exportCount: number;
	private readonly exportOffset: number;
	private readonly names: string[] = [];
	private readonly classes: number[] = [];

	/** Returns null if this is not a package, or if it does not have the required type in its name table. */
	static open(data: Uint8Array, requiredType: string): UnrealPackage | null {
		const file = new FileReader(data);
		if(!file.canRead(HEADER_SIZE) || !file.magic('\xC1\x83\x2A\x9E')) return null;
		const version = file.u16();
		file.skip(6);
		const [nameCount, nameOffset, exportCount, exportOffset, importCount, importOffset] = file.array(6, 'u32');
		let minSize = 0;
		for(const [count, offset, size] of [[nameCount, nameOffset, 5], [exportCount, exportOffset, 8], [importCount, importOffset, 4]]) {
			if(offset < HEADER_SIZE || !count || count > Math.floor(0xFFFFFFFF / size) || 0xFFFFFFFF - count * size < offset) return null;
			minSize = Math.max(minSize, offset + count * size);
		}
		// This can be a false positive, e.g. Unreal maps will have music and sound in their name table because they usually import such
		// files. However, it spares us from wildly seeking through the file.
		if(!findName(file, version, nameOffset, nameCount, requiredType) || minSize > data.length) return null;
		return new UnrealPackage(file, version, nameCount, nameOffset, exportCount, exportOffset, importCount, importOffset);
	}

	private constructor(file: FileReader, version: number, nameCount: number, nameOffset: number, exportCount: number, exportOffset: number, importCount: number, importOffset: number) {
		this.file = file;
		this.version = version;
		this.exportCount = exportCount;
		this.exportOffset = exportOffset;
		file.seek(nameOffset);
		for(let i = 0; i < nameCount && file.canRead(5); i++) this.names.push(readName(file, version));
		file.seek(importOffset);
		for(let i = 0; i < importCount && file.canRead(4); i++) {
			readIndex(file); // Class package
			readIndex(file); // Class name
			if(version >= 60) file.skip(4); // Package
			else readIndex(file);
			const objName = readIndex(file);
			if(objName >= 0 && objName < this.names.length) this.classes.push(objName);
		}
	}

	/** Contents and names of all objects of the given type. */
	*objects(type: string): Generator<{ data: FileReader, name: string | null }> {
		const { file } = this;
		file.seek(this.exportOffset);
		for(let i = 0; i < this.exportCount && file.canRead(8); i++) {
			const entry = this.readExport(type);
			if(entry) yield entry;
		}
	}

	private readExport(type: string): { data: FileReader, name: string | null } | null {
		const { file, version } = this;
		const objClass = ~readIndex(file);
		if(objClass < 0 || objClass >= this.classes.length) return null;
		readIndex(file); // Object parent
		if(version >= 60) file.skip(4); // Internal package / group of the object
		const objName = readIndex(file);
		file.skip(4); // Object flags
		const size = readIndex(file), offset = readIndex(file);
		if(size <= 0 || offset <= HEADER_SIZE || this.names[this.classes[objClass]] !== type) return null;

		const chunk = file.sub(offset, size);
		if(!chunk.length) return null;
		if(version < 40) chunk.skip(8);
		if(version < 60) chunk.skip(16);
		// Object properties: No known UMX files use them. Only the UAX files in the Unreal 1997/98 beta seem to do, and they still load just fine when ignoring it.
		readIndex(chunk);
		if(version >= 120) { // UT2003
			readIndex(chunk);
			chunk.skip(8);
		} else if(version >= 100) { // America's Army
			chunk.skip(4);
			readIndex(chunk);
			chunk.skip(4);
		} else if(version >= 62) { // Unreal Tournament; Mech8.umx and a few other UT tunes have version 62.
			readIndex(chunk);
			chunk.skip(4);
		} else {
			readIndex(chunk);
		}
		const data = chunk.chunk(readIndex(chunk) >>> 0);
		return data.length ? { data, name: objName > 0 ? this.names[objName] ?? null : null } : null;
	}
}

/** Reads compressed Unreal integers - similar to MIDI integers, but signed values are possible. */
function readIndex(file: FileReader): number {
	let b = file.u8();
	const isSigned = (b & 0x80) !== 0;
	let result = b & 0x3F, shift = 6;
	if(b & 0x40) {
		do {
			b = file.u8();
			result |= (b & 0x7F) << shift;
			shift += 7;
		} while(b & 0x80 && shift < 32);
	}
	return isSigned ? (result < 0 ? -0x80000000 : -result) : result;
}

/** Reads an entry of the name table and converts it to lower case. */
function readName(file: FileReader, version: number): string {
	if(version >= 64 && readIndex(file) <= 0) return ''; // String length
	const name = file.cstr().replace(/[A-Z]/g, c => c.toLowerCase());
	file.skip(4); // Object flags
	return name;
}

function findName(file: FileReader, version: number, offset: number, count: number, name: string): boolean {
	if(!file.seek(offset)) return false;
	for(let i = 0; i < count && file.canRead(5); i++) {
		if(readName(file, version) === name) return true;
	}
	return false;
}
