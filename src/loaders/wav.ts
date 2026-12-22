// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_wav.cpp.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { FileReader } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';
import { WAV_FLOAT, WAV_PCM, WAVReader } from './wavtools.ts';

export function loadWAV(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const wav = new WAVReader(data), { numChannels, sampleLength } = wav;
	const isFloat = wav.format === WAV_FLOAT;
	if(!wav.isValid || !numChannels || numChannels > D.MAX_BASECHANNELS || !wav.bitsPerSample || wav.bitsPerSample > 64
		|| (wav.bitsPerSample < 32 && isFloat) || (wav.format !== WAV_PCM && !isFloat)) return null;

	const snd = create(D.MOD_TYPE_MPT, Math.max(numChannels, 2));
	snd.containerType = 'wav';
	snd.formatName = 'RIFF WAVE';
	snd.formatType = 'wav';
	snd.charset = 'windows-1252';
	const pattern = snd.insertPattern(0, 64);
	snd.insertPattern(1, 64);

	// Calculate sample length in ticks at tempo 125
	const sampleTicks = Math.min(Math.floor((sampleLength * 50) / Math.max(1, wav.sampleRate)) + 1, 0xFFFFFFFF);
	let ticksPerRow = Math.max(Math.floor((sampleTicks + 63) / 63), 1), numOrders = 1;
	while(ticksPerRow >= 32 && numOrders < D.MAX_ORDERS) {
		numOrders++;
		ticksPerRow = Math.floor((sampleTicks + 64 * numOrders - 1) / (64 * numOrders));
	}
	snd.Order.orders.push(0, ...Array<number>(numOrders - 1).fill(1));
	snd.Order.setDefaultSpeed(ticksPerRow);
	snd.Order.setDefaultTempoInt(125);
	snd.m_SongFlags = D.SONG_LINEARSLIDES;
	snd.ChnSettings.forEach((chn, i) => { chn.nPan = i % 2 ? 256 : 0; });
	const m = pattern.get(0, 0);
	m.note = D.NOTE_MIDDLEC;
	m.instr = 1;
	pattern.set(0, 1, m);

	// Bit depths in between are stored in the next larger container.
	const bits = ([8, 16, 24, 32] as const).find(b => wav.bitsPerSample <= b) ?? 64;
	const pointSize = bits / 8, frameSize = pointSize * numChannels, src = wav.sampleData.data;

	// Read every channel into its own sample slot.
	snd.setNumSamples(numChannels);
	for(let chn = 0; chn < numChannels; chn++) {
		const smp = snd.Samples[chn + 1] = new ModSample();
		m.instr = (chn + 1) & 0xFF;
		smp.uFlags = D.CHN_PANNING;
		smp.nLength = sampleLength;
		smp.nC5Speed = wav.sampleRate;
		wav.applySampleSettings(smp, snd.charset);
		if(numChannels > 1) {
			// Pan all samples appropriately
			smp.nPan = [0, 256, numChannels === 3 ? 128 : 64, 192][chn] ?? 128;
			m.command = chn === 2 || chn === 3 ? D.CMD_S3MCMDEX : D.CMD_NONE;
			m.param = m.command ? 0x91 : 0;
		}
		pattern.set(0, chn, m);

		smp.setFlag(D.CHN_16BIT, bits > 8);
		const offset = chn * pointSize, numPoints = Math.min(sampleLength, Math.max(0, Math.floor((src.length - offset) / frameSize)));
		const points = new Uint8Array(sampleLength * pointSize).fill(bits === 8 ? 0x80 : 0);
		for(let i = 0; i < numPoints; i++) {
			for(let b = 0, pos = offset + i * frameSize; b < pointSize; b++) points[i * pointSize + b] = src[pos + b];
		}
		readSample(smp, new FileReader(points), { bits, stereo: false, encoding: isFloat ? 'float' : bits === 8 ? 'unsigned' : 'signed' });
	}
	return snd;
}
