// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Notes from MIDI devices.

import * as D from '../src/defs.ts';
import { toast } from './dom.ts';

export class MidiInput {
	private access: MIDIAccess | null = null;
	/** The volume is from 1 to 64. */
	onNote: (id: string, note: number, volume: number) => void = () => {};
	onRelease: (id: string) => void = () => {};
	onStateChange: () => void = () => {};
	enabled = false;

	async enable(on: boolean): Promise<void> {
		if(on && !navigator.requestMIDIAccess) return toast('This browser does not support MIDI devices.', 'error');
		if(on && !this.access) {
			try {
				this.access = await navigator.requestMIDIAccess();
			} catch {
				return toast('The browser does not allow access to MIDI devices. You can change this in the site settings of the browser.', 'error');
			}
			this.access.addEventListener('statechange', () => this.connect());
		}
		this.enabled = on;
		this.connect();
		this.onStateChange();
		if(on) {
			const names = [...this.access!.inputs.values()].map(input => input.name ?? 'unnamed device');
			toast(names.length ? `MIDI input: ${names.join(', ')}` : 'MIDI input is on, but no device is connected. It is used as soon as you connect it.');
		}
	}
	private connect(): void {
		for(const input of this.access?.inputs.values() ?? []) input.onmidimessage = this.enabled ? e => { if(e.data) this.receive(e.data); } : null;
	}
	/** Handles a MIDI message. */
	receive([status, data1, data2]: Uint8Array): void {
		const type = status & 0xF0, id = `midi${data1}`;
		if(type === 0x90 && data2) this.onNote(id, data1 + D.NOTE_MIN, Math.max(1, Math.round((data2 * 64) / 127)));
		else if(type === 0x80 || type === 0x90) this.onRelease(id);
	}
}
