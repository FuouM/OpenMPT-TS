// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/SampleFormatVorbis.cpp, soundlib/SampleFormatMP3.cpp and the Vorbis samples of Load_mo3.cpp and Load_xm.cpp.

import { decodeMP3 } from '../codecs/mp3.ts';
import { decodeVorbis, VorbisDecoder, writeVorbisSamples } from '../codecs/vorbis.ts';
import * as D from '../defs.ts';
import { ModSample } from '../sample.ts';

/** Decodes a Vorbis stream into a sample with known length and format. If the number of channels does not match, the sample stays silent. */
export function readVorbisWaveform(smp: ModSample, decoder: VorbisDecoder): void {
	if(!smp.allocate()) return;
	const { data, start, nLength, numChannels } = smp;
	let offset = 0;
	decodeVorbis(decoder, count => {
		count = Math.min(count, nLength - offset);
		if(count > 0 && decoder.channels === numChannels) writeVorbisSamples(decoder, count, data!, start + offset * numChannels);
		offset += count;
		return offset < nLength;
	});
}

/** Decodes an MP3 stream into a sample, replacing its length and format. Returns the sample rate or 0 if there is no valid MP3 data. */
export function readMP3Waveform(smp: ModSample, data: Uint8Array): number {
	const pcm = decodeMP3(data);
	if(!pcm) return 0;
	smp.nLength = Math.floor(pcm.data.length / pcm.channels);
	smp.setFlag(D.CHN_16BIT);
	smp.setFlag(D.CHN_STEREO, pcm.channels === 2);
	if(!smp.allocate()) return 0;
	smp.data!.set(pcm.data, smp.start);
	return pcm.sampleRate;
}

/** Ogg Vorbis file */
export function readVorbisSample(data: Uint8Array): ModSample | null {
	const blocks: Int16Array[] = [];
	let length = 0;
	const decoder = VorbisDecoder.open(data);
	if(!decoder || !decoder.sampleRate || decoder.channels > 2) return null;
	decodeVorbis(decoder, count => {
		if(count > 0) {
			const block = new Int16Array(count * decoder.channels);
			writeVorbisSamples(decoder, count, block, 0);
			blocks.push(block);
			length += count;
		}
		return length <= D.MAX_SAMPLE_LENGTH;
	});
	if(!length) return null;
	const smp = new ModSample();
	smp.nC5Speed = decoder.sampleRate;
	smp.nLength = Math.min(length, D.MAX_SAMPLE_LENGTH);
	smp.setFlag(D.CHN_16BIT);
	smp.setFlag(D.CHN_STEREO, decoder.channels === 2);
	if(!smp.allocate()) return null;
	let pos = smp.start;
	const end = pos + smp.nLength * decoder.channels;
	for(const block of blocks) {
		smp.data!.set(block.subarray(0, end - pos), pos);
		pos += Math.min(block.length, end - pos);
	}
	return smp;
}

/** MP3 file */
export function readMP3Sample(data: Uint8Array): ModSample | null {
	const smp = new ModSample(), sampleRate = readMP3Waveform(smp, data);
	if(!sampleRate) return null;
	smp.nC5Speed = sampleRate;
	return smp;
}
