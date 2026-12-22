// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/InstrumentExtensions.cpp and of the song extensions in soundlib/Load_it.cpp.

import { supportedPlayBehaviour } from '../behaviour.ts';
import { encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import type { ModSample } from '../sample.ts';
import type { SoundFile } from '../module.ts';
import { specificationsOf } from '../specifications.ts';
import { SAVE_VERSION, Writer } from './writer.ts';

const PATTERN_NAME_SIZE = 32, CHANNEL_NAME_SIZE = 20;
/** Number of envelope nodes that fit into the instrument header of IT files */
const IT_ENVELOPE_NODES = 25;

/** All other chunk codes are stored in reverse. */
const FORWARD_CODES: readonly string[] = ['DTFR', 'RSMP', 'CUES', 'SWNG', 'AUTH', 'PTTF', 'CCOL'];
const code = (f: Writer, id: string): void => f.str(FORWARD_CODES.includes(id) ? id : [...id].reverse().join(''));

/** Song message with the line endings that are used in files. */
export const messageBytes = (snd: SoundFile): string => snd.m_songMessage.replace(/\n/g, '\r');

function writeNames(f: Writer, id: string, names: readonly string[], size: number): void {
	const count = names.reduce((last, name, i) => (name ? i + 1 : last), 0);
	if(!count) return;
	f.str(id);
	f.u32(count * size);
	for(const name of names.slice(0, count)) f.field(name, size);
}
export const writePatternNames = (f: Writer, snd: SoundFile): void => writeNames(f, 'PNAM', snd.Patterns.map(p => p?.name ?? ''), PATTERN_NAME_SIZE);
export const writeChannelNames = (f: Writer, snd: SoundFile): void => writeNames(f, 'CNAM', snd.ChnSettings.map(c => c.szName), CHANNEL_NAME_SIZE);

/** Writes all used plugin slots and the plugin assignment of the channels. */
export function writeMixPlugins(f: Writer, snd: SoundFile): void {
	snd.m_MixPlugins.forEach((plugin, i) => {
		if(!plugin?.isValid()) return;
		const EXTRA_SIZE = 16;
		// Playback may have changed the parameters.
		const instance = snd.m_plugins[i], data = instance?.saveParameters() ?? plugin.pluginData;
		f.str(i < 100 ? `FX${String(i).padStart(2, '0')}` : `F${i}`);
		f.u32(128 + 4 + data.length + 4 + EXTRA_SIZE);
		f.u32(plugin.pluginId1);
		f.u32(plugin.pluginId2);
		f.u8(plugin.routingFlags);
		f.u8(plugin.mixMode);
		f.u8(plugin.gain);
		f.u8(0);
		f.u32(plugin.outputRouting);
		f.u32(plugin.shellPluginId);
		f.zeros(12);
		f.field(plugin.name, 32);
		f.field(plugin.libraryName, 64);
		f.u32(data.length);
		f.write(data);
		f.u32(EXTRA_SIZE);
		f.str('DWRT');
		f.f32(plugin.dryRatio);
		f.str('PROG');
		f.u32(instance ? 0xFFFFFFFF : plugin.defaultProgram);
	});
	const count = snd.ChnSettings.reduce((last, chn, i) => (chn.nMixPlugin ? i + 1 : last), 0);
	if(!count) return;
	f.str('CHFX');
	f.u32(count * 4);
	for(const chn of snd.ChnSettings.slice(0, count)) f.u32(chn.nMixPlugin);
}

/** Writes the instrument properties that do not fit into the instrument headers of the given format. */
export function writeInstrumentExtensions(f: Writer, snd: SoundFile, type: number): void {
	const defaults = new ModInstrument();
	const instruments = Array.from({ length: snd.m_nInstruments }, (_, i) => snd.Instruments[i + 1]);
	const property = (id: string, size: number, get: (ins: ModInstrument) => number, isNeeded = (ins: ModInstrument): boolean => get(ins) !== get(defaults)): void => {
		if(!instruments.some(ins => ins && isNeeded(ins))) return;
		code(f, id);
		f.u16(size);
		for(const ins of instruments) f.uint(get(ins ?? defaults), size);
	};
	const envelope = (get: (ins: ModInstrument) => InstrumentEnvelope, sizeId: string, tickId: string, valueId: string): void => {
		const envelopes = instruments.map(ins => get(ins ?? defaults).nodes);
		const maxNodes = envelopes.reduce((max, nodes) => Math.max(max, nodes.length), 0);
		if(maxNodes <= IT_ENVELOPE_NODES) return;
		code(f, sizeId);
		f.u16(4);
		for(const nodes of envelopes) f.u32(nodes.length);
		code(f, tickId);
		f.u16(maxNodes * 2);
		for(const nodes of envelopes) for(let i = 0; i < maxNodes; i++) f.u16(nodes[i]?.tick ?? 0);
		code(f, valueId);
		f.u16(maxNodes);
		for(const nodes of envelopes) for(let i = 0; i < maxNodes; i++) f.u8(nodes[i]?.value ?? 0);
	};

	code(f, 'MPTX');
	property('VR..', 2, ins => ins.nVolRampUp);
	property('MiP.', 1, ins => ins.nMixPlug);
	property('R...', 1, ins => ins.resampling);
	property('PVEH', 1, ins => ins.pluginVelocityHandling);
	property('PVOH', 1, ins => ins.pluginVolumeHandling);
	if(type !== D.MOD_TYPE_XM) {
		property('FO..', 4, ins => ins.nFadeOut, ins => ins.nFadeOut % 32 !== 0 || ins.nFadeOut > 8192);
		// The song header stores a global value, so this is only needed if the instruments differ.
		let prevPWD: number | null = null;
		property('MPWD', 1, ins => ins.midiPWD, ({ midiPWD }) => {
			if((prevPWD !== null && midiPWD !== prevPWD) || midiPWD < 0) return true;
			prevPWD = midiPWD;
			return false;
		});
		property('P...', 4, ins => ins.nPan, ins => (ins.dwFlags & D.INS_SETPANNING) !== 0 && ins.nPan % 4 !== 0);
		property('CS..', 1, ins => ins.nCutSwing);
		property('RS..', 1, ins => ins.nResSwing);
		property('FM..', 1, ins => ins.filterMode);
		const isLocked = (ins: ModInstrument): boolean => ins.pitchToTempoLock !== 0;
		property('PTTL', 2, ins => Math.trunc(ins.pitchToTempoLock / D.TEMPO_FRACT), isLocked);
		property('PTTF', 2, ins => ins.pitchToTempoLock % D.TEMPO_FRACT, isLocked);
	} else {
		property('MC..', 1, ins => ins.nMidiChannel, ins => ins.nMidiChannel === D.MidiMappedChannel);
		// XM can store a MIDI program, but it always has one if there is a MIDI channel.
		property('MP..', 1, ins => ins.nMidiProgram, ins => ins.HasValidMIDIChannel() === (ins.nMidiProgram === 0));
		property('MB..', 2, ins => ins.wMidiBank);
	}
	if(type === D.MOD_TYPE_MPT) {
		envelope(ins => ins.VolEnv, 'VE..', 'VP[.', 'VE[.');
		envelope(ins => ins.PanEnv, 'PE..', 'PP[.', 'PE[.');
		envelope(ins => ins.PitchEnv, 'PiE.', 'PiP[', 'PiE[');
		property('VERN', 1, ins => ins.VolEnv.nReleaseNode);
		property('AERN', 1, ins => ins.PanEnv.nReleaseNode);
		property('PERN', 1, ins => ins.PitchEnv.nReleaseNode);
	}
}

/** Whether any cue points differ from the default ones within the sample. */
export function hasCustomCuePoints(smp: ModSample): boolean {
	if(smp.uFlags & D.CHN_ADLIB) return false;
	return smp.cues.some((cue, i) => {
		const defaultValue = (i + 1) << 11;
		return cue !== defaultValue && (cue < smp.nLength || defaultValue < smp.nLength);
	});
}

/** Writes the song properties that do not fit into the header of the module's format. */
export function writeSongExtensions(f: Writer, snd: SoundFile): void {
	const type = snd.m_nType, specs = specificationsOf(type);
	const order = snd.Order, isXM = type === D.MOD_TYPE_XM, numChannels = snd.GetNumChannels();
	const property = (id: string, size: number, value: number): void => {
		code(f, id);
		f.u16(size);
		f.uint(value, size);
	};
	code(f, 'MPTS');
	const tempo = Math.trunc(order.defaultTempo / D.TEMPO_FRACT), tempoFract = order.defaultTempo % D.TEMPO_FRACT;
	if(tempo > 255) property('DT..', 4, tempo);
	if(tempoFract && specs.hasFractionalTempo) property('DTFR', 4, tempoFract);
	if(isXM || snd.m_nDefaultRowsPerBeat > 255 || snd.m_nDefaultRowsPerMeasure > 255) {
		property('RPB.', 4, snd.m_nDefaultRowsPerBeat);
		property('RPM.', 4, snd.m_nDefaultRowsPerMeasure);
	}
	if(!isXM) property('C...', 2, numChannels);
	if(type & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT) && numChannels > 64) {
		// The IT header only has room for 64 channels.
		code(f, 'ChnS');
		f.u16((numChannels - 64) * 2);
		for(const chn of snd.ChnSettings.slice(64)) {
			f.u8((chn.dwFlags & D.CHN_SURROUND ? 100 : chn.nPan >> 2) | (chn.dwFlags & D.CHN_MUTE ? 0x80 : 0));
			f.u8(chn.nVolume);
		}
	}
	if(snd.m_nTempoMode !== D.TempoMode.Classic) property('TM..', 1, snd.m_nTempoMode);
	property('PMM.', 4, snd.m_nMixLevels);
	if(snd.m_dwCreatedWithVersion) property('CWV.', 4, snd.m_dwCreatedWithVersion);
	property('LSWV', 4, SAVE_VERSION);
	if(isXM || snd.m_nSamplePreAmp > 128) property('SPA.', 4, snd.m_nSamplePreAmp);
	property('VSTV', 4, snd.m_nVSTiVolume);
	if(isXM && snd.m_nDefaultGlobalVolume !== D.MAX_GLOBAL_VOLUME) property('DGV.', 4, snd.m_nDefaultGlobalVolume);
	if(!isXM && order.restartPos) property('RP..', 2, order.restartPos);
	if(snd.m_nResampling !== D.SRCMODE_DEFAULT && specs.hasDefaultResampling) property('RSMP', 4, snd.m_nResampling);
	if(type === D.MOD_TYPE_MPT) {
		for(let i = 1; i <= snd.m_nSamples; i++) {
			const smp = snd.Samples[i];
			if(!smp.nLength || !hasCustomCuePoints(smp)) continue;
			code(f, 'CUES');
			f.u16(2 + smp.cues.length * 4);
			f.u16(i);
			for(const cue of smp.cues) f.u32(cue);
		}
	}
	const swing = snd.m_tempoSwing;
	if(swing.length) {
		code(f, 'SWNG');
		f.u16(2 + swing.length * 4);
		f.u16(swing.length);
		for(const v of swing) f.u32(v);
	}

	// Playback compatibility flags
	const supported = supportedPlayBehaviour(snd.GetBestSaveFormat());
	const bits: number[] = [];
	for(let i = 0; i < D.kMaxPlayBehaviours; i++) {
		if(!snd.m_playBehaviour[i] || !supported[i]) continue;
		while(bits.length <= i >> 3) bits.push(0);
		bits[i >> 3] |= 1 << (i & 7);
	}
	code(f, 'MSF.');
	f.u16(bits.length);
	f.write(bits);

	if(snd.m_songArtist && specs.hasArtistName) {
		const artist = encodeText(snd.m_songArtist, 'utf-8').slice(0, 0xFFFF);
		code(f, 'AUTH');
		f.sizedStr(artist, 2);
	}

	const numColors = snd.ChnSettings.reduce((last, chn, i) => (chn.color === undefined ? last : i + 1), 0);
	if(numColors) {
		code(f, 'CCOL');
		f.u16(numColors * 4);
		for(const { color } of snd.ChnSettings.slice(0, numColors)) f.u32(color === undefined ? 0xFFFFFFFF : color & 0xFFFFFF);
	}
}
