// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ice.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, spacePadded } from '../util.ts';
import { convertModCommand, INVALID_BYTE_THRESHOLD, readMODPatternEntry, readMODSample, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const TRACKS_OFFSET = 1468, TRACK_SIZE = 64 * 4;

export function loadICE(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.seek(1464) || !file.canRead(4)) return null;
	const magic = file.str(4);
	if(magic !== 'MTN\0' && magic !== 'IT10') return null;

	const snd = create(D.MOD_TYPE_MOD, 4);
	if(magic === 'IT10') {
		snd.formatName = 'Ice Tracker';
		snd.formatType = 'ice';
		snd.trackerName = 'Ice Tracker 1.0 / 1.1';
	} else {
		snd.formatName = 'MnemoTroN SoundTracker';
		snd.formatType = 'st26';
		snd.trackerName = 'SoundTracker 2.6';
	}
	snd.charset = 'amiga_no_c1';

	file.seek(0);
	snd.m_songName = spacePadded(file.str(20));
	snd.setNumSamples(31);
	let invalidBytes = 0;
	for(let i = 1; i <= 31; i++) invalidBytes += readMODSample(file, snd.Samples[i], true).invalidBytes;
	if(invalidBytes > INVALID_BYTE_THRESHOLD) return null;

	const numOrders = file.u8(), numTracks = file.u8();
	const tracks = file.exact(128 * 4);
	if(numOrders > 128 || tracks.some(track => track > numTracks)) return null;

	setupMODPanning(snd);
	snd.m_nMinPeriod = 14 * 4;
	snd.m_nMaxPeriod = 3424 * 4;
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_PT_MODE | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	snd.m_playBehaviour[D.kMODOneShotLoops] = 0;
	snd.m_playBehaviour[D.kMODIgnorePanning] = snd.m_playBehaviour[D.kMODSampleSwap] = 1;

	const m = new ModCommand();
	let speed = 0;
	for(let pat = 0; pat < numOrders; pat++) {
		snd.Order.orders.push(pat);
		const pattern = snd.insertPattern(pat, 64);
		for(let chn = 0; chn < 4; chn++) {
			file.seek(TRACKS_OFFSET + tracks[pat * 4 + chn] * TRACK_SIZE);
			for(let row = 0; row < 64; row++) {
				const [command, param] = readMODPatternEntry(file, m);
				// Exx only sets filter, 5xx to 9xx don't exist in ST2.6
				if((command || param) && !(command === 0x0E && param >= 0x10) && !(command >= 0x05 && command <= 0x09)) convertModCommand(m, command, param);
				pattern.set(row, chn, m);
			}
		}

		// Handle speed command with both nibbles set - this enables auto-swing (alternates between the two nibbles)
		for(let row = 0; row < 64; row++) {
			for(let chn = 0; chn < 4; chn++) {
				pattern.get(row, chn, m);
				if(m.command !== D.CMD_SPEED && m.command !== D.CMD_TEMPO) continue;
				m.command = D.CMD_SPEED;
				if(m.param & 0xF0) {
					const lo = m.param & 0x0F;
					if(lo && m.param >> 4 !== lo) speed = m.param;
					m.param >>= 4;
				}
				pattern.set(row, chn, m);
			}
			if(speed) {
				speed = (speed >> 4) | ((speed & 0x0F) << 4);
				pattern.writeEffect(row, D.CMD_SPEED, speed & 0x0F, { module: snd });
			}
		}
	}

	file.seek(TRACKS_OFFSET + numTracks * TRACK_SIZE);
	for(let i = 1; i <= 31; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'signed' });
	return snd;
}
