// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_pt36.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { loadMOD } from './mod.ts';
import type { ModuleFactory } from './types.ts';

const INFO_SIZE = 64;

/**
 * ProTracker 3.6 version of the MOD format: basically just a normal ProTracker mod with different magic, wrapped in an IFF file.
 * The "PTDT" chunk is passed to the normal MOD loader.
 */
export function loadPT36(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.magic('FORM')) return null;
	file.skip(4);
	if(!file.magic('MODL')) return null;

	let snd: SoundFile | null = null, info: FileReader | null = null, comment: FileReader | null = null, version = '';
	if(!file.canRead(8)) return null;
	for(let first = true; file.canRead(8); first = false) {
		const id = file.str(4);
		// All chunk sizes include the chunk header, and the first one also includes the "MODL" magic
		const size = (file.u32be() - (first ? 12 : 8)) >>> 0;
		const start = file.position;
		const chunk = file.chunk(size);
		if(!chunk.length) break;
		switch(id) {
		case 'VERS':
			chunk.skip(4);
			if(chunk.magic('PT') && size > 6) version = decodeText(nullTerminated(chunk.str(Math.min(size - 6, chunk.bytesLeft))), 'amiga_no_c1');
			break;
		case 'INFO':
			info = chunk.canRead(INFO_SIZE) ? chunk : null;
			break;
		case 'CMNT':
			comment = chunk;
			break;
		case 'PTDT':
			// Some (all?) PT36 files with samples larger than 64k report incorrect chunk sizes (off by 65536 for each large sample).
			// In those broken files, the PTDT chunk is the last chunk in the file anyway, so we just pass the entire chunk plus the
			// maximum possible extra size to the MOD loader. Example: megadream5 by Thunder
			snd ??= loadMOD(file.sub(start, (size + 65536 * 31) >>> 0).data, create);
			break;
		}
	}
	if(!snd) return null;

	const behaviour = snd.m_playBehaviour;
	// Both an info chunk and a module are required
	if(info) {
		const name = nullTerminated(info.str(32));
		info.skip(6);
		const volume = info.u16be(), tempo = info.u16be(), flags = info.u16be();
		const vblank = (flags & 0x100) === 0;
		behaviour[D.kMODVBlankTiming] = +vblank;
		if(volume) snd.m_nSamplePreAmp = Math.min(64, volume);
		if(tempo && !vblank) snd.Order.setDefaultTempoInt(tempo);
		if(name) snd.m_songName = name;
	}
	if(comment) {
		const author = nullTerminated(comment.str(Math.min(32, comment.bytesLeft)));
		if(author !== 'UNNAMED AUTHOR') snd.m_songArtist = decodeText(author, 'amiga_no_c1');
		if(comment.bytesLeft) snd.m_songMessage = readFixedLineMessage(comment, comment.bytesLeft, 40);
	}
	snd.trackerName = `ProTracker ${version || '3.6'}`;
	snd.m_SongFlags |= D.SONG_PT_MODE;
	behaviour[D.kMODIgnorePanning] = behaviour[D.kMODOneShotLoops] = 1;
	behaviour[D.kMODSampleSwap] = 0;
	return snd;
}
