// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Based on mptrack/mod2midi.cpp. Pitch bends are not derived from the pattern effects but from the frequency at which the samples are played.

import type { ModChannel } from '../channel.ts';
import * as D from '../defs.ts';
import { MIDI_NOTE_ARPEGGIO } from '../effects.ts';
import { ModInstrument } from '../instrument.ts';
import { MixPluginSlot } from '../mixplugin.ts';
import { SoundFile } from '../module.ts';
import { MixPlugin } from '../plugins/plugin.ts';
import { Writer } from '../savers/writer.ts';
import { clamp, muldiv } from '../util.ts';
import { fail } from './document.ts';
import { createPlayer, startAt, usedInstruments } from './render.ts';

/** Ticks per quarter note */
const PPQ = 480;
const BEND_CENTRE = 0x2000;
const PERCUSSION = 10;
const Meta = { Text: 1, Copyright: 2, TrackName: 3, Cue: 7, EndOfTrack: 0x2F, Tempo: 0x51, TimeSignature: 0x58 } as const;

export interface MidiInstrument {
	/**
	 * MIDI channel (1–16; 10 is for percussion). `mapped` distributes the module channels over all MIDI channels except 10,
	 * so that every channel can have its own pitch bends. `off` does not export the instrument.
	 */
	channel: number | 'mapped' | 'off';
	/** Program (1–128), or 0 to not write any program change. For channel 10: the key of the drum, or 0 to use the notes in the patterns. */
	program: number;
}
export interface MidiExportOptions {
	/** Settings by instrument (or sample) number; default: the MIDI settings of the instruments */
	instruments?: ReadonlyMap<number, MidiInstrument>;
	/** Index of the subsong in SoundFile.GetAllSubSongs; default: 0 */
	subsong?: number;
}

/** MIDI settings that the export uses by default for every instrument, or sample if there are no instruments. */
export function defaultMidiInstruments(snd: SoundFile): Map<number, MidiInstrument> {
	return new Map([...usedInstruments(snd)].sort((a, b) => a - b).flatMap(i => {
		const ins = snd.Instruments[i];
		if(snd.m_nInstruments ? !ins : i > snd.m_nSamples) return [];
		const isMapped = !ins?.HasValidMIDIChannel() || ins.nMidiChannel > 16;
		const channel = isMapped ? 'mapped' : ins!.nMidiChannel;
		return [[i, { channel, program: channel === PERCUSSION ? 0 : ins?.nMidiProgram ?? 0 }] as const];
	}));
}

/** Receives the notes of all instruments and does not make any sound. */
class SilentPlugin extends MixPlugin {
	readonly numParameters = 0;
	getParameter(): number { return 0; }
	setParameter(): void {}
	process(): void {}
	positionChanged(): void {}
	protected onResume(): void {}
}

class NotePlayer extends SoundFile {
	onNote: ((channel: number, note: number, volume: number) => void) | null = null;
	protected override SendMIDINote(channel: number, note: number, volume: number): void { this.onNote?.(channel, note, volume); }
}

class Track {
	private readonly events: { time: number; order: number; data: readonly number[] }[] = [];
	/** Events with a larger `order` are written last if the time is the same. */
	add(time: number, data: readonly number[], order = 0): void { this.events.push({ time: Math.round(time), order, data }); }
	meta(time: number, type: number, data: Iterable<number>, order = 0): void {
		const bytes = [...data];
		this.add(time, [0xFF, type, ...variableLength(bytes.length), ...bytes], order);
	}
	text(time: number, type: number, text: string): void { if(text) this.meta(time, type, new TextEncoder().encode(text)); }

	write(f: Writer): void {
		const events = this.events.sort((a, b) => a.time - b.time || a.order - b.order), bytes: number[] = [];
		let time = 0;
		for(const event of events) {
			for(const b of variableLength(event.time - time)) bytes.push(b);
			for(const b of event.data) bytes.push(b);
			time = event.time;
		}
		f.str('MTrk');
		u32be(f, bytes.length);
		f.write(Uint8Array.from(bytes));
	}
}
const u32be = (f: Writer, v: number): void => f.write([v >>> 24, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
function variableLength(value: number): number[] {
	const bytes = [value & 0x7F];
	while((value = Math.floor(value / 128)) > 0) bytes.unshift((value & 0x7F) | 0x80);
	return bytes;
}

interface MidiPart extends MidiInstrument {
	track: Track;
	/** Range of the pitch wheel in semitones */
	bendRange: number;
	/** MIDI channels whose settings have been written */
	prepared: Set<number>;
}
interface MidiChannelState {
	bend: number;
	bendRange: number;
	panning: number;
	program: number;
	/** Module channel that played the last note */
	source: number;
}
interface ActiveNote {
	part: MidiPart;
	midiChannel: number;
	key: number;
}

/** Exports a song as a type 1 MIDI file with one track for the tempo and one for each instrument. */
export function exportMidi(source: SoundFile, options: MidiExportOptions = {}): Uint8Array {
	const snd = createPlayer(source, type => new NotePlayer(type, 0)) as NotePlayer;
	const settings = options.instruments ?? defaultMidiInstruments(source);
	const subsong = snd.GetAllSubSongs()[options.subsong ?? 0] ?? fail('This song does not exist.');
	if(!snd.m_nInstruments) {
		// Every note has to be sent to an instrument, even in formats that do not have any.
		snd.m_nInstruments = snd.m_nSamples;
		for(let i = 1; i <= snd.m_nSamples; i++) snd.Instruments[i] = new ModInstrument(i);
	}
	snd.srcMode = D.SRCMODE_NEAREST;
	snd.m_opl = null;

	const tempoTrack = new Track(), tracks = [tempoTrack], parts = new Map<object, MidiPart>();
	tempoTrack.text(0, Meta.TrackName, source.m_songName);
	tempoTrack.text(0, Meta.Text, source.m_songMessage);
	tempoTrack.text(0, Meta.Copyright, source.m_songArtist);
	for(const [i, setting] of [...settings].sort(([a], [b]) => a - b)) {
		const ins = snd.Instruments[i];
		if(!ins || setting.channel === 'off') continue;
		const usesPitchWheel = source.Instruments[i]?.HasValidMIDIChannel() && source.Instruments[i]!.nMixPlug;
		const part: MidiPart = { ...setting, track: new Track(), bendRange: (usesPitchWheel && Math.abs(ins.midiPWD)) || 12, prepared: new Set() };
		part.track.text(0, Meta.TrackName, (source.m_nInstruments ? ins : source.Samples[i]).name);
		tracks.push(part.track);
		parts.set(ins, part);
	}
	// Send the notes of all instruments to the same plugin
	for(const ins of snd.Instruments) if(ins) Object.assign(ins, { nMixPlug: 1, nMidiChannel: 17 });
	for(const chn of snd.ChnSettings) chn.nMixPlugin = 0;
	const slot = new MixPluginSlot();
	snd.m_MixPlugins.length = 0;

	const channels = Array.from({ length: 16 }, (): MidiChannelState => ({ bend: BEND_CENTRE, bendRange: 0, panning: 64, program: 0, source: -1 }));
	const active: ActiveNote[][] = Array.from({ length: snd.GetNumChannels() }, () => []);
	/** Frequency of the last note of each channel without any bend */
	const baseFrequency = new Float64Array(active.length);
	/** MIDI ticks since the start */
	let time = 0;
	let newNotes: { channel: number; note: ActiveNote; velocity: number }[] = [];

	const stopNotes = (channel: number): void => {
		for(const { part, midiChannel, key } of active[channel]) part.track.add(time, [0x80 | midiChannel, key, 0]);
		active[channel] = [];
	};
	snd.onNote = (channel, note, volume) => {
		// Arpeggios are pitch bends like everything else.
		if(note & MIDI_NOTE_ARPEGGIO || !active[channel]) return;
		if(note === D.NOTE_KEYOFF || note === D.NOTE_NOTECUT || note === D.NOTE_FADE) stopNotes(channel);
		if(note < D.NOTE_MIN || note > D.NOTE_MAX) return;
		const ins = snd.m_PlayState.Chn[channel].pModInstrument, part = ins && parts.get(ins);
		// Without new note actions, there is a single note per channel.
		if(ins?.nNNA !== D.NewNoteAction.Continue || !(snd.m_nType & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT))) stopNotes(channel);
		if(!part) return;
		const drum = part.channel === PERCUSSION && part.program > 0, key = drum ? part.program : note - D.NOTE_MIN;
		// Avoid channel 10
		const mapped = channel % 15, midiChannel = typeof part.channel === 'number' ? part.channel - 1 : mapped >= 9 ? mapped + 1 : mapped;
		newNotes.push({ channel, note: { part, midiChannel, key: Math.min(key, 127) }, velocity: Math.min((volume + 1) >> 1, 127) });
	};

	const setBend = (track: Track, midiChannel: number, bend: number): void => {
		if(channels[midiChannel].bend === bend) return;
		channels[midiChannel].bend = bend;
		track.add(time, [0xE0 | midiChannel, bend & 0x7F, bend >> 7]);
	};
	const frequencyOf = (chn: ModChannel): number => {
		const increment = Number(chn.increment < 0n ? -chn.increment : chn.increment);
		return increment && chn.nC5Speed ? increment / chn.nC5Speed : 0;
	};

	startAt(snd, subsong.sequence, subsong.startOrder, subsong.startRow);
	snd.m_plugins = [new SilentPlugin(snd, slot, 0)];
	const state = snd.m_PlayState, buffer = new Float32Array(8192 * 2);
	let oldTempo = 0, oldBeats = 0, oldVolume = -1, hasLoopStart = false;
	// The first frame of each tick processes the pattern.
	while(snd.render(buffer, 1) && !(state.m_flags & D.SONG_FADINGSONG)) {
		const tempo = snd.GetCurrentBPM(), rowsPerBeat = Math.max(state.m_nCurrentRowsPerBeat, 1), beats = Math.floor(Math.max(state.m_nCurrentRowsPerMeasure, rowsPerBeat) / rowsPerBeat);
		if(tempo !== oldTempo && tempo > 0) {
			const microseconds = clamp(Math.round(60000000 / tempo), 1, 0xFFFFFF);
			tempoTrack.meta(time, Meta.Tempo, [microseconds >> 16, (microseconds >> 8) & 0xFF, microseconds & 0xFF]);
			oldTempo = tempo;
		}
		if(beats !== oldBeats) tempoTrack.meta(time, Meta.TimeSignature, [Math.min(beats, 255), 2, 24, 8]);
		if(state.m_nGlobalVolume !== oldVolume) {
			const volume = muldiv(state.m_nGlobalVolume, 0x3FFF, D.MAX_GLOBAL_VOLUME);
			tempoTrack.add(time, [0xF0, 0x07, 0x7F, 0x7F, 0x04, 0x01, volume & 0x7F, volume >> 7, 0xF7]);
		}
		oldBeats = beats;
		oldVolume = state.m_nGlobalVolume;
		if(!hasLoopStart && state.m_nRow === subsong.restartRow && state.m_nCurrentOrder === subsong.restartOrder) {
			tempoTrack.text(time, Meta.Cue, 'loopStart');
			hasLoopStart = true;
		}

		for(const { channel, note, velocity } of newNotes) {
			const { part, midiChannel, key } = note, { track } = part, target = channels[midiChannel];
			if(target.bendRange !== part.bendRange) {
				const controller = 0xB0 | midiChannel;
				track.add(time, [controller, 0x65, 0, 0, controller, 0x64, 0, 0, controller, 0x06, part.bendRange]);
				target.bendRange = part.bendRange;
			}
			if(part.program && part.channel !== PERCUSSION && target.program !== part.program) {
				track.add(time, [0xC0 | midiChannel, part.program - 1]);
				target.program = part.program;
			}
			setBend(track, midiChannel, BEND_CENTRE);
			track.add(time, [0x90 | midiChannel, key, Math.max(velocity, 1)], 1);
			active[channel].push(note);
			target.source = channel;
			baseFrequency[channel] = frequencyOf(state.Chn[channel]);
		}
		newNotes = [];

		for(const [midiChannel, target] of channels.entries()) {
			const chn = state.Chn[target.source], note = active[target.source]?.at(-1);
			if(!note || note.midiChannel !== midiChannel) continue;
			const { part } = note, { track } = part, panning = clamp(chn.nRealPan >> 1, 0, 127), frequency = frequencyOf(chn), base = baseFrequency[target.source];
			if(panning !== target.panning) {
				target.panning = panning;
				track.add(time, [0xB0 | midiChannel, 10, panning]);
			}
			if(frequency && base && part.channel !== PERCUSSION) {
				const semitones = 12 * Math.log2(frequency / base);
				setBend(track, midiChannel, clamp(BEND_CENTRE + Math.round(semitones / part.bendRange * BEND_CENTRE), 0, 0x3FFF));
			} else if(frequency) {
				baseFrequency[target.source] = frequency;
			}
		}

		let frames = 1;
		while(state.m_nBufferCount) frames += snd.render(buffer, Math.min(state.m_nBufferCount, buffer.length >> 1));
		time += frames * tempo * PPQ / (snd.m_nMixingFreq * 60);
	}
	for(let i = 0; i < active.length; i++) stopNotes(i);
	if(hasLoopStart) tempoTrack.text(time, Meta.Cue, 'loopEnd');

	const f = new Writer();
	f.str('MThd');
	u32be(f, 6);
	f.u16be(1);
	f.u16be(tracks.length);
	f.u16be(PPQ);
	for(const track of tracks) {
		track.meta(time, Meta.EndOfTrack, [], 2);
		track.write(f);
	}
	return f.bytes();
}
