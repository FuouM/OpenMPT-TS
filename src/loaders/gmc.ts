// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_gmc.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { FileReader } from '../util.ts';
import { convertModCommand, decodeMODPatternEntry, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 444, NUM_SAMPLES = 15, MAX_ORDERS = 100;

/** Returns null if the header is invalid. */
function readSampleHeader(file: FileReader): ModSample | null {
	const offset = file.u32be(), length = file.u16be(), zero = file.u8(), volume = file.u8(), address = file.u32be();
	const loopLength = file.u16be(); // Loop start is implicit
	const dataStart = file.u16be(); // Non-zero if sample was shortened in editor (amount of bytes trimmed from sample start)
	if(offset > 0x7FFFFF || offset & 1 || address > 0x7FFFFF || address & 1) return null;
	if(length > 0x7FFF || dataStart > 0x7FFF || dataStart & 1) return null;
	if((loopLength > 2 && loopLength > length) || volume > 64 || zero !== 0) return null;

	const smp = new ModSample(D.MOD_TYPE_MOD);
	smp.nLength = length * 2;
	smp.nVolume = volume * 4;
	if(loopLength > 2) {
		smp.nLoopStart = smp.nLength - loopLength * 2;
		smp.nLoopEnd = smp.nLength;
		smp.uFlags |= D.CHN_LOOP;
	}
	return smp;
}

export function loadGMC(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE)) return null;
	const samples: ModSample[] = [];
	for(let i = 0; i < NUM_SAMPLES; i++) {
		const smp = readSampleHeader(file);
		if(!smp) return null;
		samples.push(smp);
	}
	if(file.u24() !== 0) return null;
	const numOrders = file.u8();
	if(!numOrders || numOrders > MAX_ORDERS) return null;
	const orders = file.array(MAX_ORDERS, 'u16be');
	if(orders.some(offset => offset % 1024)) return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	snd.setNumSamples(NUM_SAMPLES);
	samples.forEach((smp, i) => (snd.Samples[i + 1] = smp));
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 856 * 4;
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_FASTPORTAS | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	setupMODPanning(snd);

	// Note: The Brides of Dracula modules contain a "hidden" pattern past numOrders. This pattern would need to be read in order to align
	// the samples correctly, however this would mean that the file size no longer matches the expected size. Looking at some gameplay footage,
	// the playback is apparently broken ingame as well, and fixing it would break other modules (e.g. Jet Set Willy 2 Title).
	let numPatterns = 0;
	for(const offset of orders.slice(0, numOrders)) {
		const pat = offset / 1024;
		snd.Order.orders.push(pat);
		// Fix for Covert Action theme music (there appears to be a general bug in GMC export when pattern 63 is used)
		if(pat !== 63) numPatterns = Math.max(numPatterns, pat + 1);
	}

	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		for(let i = 0; i < 256; i++) {
			const d = file.exact(4);
			// Probably bad conversion from SoundFX Import? (Stryx title music)
			const noteCut = d[0] === 0xFF && d[1] === 0xFE;
			if(noteCut) d[0] = 0;
			else if(d[0] & 0xF0) return null;
			decodeMODPatternEntry(d, m);

			const param = d[3];
			switch(d[2] & 0x0F) {
			case 0x01: // Portamento up
				convertModCommand(m, 0x01, param);
				m.command = D.CMD_AUTO_PORTAUP;
				break;
			case 0x02: // Portamento down
				convertModCommand(m, 0x02, param);
				m.command = D.CMD_AUTO_PORTADOWN;
				break;
			case 0x03: // Volume
				convertModCommand(m, 0x0C, param & 0x7F);
				break;
			case 0x04: // Pattern break
				if(param > 0x63) return null;
				convertModCommand(m, 0x0D, param);
				break;
			case 0x05: // Position jump
				if(param > numOrders + 1) return null;
				convertModCommand(m, 0x0B, param);
				break;
			case 0x06: // LED filter on
				convertModCommand(m, 0x0E, 0);
				break;
			case 0x07: // LED filter off
				convertModCommand(m, 0x0E, 1);
				break;
			case 0x08: // Set speed
				m.setEffect(D.CMD_SPEED, param);
				break;
			}
			if(noteCut) m.note = D.NOTE_NOTECUT;
			pattern.set(i >> 2, i & 3, m);
		}
	}

	for(const smp of samples) readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });

	snd.formatName = snd.trackerName = 'Game Music Creator';
	snd.formatType = 'GMC';
	snd.charset = 'amiga_no_c1'; // No strings in this format...
	return snd;
}
