// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of CModDoc::PlayNote and CModDoc::NoteOff: notes that are played while editing, independently of the song.

import { ResetFlags } from '../channel.ts';
import * as D from '../defs.ts';
import { isNote } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';

export interface PreviewOptions {
	/** Instrument, or sample in modules without instruments */
	instr?: number;
	/** Plays a sample directly. */
	sample?: number;
	/** 0 to 256 */
	volume?: number;
	/** Channel whose plugin is used */
	channel?: number;
	/** Start position in frames */
	offset?: number;
}

/** Plays a note. Returns the index of the channel that plays it, or -1. The song may be {@link SoundFile.paused}. */
export function playNote(snd: SoundFile, note: number, { instr = 0, sample = 0, volume, channel = -1, offset = 0 }: PreviewOptions): number {
	if(!isNote(note)) return -1;
	const s = snd.m_PlayState, free = snd.GetNNAChannel(D.CHANNELINDEX_INVALID);
	const index = free !== D.CHANNELINDEX_INVALID ? free : snd.GetNumChannels(), chn = s.Chn[index];
	if(!chn) return -1;
	snd.StopOldNNA(chn, index);
	chn.Reset(ResetFlags.Total, snd, D.CHANNELINDEX_INVALID, D.CHN_MUTE);
	chn.nNewNote = chn.nLastNote = note;
	chn.nVolume = 256;
	if(instr) {
		chn.ResetEnvelopes();
		snd.InstrumentChange(s, index, instr, false, true);
	} else if(sample > 0 && sample <= snd.m_nSamples) {
		const smp = snd.Samples[sample];
		chn.pCurrentSample = smp.HasSampleData();
		chn.pModInstrument = null;
		chn.pModSample = smp;
		chn.nFineTune = smp.nFineTune;
		chn.nC5Speed = smp.nC5Speed;
		chn.nLoopStart = smp.nLoopStart;
		chn.nLoopEnd = smp.nLoopEnd;
		chn.dwFlags = smp.uFlags & (D.CHN_SAMPLEFLAGS & ~D.CHN_MUTE);
		chn.nPan = smp.uFlags & D.CHN_PANNING ? smp.nPan : 128;
		chn.nInsVol = smp.nGlobalVol;
	}
	chn.nFadeOutVol = 0x10000;
	chn.isPreviewNote = true;
	chn.nMasterChn = channel + 1;
	if(chn.dwFlags & D.CHN_ADLIB && chn.pModSample) snd.m_opl?.Patch(index, chn.pModSample.adlib);
	snd.NoteChange(chn, note, false, true, true, index);
	if(volume !== undefined) chn.nVolume = Math.min(volume, 256);
	if(offset > 0 && chn.pModSample) {
		chn.setPos(offset);
		if(chn.nLoopEnd < offset) chn.nLength = chn.nLoopEnd = chn.pModSample.nLength;
	}
	snd.removeFromMix(index);
	return index;
}

/** Releases a note that has been started with {@link playNote}. */
export function releaseNote(snd: SoundFile, note: number, index: number): void {
	const chn = snd.m_PlayState.Chn[index];
	if(!chn?.isPreviewNote || chn.nNewNote !== note || chn.dwFlags & D.CHN_KEYOFF) return;
	snd.KeyOff(chn);
	if(!snd.m_nInstruments || !chn.pModInstrument) {
		chn.dwFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGFLAG);
		// Without an envelope, the note would continue until the end of the sample.
		chn.dwFlags |= D.CHN_NOTEFADE;
		chn.nFadeOutVol = 0;
	} else if(!chn.pModInstrument.nFadeOut) {
		chn.nFadeOutVol = 0;
	} else {
		chn.dwFlags |= D.CHN_NOTEFADE;
	}
	if(chn.dwFlags & D.CHN_ADLIB) snd.m_opl?.NoteOff(index);
}
