// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_kris.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, spacePadded, toInt8 } from '../util.ts';
import { convertModCommand, INVALID_BYTE_THRESHOLD, readMODSample, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const NUM_SAMPLES = 31, TRACK_SIZE = 64 * 4;

export function loadKRIS(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.seek(952) || !file.magic('KRIS')) return null;
	const numOrders = file.u8(), restartPos = file.u8();
	if(numOrders > 128 || restartPos > 127 || !file.canRead(128 * 4 * 2)) return null;
	const tracks = file.bytes(128 * 4 * 2);

	const snd = create(D.MOD_TYPE_MOD, 4);
	file.seek(0);
	snd.m_songName = spacePadded(file.str(22));
	snd.setNumSamples(NUM_SAMPLES);
	let invalidBytes = 0, numSynthWaveforms = 0;
	for(let i = 1; i <= NUM_SAMPLES; i++) {
		const smp = snd.Samples[i], start = file.position;
		if(file.data[start]) {
			invalidBytes += readMODSample(file, smp, true).invalidBytes;
		} else {
			// Unfinished feature. Synth parameters are stored in the module, but loading and saving of synth waveforms
			// (which I'd assume the extra space before the track data is reserved for) is completely absent, making the feature useless.
			smp.name = 'Synthetic';
			const h = file.bytes(30), maxWaveform = Math.max(toInt8(h[1]), toInt8(h[5]), toInt8(h[10]), toInt8(h[19])) & 0xFF;
			if(maxWaveform) numSynthWaveforms = Math.max(numSynthWaveforms, (maxWaveform + 1) & 0xFF);
		}
	}
	if(invalidBytes > INVALID_BYTE_THRESHOLD) return null;
	const tracksOffset = 1984 + numSynthWaveforms * 64;

	setupMODPanning(snd);
	snd.Order.restartPos = restartPos;
	snd.m_nMinPeriod = 113 * 4;
	snd.m_nMaxPeriod = 856 * 4;
	snd.m_nSamplePreAmp = 64;
	snd.m_SongFlags |= D.SONG_PT_MODE | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	snd.m_playBehaviour[D.kMODIgnorePanning] = snd.m_playBehaviour[D.kMODSampleSwap] = 1;

	const m = new ModCommand();
	let maxTrack = 0;
	for(let pat = 0; pat < numOrders; pat++) {
		const pattern = snd.insertPattern(pat, 64);
		snd.Order.orders.push(pat);
		for(let chn = 0; chn < 4; chn++) {
			const track = tracks[(pat * 4 + chn) * 2], transpose = toInt8(tracks[(pat * 4 + chn) * 2 + 1]);
			maxTrack = Math.max(maxTrack, track);
			if(!file.seek(tracksOffset + track * TRACK_SIZE)) return null;
			for(let row = 0; row < 64; row++) {
				const d = file.exact(4);
				if(d[0] & 1 || d[2] >> 4) return null;
				m.note = D.NOTE_NONE;
				if(d[0] >= 0x18 && d[0] <= 0x9E) m.note = clamp(D.NOTE_MIDDLEC - 36 + (d[0] - 0x18) / 2 + transpose, D.NOTE_MIDDLEC - 12, D.NOTE_MIDDLEC + 23);
				else if(d[0] !== 0xA8) return null;
				m.instr = d[1];
				convertModCommand(m, d[2], d[3]);
				pattern.set(row, chn, m);
			}
		}
	}

	snd.formatName = snd.trackerName = 'ChipTracker';
	snd.formatType = 'mod';
	snd.charset = 'amiga_no_c1';

	file.seek(tracksOffset + (maxTrack + 1) * TRACK_SIZE);
	for(let i = 1; i <= NUM_SAMPLES; i++) readSample(snd.Samples[i], file, { bits: 8, stereo: false, encoding: 'signed' });
	return snd;
}
