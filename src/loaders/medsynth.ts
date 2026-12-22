// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the synthesiser script conversion in soundlib/Load_med.cpp.

import { Event, fixupJumpTarget, type SynthEvent } from '../instrumentsynth.ts';
import type { FileReader } from '../util.ts';

/** Converts the volume or waveform table of a synthesised instrument. */
export function convertMEDSynthScript(chunk: FileReader, speed: number, hold: number, decay: number, isVolume: boolean): SynthEvent[] {
	const events: SynthEvent[] = [Event.SetStepSpeed(speed, true)];
	if(hold && isVolume) events.push(Event.MED_HoldDecay(hold, decay));

	const entryFromByte: [offset: number, index: number][] = [];
	while(chunk.canRead(1)) {
		const scriptPos = chunk.position;
		entryFromByte.push([scriptPos, events.length]);
		events.push(Event.JumpMarker(scriptPos));
		const b = chunk.u8();
		switch(b) {
		case 0xFF: // END - End sequence
		case 0xFB: // HLT - Halt
			events.push(Event.StopScript());
			break;
		case 0xFE: // JMP - Jump
			events.push(Event.Jump(chunk.u8()));
			break;
		case 0xFD: // ARE - End arpeggio definition
			break;
		case 0xFC: { // ARP - Begin arpeggio definition
			const firstEvent = events.length;
			while(chunk.canRead(1)) {
				const note = chunk.u8();
				if(note >= 0x80) break;
				events.push(Event.MED_DefineArpeggio(note, 0));
			}
			if(events.length > firstEvent) events[firstEvent].u16 = events.length - firstEvent;
			break;
		}
		case 0xFA: // JWV / JWS - Jump waveform / volume sequence
			events.push(Event.MED_JumpScript(isVolume ? 1 : 0, chunk.u8()));
			break;
		case 0xF7: //  -  / VWF - Set vibrato waveform
			if(!isVolume) events.push(Event.MED_SetEnvelope(chunk.u8(), true, false));
			break;
		case 0xF6: // EST / RES - ? / reset pitch
			if(!isVolume) events.push(Event.Puma_PitchRamp(0, 0, 0));
			break;
		case 0xF5: // EN2 / VBS - Looping envelope / set vibrato speed
			events.push(isVolume ? Event.MED_SetEnvelope(chunk.u8(), true, true) : Event.MED_SetVibratoSpeed(chunk.u8()));
			break;
		case 0xF4: // EN1 - VBD - One shot envelope / set vibrato depth
			events.push(isVolume ? Event.MED_SetEnvelope(chunk.u8(), false, true) : Event.MED_SetVibratoDepth(chunk.u8()));
			break;
		case 0xF3: // CHU - Change volume / pitch up speed
			events.push(isVolume ? Event.MED_SetVolumeStep(chunk.u8()) : Event.MED_SetPeriodStep(chunk.u8()));
			break;
		case 0xF2: // CHD - Change volume / pitch down speed
			events.push(isVolume ? Event.MED_SetVolumeStep(-chunk.u8()) : Event.MED_SetPeriodStep(-chunk.u8()));
			break;
		case 0xF1: // WAI - Wait
			events.push(Event.Delay(Math.max(chunk.u8(), 1) - 1));
			break;
		case 0xF0: // SPD - Set Speed
			events.push(Event.SetStepSpeed(chunk.u8(), false));
			break;
		default:
			if(!isVolume) events.push(Event.MED_SetWaveform(b));
			else if(b <= 64) events.push(Event.MED_SetVolume(b));
		}
	}
	for(const event of events) fixupJumpTarget(event, entryFromByte);
	return events;
}
