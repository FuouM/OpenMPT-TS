// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mid.cpp.

import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSequence } from '../sequence.ts';
import { ModSpecs } from '../specifications.ts';
import { clamp, FileReader, idiv, muldiv, nullTerminated, saturateRoundUint32, toInt8 } from '../util.ts';
import { readMessage } from './extensions.ts';
import type { ModuleFactory } from './types.ts';

const NUM_MIDI_CHANNELS = 32;
const DRUM_CHANNEL = 10;
const PITCH_BEND_CENTRE = 0x2000;
const NO_RPN = 0x3FFF;
/** Rows per whole note */
const QUANTIZE = 32;
const PATTERN_LENGTH = 128;
const TICKS_PER_ROW = 16;
/** Pitch slide per row, in extra-fine slide units, for each unit of a normal slide's parameter */
const SLIDE_PER_ROW = 4 * (TICKS_PER_ROW - 1);

const PROGRAM_NAMES = [
	'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano', 'Electric Piano 1', 'Electric Piano 2',
	'Harpsichord', 'Clavi', 'Celesta', 'Glockenspiel', 'Music Box', 'Vibraphone', 'Marimba', 'Xylophone', 'Tubular Bells', 'Dulcimer',
	'Drawbar Organ', 'Percussive Organ', 'Rock Organ', 'Church Organ', 'Reed Organ', 'Accordion', 'Harmonica', 'Tango Accordion',
	'Acoustic Guitar (nylon)', 'Acoustic Guitar (steel)', 'Electric Guitar (jazz)', 'Electric Guitar (clean)', 'Electric Guitar (muted)',
	'Overdriven Guitar', 'Distortion Guitar', 'Guitar harmonics', 'Acoustic Bass', 'Electric Bass (finger)', 'Electric Bass (pick)',
	'Fretless Bass', 'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2', 'Violin', 'Viola', 'Cello', 'Contrabass',
	'Tremolo Strings', 'Pizzicato Strings', 'Orchestral Harp', 'Timpani', 'String Ensemble 1', 'String Ensemble 2', 'SynthStrings 1',
	'SynthStrings 2', 'Choir Aahs', 'Voice Oohs', 'Synth Voice', 'Orchestra Hit', 'Trumpet', 'Trombone', 'Tuba', 'Muted Trumpet',
	'French Horn', 'Brass Section', 'SynthBrass 1', 'SynthBrass 2', 'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax', 'Oboe',
	'English Horn', 'Bassoon', 'Clarinet', 'Piccolo', 'Flute', 'Recorder', 'Pan Flute', 'Blown Bottle', 'Shakuhachi', 'Whistle', 'Ocarina',
	'Lead 1 (square)', 'Lead 2 (sawtooth)', 'Lead 3 (calliope)', 'Lead 4 (chiff)', 'Lead 5 (charang)', 'Lead 6 (voice)', 'Lead 7 (fifths)',
	'Lead 8 (bass + lead)', 'Pad 1 (new age)', 'Pad 2 (warm)', 'Pad 3 (polysynth)', 'Pad 4 (choir)', 'Pad 5 (bowed)', 'Pad 6 (metallic)',
	'Pad 7 (halo)', 'Pad 8 (sweep)', 'FX 1 (rain)', 'FX 2 (soundtrack)', 'FX 3 (crystal)', 'FX 4 (atmosphere)', 'FX 5 (brightness)',
	'FX 6 (goblins)', 'FX 7 (echoes)', 'FX 8 (sci-fi)', 'Sitar', 'Banjo', 'Shamisen', 'Koto', 'Kalimba', 'Bag pipe', 'Fiddle', 'Shanai',
	'Tinkle Bell', 'Agogo', 'Steel Drums', 'Woodblock', 'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal', 'Guitar Fret Noise',
	'Breath Noise', 'Seashore', 'Bird Tweet', 'Telephone Ring', 'Helicopter', 'Applause', 'Gunshot',
];
/** Starting from MIDI note 24 */
const PERCUSSION_NAMES = [
	'Seq Click', 'Brush Tap', 'Brush Swirl', 'Brush Slap', 'Brush Swirl W/Attack', 'Snare Roll', 'Castanet', 'Snare Lo', 'Sticks',
	'Bass Drum Lo', 'Open Rim Shot', 'Acoustic Bass Drum', 'Bass Drum 1', 'Side Stick', 'Acoustic Snare', 'Hand Clap', 'Electric Snare',
	'Low Floor Tom', 'Closed Hi-Hat', 'High Floor Tom', 'Pedal Hi-Hat', 'Low Tom', 'Open Hi-Hat', 'Low-Mid Tom', 'Hi Mid Tom',
	'Crash Cymbal 1', 'High Tom', 'Ride Cymbal 1', 'Chinese Cymbal', 'Ride Bell', 'Tambourine', 'Splash Cymbal', 'Cowbell', 'Crash Cymbal 2',
	'Vibraslap', 'Ride Cymbal 2', 'Hi Bongo', 'Low Bongo', 'Mute Hi Conga', 'Open Hi Conga', 'Low Conga', 'High Timbale', 'Low Timbale',
	'High Agogo', 'Low Agogo', 'Cabasa', 'Maracas', 'Short Whistle', 'Long Whistle', 'Short Guiro', 'Long Guiro', 'Claves', 'Hi Wood Block',
	'Low Wood Block', 'Mute Cuica', 'Open Cuica', 'Mute Triangle', 'Open Triangle', 'Shaker', 'Jingle Bell', 'Bell Tree',
];

/** MIDI volume (0...127) to linear volume (0...0x10000) */
const midiVolumeToLinear = (vol: number): number => Math.trunc(vol * vol * 65536 / (127 * 127));
const muldivrUnsigned = (a: number, b: number, c: number): number => Math.min(Math.floor((a * b + (c >> 1)) / c), 0xFFFFFFFF);

/** Reads an integer of variable length. `ok` is false if it is incomplete or too large (`value` is the maximum value then). */
function readVarInt(file: FileReader, maxBits = 32): { value: number, ok: boolean } {
	if(!file.bytesLeft) return { value: 0, ok: false };
	let b = file.u8(), value = b & 0x7F, bits = 32 - Math.clz32(value);
	while(b & 0x80 && file.bytesLeft) {
		b = file.u8();
		value = value * 128 + (b & 0x7F);
		bits += 7;
	}
	if(bits > maxBits) return { value: 2 ** maxBits - 1, ok: false };
	return { value, ok: !(b & 0x80) };
}

interface TrackState {
	file: FileReader;
	nextEvent: number;
	command: number;
	baseChannel: number;
	finished: boolean;
}

/** State of a pattern channel */
class ModChannelState {
	/** MIDI tick at which the channel was triggered */
	age = 0;
	/** Current portamento position in extra-fine slide units (1/64th of a semitone) */
	porta = 0;
	/** MIDI note volume (0...127) */
	vol = 100;
	/** MIDI channel panning (0...256) */
	pan = 128;
	/** MIDI channel that was last played on this channel, -1 if there was none */
	midiCh = -1;
	/** Note that was last played on this channel */
	note = 0;
	/** The note was already released by a note-off event, but the sustain pedal is still active. */
	sustained = false;
}

class MidiChannelState {
	/** Pitch bend in extra-fine slide units (1/64th of a semitone) */
	pitchbendMod = 0;
	pitchbend = PITCH_BEND_CENTRE;
	bank = 0;
	program = 0;
	pan = 128;
	expression = 128;
	volume = 80;
	/** Currently selected registered parameter */
	rpn = NO_RPN;
	pitchBendRange = 2;
	transpose = 0;
	monoMode = false;
	sustain = false;
	/** Pattern channel of every active note, or -1 */
	readonly noteOn = new Int16Array(128).fill(-1);

	setPitchbend(value: number): void {
		this.pitchbend = value;
		this.pitchbendMod = muldiv(value - PITCH_BEND_CENTRE, this.pitchBendRange * 64, PITCH_BEND_CENTRE);
	}
	resetAllControllers(): void {
		this.expression = 128;
		this.pitchBendRange = 2;
		this.setPitchbend(PITCH_BEND_CENTRE);
		this.transpose = 0;
		this.rpn = NO_RPN;
		this.monoMode = this.sustain = false;
	}
	setRPN(value: number): void {
		if(this.rpn === 0) {
			this.pitchBendRange = Math.max(value, 1);
			this.setPitchbend(this.pitchbend);
		} else if(this.rpn === 2) { // Coarse tune
			this.transpose = toInt8(toInt8(value) - 64);
		}
	}
	setRPNRelative(delta: number): void {
		if(this.rpn === 0) this.pitchBendRange = clamp(this.pitchBendRange + delta, 1, 0x7F);
		else if(this.rpn === 2) this.transpose = clamp(this.transpose + delta, -128, 127);
	}
}

/** Standard MIDI file. The instruments have no samples, as there is no instrument library. */
export function loadMID(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	let isRIFF = false;
	if(file.magic('RIFF')) {
		file.skip(4);
		if(!file.magic('RMID')) return null;
		do {
			const id = file.canRead(4) ? file.str(4) : '', length = file.u32();
			if(id === 'data') {
				isRIFF = true;
				break;
			}
			file.skip(length);
		} while(file.canRead(8));
	}
	if(!file.magic('MThd') || !file.canRead(10)) return null;
	const headerLength = file.u32be();
	const [format, numTracks, division] = file.array(3, 'u16be');
	if(!numTracks || headerLength < 6 || !file.skip(headerLength - 6)) return null;
	return new MidiImporter(create(D.MOD_TYPE_MID, ModSpecs.mptm.channelsMax), numTracks, division, format === 2).load(file, isRIFF);
}

class MidiImporter {
	private readonly snd: SoundFile;
	private readonly numTracks: number;
	/** Files with several independent songs */
	private readonly isType2: boolean;
	/** Pulses per quarter note */
	private readonly ppqn: number;
	private readonly tracks: TrackState[] = [];
	private readonly midiChannels = Array.from({ length: NUM_MIDI_CHANNELS }, () => new MidiChannelState());
	private readonly modChannels: ModChannelState[];
	private readonly isDrumChannel: boolean[] = Array.from({ length: NUM_MIDI_CHANNELS }, (_, i) => i % 16 === DRUM_CHANNEL - 1);
	private readonly tempoChannel: number;
	private readonly globalVolChannel: number;

	private tempo = 120 * D.TEMPO_FRACT;
	private masterTranspose = 0;
	private isXG = false;
	private isEMIDI = false;
	private isEMIDILoop = false;
	private restartRow = -1;
	private loopEnd: { ord: number, row: number } | null = null;

	// Position of the current event
	private tick = 0;
	private ord = 0;
	private row = 0;
	private delay = 0;
	private pat = 0;

	constructor(snd: SoundFile, numTracks: number, division: number, isType2: boolean) {
		this.snd = snd;
		this.numTracks = numTracks;
		this.isType2 = isType2;
		// SMPTE compatible units (approximation)
		if(division & 0x8000) division = ((256 - (division >> 8)) * (division & 0xFF)) >> 1;
		this.ppqn = division || 96;
		this.modChannels = snd.ChnSettings.map(() => new ModChannelState());
		this.tempoChannel = snd.GetNumChannels() - 2;
		this.globalVolChannel = snd.GetNumChannels() - 1;
	}

	load(file: FileReader, isRIFF: boolean): SoundFile | null {
		const { snd, tracks, numTracks } = this;
		snd.m_songArtist = 'MIDI Conversion';
		snd.formatName = snd.trackerName = 'Standard MIDI File';
		snd.formatType = isRIFF ? 'rmi' : 'mid';
		snd.charset = 'latin1';
		snd.SetMixLevels(D.MixLevels.v1_17RC3);
		snd.m_nTempoMode = D.TempoMode.Modern;
		snd.m_SongFlags = D.SONG_LINEARSLIDES;
		snd.Order.setDefaultTempo(this.tempo);
		snd.Order.setDefaultSpeed(TICKS_PER_ROW);
		snd.m_nDefaultRowsPerBeat = QUANTIZE / 4;
		snd.m_nDefaultRowsPerMeasure = QUANTIZE;
		snd.m_nSamplePreAmp = snd.m_nVSTiVolume = 32;
		if(!this.openTracks(file)) return null;

		let finishedTracks = 0, emptyPattern = -1, lastOrd = 0, lastRow = 0;
		while(finishedTracks < numTracks) {
			let t = 0, tick = 0xFFFFFFFF;
			for(let i = 0; i < numTracks; i++) {
				if(!tracks[i].finished && tracks[i].nextEvent < tick) {
					tick = tracks[i].nextEvent;
					t = i;
					if(this.isType2) break;
				}
			}
			const track = tracks[t];
			const { ord, row, delay } = this.modPosition(tick);
			const { orders } = snd.Order;
			if(ord >= orders.length) {
				if(ord >= D.MAX_ORDERS) break;
				// If we need to extend the order list by more than one pattern, this means that we will be filling in empty patterns.
				// Just recycle one empty pattern for this job. We read events in chronological order, so it is never possible for the
				// loader to "jump back" to one of those empty patterns and write into it.
				if(ord > orders.length && emptyPattern < 0) emptyPattern = snd.insertAnyPattern(PATTERN_LENGTH);
				while(orders.length < ord) orders.push(emptyPattern);
				orders.push(snd.insertAnyPattern(PATTERN_LENGTH));
			}

			// Keep track of position of last event for resizing the last pattern
			if(ord > lastOrd) {
				lastOrd = ord;
				lastRow = row;
			} else if(ord === lastOrd) {
				lastRow = Math.max(lastRow, row);
			}

			this.tick = tick;
			this.ord = ord;
			this.row = row;
			this.delay = delay;
			this.pat = orders[ord];
			this.readEvent(track);
			this.updatePitchBends();

			const delta = readVarInt(track.file);
			if(delta.ok && track.file.canRead(1)) {
				track.nextEvent = (track.nextEvent + delta.value) >>> 0;
			} else {
				finishedTracks++;
				track.nextEvent = 0xFFFFFFFF;
				track.finished = true;
				// Add another sub-song for type-2 files
				if(this.isType2 && finishedTracks < numTracks) {
					if(snd.Sequences.length >= D.MAX_SEQUENCES) break;
					snd.Sequences.push(new ModSequence());
					snd.currentSequence = snd.Sequences.length - 1;
				}
			}
		}

		this.writeLoop(lastOrd, lastRow);
		snd.currentSequence = 0;

		let isEmpty = true;
		this.modChannels.forEach(({ midiCh }, i) => {
			if(midiCh < 0) return;
			isEmpty = false;
			snd.ChnSettings[i].szName = `MIDI Ch ${1 + midiCh}`;
		});
		return isEmpty ? null : snd;
	}

	private openTracks(file: FileReader): boolean {
		const { tracks } = this;
		let timeShift = 0;
		for(let i = 0; i < this.numTracks; i++) {
			if(!file.magic('MTrk')) return false;
			const track = file.chunk(file.u32be());
			const nextEvent = readVarInt(track).value;
			// Work-around for some MID files that assume that negative deltas exist (they don't according to the standard)
			if(nextEvent > 0x7FFFFFFF) timeShift = Math.max(2 ** 32 - nextEvent, timeShift);
			tracks.push({ file: track, nextEvent, command: 0, baseChannel: 0, finished: false });
		}
		if(timeShift) {
			for(const track of tracks) track.nextEvent = (track.nextEvent + timeShift) >>> 0;
		}
		return true;
	}

	private modPosition(tick: number, offset = 0): { ord: number, row: number, delay: number } {
		const modTicks = (muldivrUnsigned(tick, QUANTIZE * TICKS_PER_ROW, this.ppqn * 4) - offset) >>> 0;
		const row = Math.floor(modTicks / TICKS_PER_ROW);
		return { ord: Math.min(Math.floor(row / PATTERN_LENGTH), 0xFFFF), row: row % PATTERN_LENGTH, delay: modTicks % TICKS_PER_ROW };
	}

	/** Modifies a cell of the current row. */
	private edit(channel: number, fn: (m: ModCommand) => void): void {
		const pattern = this.snd.Patterns[this.pat]!, m = pattern.get(this.row, channel);
		fn(m);
		pattern.set(this.row, channel, m);
	}

	private setRestartPos(): void {
		this.snd.Order.restartPos = this.ord;
		this.restartRow = this.row;
	}

	private readEvent(track: TrackState): void {
		const { file } = track;
		let data1 = file.u8();
		if(data1 === 0xFF) {
			this.readMetaEvent(track);
			return;
		}
		let { command } = track;
		if(data1 & 0x80) {
			// Command byte (if not present, use running status for channel messages)
			command = data1;
			if(data1 < 0xF0) {
				track.command = data1;
				data1 = file.u8();
			}
		}
		const midiCh = ((command & 0x0F) + track.baseChannel) % NUM_MIDI_CHANNELS, midiChn = this.midiChannels[midiCh];
		switch(command & 0xF0) {
		case 0x80: // Note Off
		case 0x90: { // Note On
			const velocity = file.u8();
			if(velocity && (command & 0xF0) === 0x90) this.noteOn(midiCh, data1 & 0x7F, velocity);
			else this.noteOff(midiChn, data1 & 0x7F);
			break;
		}
		case 0xA0: // Note Aftertouch
			file.skip(1);
			break;
		case 0xB0:
			this.controlChange(midiCh, data1, file.u8());
			break;
		case 0xC0: // Program Change
			midiChn.program = data1 & 0x7F;
			break;
		case 0xE0: // Pitch bend
			midiChn.setPitchbend(data1 | (file.u8() << 7));
			break;
		case 0xF0: // General / Immediate
			switch(command & 0x0F) {
			case 0: // SysEx
				this.readSysEx(file.chunk(readVarInt(file).value));
				break;
			case 7: // SysEx (continued)
				file.chunk(readVarInt(file).value);
				break;
			case 1: // Quarter frame
			case 3: // Song select
				file.skip(1);
				break;
			case 2: // Position pointer
				file.skip(2);
				break;
			}
			break;
		}
	}

	private readMetaEvent(track: TrackState): void {
		const { snd } = this, type = track.file.u8();
		const length = readVarInt(track.file, 64).value, chunk = track.file.chunk(length);
		switch(type) {
		case 1: // Text
		case 2: // Copyright
			snd.m_songMessage = readMessage(chunk, chunk.length);
			break;
		case 3: // Track Name
			if(length) {
				const name = nullTerminated(chunk.str(chunk.length));
				if(snd.m_songMessage) snd.m_songMessage += '\n';
				snd.m_songMessage += name.replaceAll('\r', '\n');
				if(!snd.m_songName) snd.m_songName = name;
			}
			break;
		case 6: // Marker
		case 7: { // Cue point
			const name = nullTerminated(chunk.str(chunk.length));
			snd.Patterns[this.pat]!.name = name;
			if(name.toLowerCase() === 'loopstart') this.setRestartPos();
			else if(name.toLowerCase() === 'loopend') this.loopEnd = this.modPosition(this.tick, 1);
			break;
		}
		case 0x21: // MIDI port
			track.baseChannel = (chunk.u8() * 16) & 0xFF;
			break;
		case 0x2F: // End Of Track
			track.finished = true;
			break;
		case 0x51: { // Tempo
			const interval = chunk.u24be();
			if(!interval) break;
			const tempo = saturateRoundUint32(60000000 / interval * D.TEMPO_FRACT);
			if(!this.tick) {
				snd.Order.setDefaultTempo(tempo);
			} else if(tempo !== this.tempo) {
				this.edit(this.tempoChannel, m => {
					m.command = D.CMD_TEMPO;
					m.param = clamp(Math.floor(tempo / D.TEMPO_FRACT + 0.5), 32, 255);
				});
			}
			this.tempo = tempo;
			break;
		}
		case 0x7F: { // Sequencer specific: Yamaha MIDI port selection
			const port = chunk.u32be();
			if(chunk.length === 4 && (port & 0xFFFFFF00) === 0x43000100) track.baseChannel = (port * 16) & 0xFF;
			break;
		}
		}
	}

	private readSysEx(sysex: FileReader): void {
		if(sysex.magic('\x7F\x7F\x04\x01')) {
			// Master volume
			const [low, high] = sysex.exact(2), volume = low | (high << 7);
			if(!this.tick) {
				this.snd.m_nDefaultGlobalVolume = muldivrUnsigned(volume, D.MAX_GLOBAL_VOLUME, 16383);
			} else {
				this.edit(this.globalVolChannel, m => {
					m.command = D.CMD_GLOBALVOLUME;
					m.param = muldivrUnsigned(volume, 128, 16383) & 0xFF;
				});
			}
			return;
		}
		const xg = sysex.exact(7);
		const startsWith = (...bytes: number[]): boolean => bytes.every((b, i) => xg[i] === b);
		if(startsWith(0x43, 0x10, 0x4C, 0x00, 0x00, 0x7E, 0x00)) {
			// XG System On
			this.isXG = true;
		} else if(startsWith(0x43, 0x10, 0x4C, 0x00, 0x00, 0x06)) {
			// XG Master Transpose
			this.masterTranspose = toInt8(toInt8(xg[6]) - 64);
		} else if(startsWith(0x41, 0x10, 0x42, 0x12, 0x40) && (xg[5] & 0xF0) === 0x10 && xg[6] === 0x15) {
			// GS Drum Kit
			let chn = xg[5] & 0x0F;
			if(chn === 0) chn = 9;
			else if(chn < 10) chn--;
			this.isDrumChannel[chn] = sysex.u8() !== 0;
		}
	}

	private controlChange(midiCh: number, controller: number, value: number): void {
		const { modChannels } = this, midiChn = this.midiChannels[midiCh];
		const updateVolumes = (): void => {
			for(const chn of midiChn.noteOn) if(chn >= 0) this.edit(chn, m => this.enterVolume(m, modChannels[chn], midiChn));
		};
		switch(controller) {
		case 0: // Bank select
			midiChn.bank = (midiChn.bank & 0x7F) | (value << 7);
			break;
		case 6: // Data entry
			midiChn.setRPN(value);
			break;
		case 7: // Volume
			midiChn.volume = (midiVolumeToLinear(value) >> 9) & 0xFF;
			updateVolumes();
			break;
		case 10: // Panning
			midiChn.pan = (value * 2) & 0xFF;
			for(const chn of midiChn.noteOn) {
				if(chn < 0 || modChannels[chn].pan === midiChn.pan) continue;
				if(this.snd.Patterns[this.pat]!.writeEffect(this.row, D.CMD_PANNING8, midiChn.pan, { channel: chn, module: this.snd })) modChannels[chn].pan = midiChn.pan;
			}
			break;
		case 11: // Expression
			midiChn.expression = (midiVolumeToLinear(value) >> 9) & 0xFF;
			updateVolumes();
			break;
		case 32: // Bank select (fine)
			midiChn.bank = (midiChn.bank & 0x3F80) | value;
			break;
		case 64: // Hold pedal
			midiChn.sustain = value >= 0x40;
			if(midiChn.sustain) break;
			// Release notes that are still being held after note-off
			for(const chn of modChannels) {
				if(chn.midiCh === midiCh && chn.sustained && chn.note) this.noteOff(midiChn, chn.note - D.NOTE_MIN);
			}
			break;
		case 96: // Data button increment
			midiChn.setRPNRelative(1);
			break;
		case 97: // Data button decrement
			midiChn.setRPNRelative(-1);
			break;
		case 98: // Non-registered parameters
		case 99:
			midiChn.rpn = NO_RPN;
			break;
		case 100: // Registered parameter (fine)
			midiChn.rpn = (midiChn.rpn & 0x3F80) | value;
			break;
		case 101: // Registered parameter
			midiChn.rpn = (midiChn.rpn & 0x7F) | (value << 7);
			break;
		case 110:
			this.isEMIDI = true;
			break;
		case 111:
			// Non-standard MIDI loop point. May conflict with Apogee EMIDI CCs (110/111), which is why we also check if CC 110 is ever used.
			if(value === 0 && !this.isEMIDI) this.setRestartPos();
			break;
		case 118: // EMIDI Global Loop Start
			this.isEMIDI = true;
			this.isEMIDILoop = false;
			this.setRestartPos();
			break;
		case 119: // EMIDI Global Loop End
			if(value !== 0x7F) break;
			this.isEMIDILoop = this.isEMIDI = true;
			this.loopEnd = this.modPosition(this.tick, 1);
			break;
		case 121:
			midiChn.resetAllControllers();
			break;
		case 120: // All Sound Off (GS)
		case 123: // All Notes Off (GM)
			midiChn.sustain = false;
			for(let note = 0; note < 128; note++) this.noteOff(midiChn, note);
			break;
		case 126: // Mono operation
			if(value === 0) midiChn.monoMode = true;
			break;
		case 127: // Poly operation
			if(value === 0) midiChn.monoMode = false;
			break;
		}
	}

	private noteOn(midiCh: number, key: number, velocity: number): void {
		const midiChn = this.midiChannels[midiCh], note = Math.min(key + D.NOTE_MIN, D.NOTE_MAX);
		const chn = this.findUnusedChannel(midiCh, note, midiChn.monoMode), modChn = this.modChannels[chn];
		modChn.age = this.tick;
		modChn.note = note;
		modChn.midiCh = midiCh;
		modChn.vol = velocity;
		modChn.sustained = false;
		midiChn.noteOn[key] = chn;
		const bend = midiChn.pitchbendMod, pitchOffset = bend ? idiv(bend + (bend > 0 ? 32 : -32), 64) : 0;
		modChn.porta = pitchOffset * 64;
		this.edit(chn, m => {
			m.note = clamp(note + pitchOffset + midiChn.transpose + this.masterTranspose, D.NOTE_MIN, D.NOTE_MAX);
			m.instr = Math.min(this.mapInstrument(midiChn.program, midiChn.bank & 0x3FFF, midiCh, key), 255);
			this.enterVolume(m, modChn, midiChn);
			if(m.command === D.CMD_PORTAMENTODOWN || m.command === D.CMD_PORTAMENTOUP) m.command = D.CMD_NONE;
			if(this.delay) {
				m.command = D.CMD_S3MCMDEX;
				m.param = 0xD0 | this.delay;
			}
			if(modChn.pan !== midiChn.pan && m.command === D.CMD_NONE) {
				m.command = D.CMD_PANNING8;
				m.param = modChn.pan = midiChn.pan;
			}
		});
	}

	private noteOff(midiChn: MidiChannelState, key: number): void {
		const chn = midiChn.noteOn[key];
		if(chn < 0) return;
		const modChn = this.modChannels[chn], { delay } = this;
		if(midiChn.sustain) {
			// Turn this off later
			modChn.sustained = true;
			return;
		}
		modChn.note = D.NOTE_NONE;
		modChn.sustained = false;
		midiChn.noteOn[key] = -1;
		this.edit(chn, m => {
			if(m.note === D.NOTE_NONE) {
				m.note = D.NOTE_KEYOFF;
				if(delay) {
					m.command = D.CMD_S3MCMDEX;
					m.param = 0xD0 | delay;
				}
			} else if(m.isNote() && !this.isDrumChannel[modChn.midiCh]) {
				// Only do note cuts for melodic instruments - they sound weird on drums which should fade out naturally.
				if(m.command === D.CMD_S3MCMDEX && (m.param & 0xF0) === 0xD0) {
					// Already have a note delay
					m.command = D.CMD_DELAYCUT;
					m.param = ((m.param << 4) | (delay - (m.param & 0x0F))) & 0xFF;
				} else if(m.command === D.CMD_NONE || m.command === D.CMD_PANNING8) {
					m.command = D.CMD_S3MCMDEX;
					m.param = 0xC0 | delay;
				}
			}
		});
	}

	private enterVolume(m: ModCommand, modChn: ModChannelState, midiChn: MidiChannelState): void {
		const vol = ((midiVolumeToLinear(modChn.vol) >> 8) * midiChn.volume * midiChn.expression) >> 13;
		m.volcmd = D.VOLCMD_VOLUME;
		m.vol = clamp(vol, 4, 256) >> 2;
	}

	private findUnusedChannel(midiCh: number, note: number, monoMode: boolean): number {
		const { modChannels } = this, pattern = this.snd.Patterns[this.pat]!, m = new ModCommand();
		// Check if this note is already playing, or find any note of the same MIDI channel in case of mono mode
		const playing = modChannels.findIndex(chn => chn.midiCh === midiCh && (chn.note === note || (monoMode && chn.note)));
		if(playing >= 0) return playing;

		let unused = -1, free = -1, oldestSame = -1, oldestAny = 0, oldestSameAge = 0xFFFFFFFF, oldestAnyAge = 0xFFFFFFFF;
		for(let i = 0; i < modChannels.length; i++) {
			const chn = modChannels[i];
			if(!chn.note && !pattern.get(this.row, i, m).isNote()) {
				// Recycle channel previously used by the same MIDI channel
				if(chn.midiCh === midiCh) return i;
				// If we cannot find a channel that was already used for the same MIDI channel, try a completely unused channel next
				if(chn.midiCh < 0 && unused < 0) unused = i;
				// And if that fails, try any channel that currently doesn't play a note.
				if(free < 0) free = i;
			}
			// If we can't find any free channels, look for the oldest channels
			if(chn.midiCh === midiCh && chn.age < oldestSameAge) {
				oldestSameAge = chn.age;
				oldestSame = i;
			} else if(chn.age < oldestAnyAge) {
				oldestAnyAge = chn.age;
				oldestAny = i;
			}
		}
		return [unused, free, oldestSame].find(i => i >= 0) ?? oldestAny;
	}

	/** Returns the instrument for a MIDI program or drum. Creates it if it does not exist yet. */
	private mapInstrument(program: number, bank: number, midiCh: number, key: number): number {
		const { snd } = this;
		// In XG mode, extra drums are on banks with MSB 7F
		const isDrum = this.isDrumChannel[midiCh] || (bank >= 0x3F80 && this.isXG);
		for(let i = 1; i <= snd.m_nInstruments; i++) {
			const ins = snd.Instruments[i];
			if(ins?.wMidiBank !== bank + 1) continue;
			if(isDrum ? ins.nMidiDrumKey === key : ins.nMidiProgram === program + 1 && !ins.nMidiDrumKey) return i;
		}
		if(snd.m_nInstruments >= D.MAX_INSTRUMENTS - 1 || snd.m_nSamples >= D.MAX_SAMPLES - 1) return 0;

		const ins = new ModInstrument();
		snd.Instruments[++snd.m_nInstruments] = ins;
		snd.setNumSamples(snd.m_nSamples + 1);
		ins.wMidiBank = bank + 1;
		ins.nMidiProgram = program + 1;
		ins.nFadeOut = 1024;
		ins.nNNA = D.NewNoteAction.NoteOff;
		ins.nDCT = isDrum ? D.DuplicateCheckType.Sample : D.DuplicateCheckType.Note;
		ins.nDNA = D.DuplicateNoteAction.NoteFade;
		if(isDrum) {
			ins.nMidiChannel = DRUM_CHANNEL;
			ins.nMidiDrumKey = key;
			ins.NoteMap.fill(D.NOTE_MIDDLEC);
		}
		ins.VolEnv.dwFlags = D.ENV_ENABLED | (isDrum ? 0 : D.ENV_SUSTAIN);
		ins.VolEnv.nodes = [
			{ tick: 0, value: D.ENVELOPE_MAX }, { tick: 10, value: D.ENVELOPE_MAX },
			{ tick: 15, value: (D.ENVELOPE_MAX + D.ENVELOPE_MID) / 2 }, { tick: 20, value: D.ENVELOPE_MIN },
		];
		ins.VolEnv.nSustainStart = ins.VolEnv.nSustainEnd = 1;
		ins.name = isDrum ? PERCUSSION_NAMES[key - 24] ?? 'Percussions' : PROGRAM_NAMES[program];
		return snd.m_nInstruments;
	}

	/** Pitch bends any channels that haven't reached their target yet. Only happens on rows with events. */
	private updatePitchBends(): void {
		this.modChannels.forEach((chn, i) => {
			if(!chn.note || chn.midiCh < 0) return;
			let diff = this.midiChannels[chn.midiCh].pitchbendMod - chn.porta;
			if(!diff) return;
			this.edit(i, m => {
				if(m.command === D.CMD_S3MCMDEX || m.command === D.CMD_DELAYCUT) return;
				if(m.command === D.CMD_PORTAMENTODOWN || m.command === D.CMD_PORTAMENTOUP) {
					// First, undo the effect of an existing portamento command
					let porta = m.param < 0xE0 ? m.param * SLIDE_PER_ROW : m.param < 0xF0 ? m.param & 0x0F : (m.param & 0x0F) * 4;
					if(m.command === D.CMD_PORTAMENTODOWN) porta = -porta;
					diff += porta;
					chn.porta -= porta;
					if(!diff) {
						m.command = D.CMD_NONE;
						return;
					}
				}
				m.command = diff < 0 ? D.CMD_PORTAMENTODOWN : D.CMD_PORTAMENTOUP;
				const distance = Math.abs(diff);
				let realDistance = distance;
				if(distance < 16) {
					// Extra-fine slides can do this.
					m.param = 0xE0 | distance;
				} else if(distance < 64) {
					// Fine slides can do this.
					const amount = Math.min((distance + 3) >> 2, 0x0F);
					m.param = 0xF0 | amount;
					realDistance = amount * 4;
				} else {
					// Need a normal slide.
					m.param = Math.min(idiv(distance, SLIDE_PER_ROW), 0xDF);
					realDistance = m.param * SLIDE_PER_ROW;
				}
				chn.porta += Math.sign(diff) * realDistance;
			});
		});
	}

	/** Shortens the last pattern and jumps back to the loop start at the end of the song. */
	private writeLoop(lastOrd: number, lastRow: number): void {
		const { snd } = this, { Order } = snd;
		const isEMIDI = this.isEMIDI && !this.isEMIDILoop;
		if(isEMIDI) Order.restartPos = 0;
		const row = this.loopEnd?.row ?? lastRow;
		let ord = this.loopEnd?.ord ?? lastOrd;
		if(ord === D.ORDERINDEX_INVALID) ord = lastOrd;
		const pat = Order.at(ord);
		if(!snd.isPattern(pat)) return;
		const pattern = ord === lastOrd ? snd.resizePattern(pat, row + 1) : snd.Patterns[pat]!;
		if(this.restartRow < 0 || isEMIDI) return;
		pattern.writeEffect(row, D.CMD_PATTERNBREAK, Math.min(this.restartRow, 255), { module: snd });
		if(ord !== lastOrd || Order.restartPos <= 255) pattern.writeEffect(row, D.CMD_POSITIONJUMP, Math.min(Order.restartPos, 255), { module: snd });
	}
}
