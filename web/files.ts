// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Opening, saving and exporting files.

import { progressBar } from 'soulwindow/vanilla';
import { EditError, exportMidi, importInstrument, importSample, isInstrumentFile, type NewSongType, normalizeAudio, readInstrumentFile, readSampleFile, renderableParts, type RenderOptions, SongDocument, SongRenderer } from '../src/editor/index.ts';
import { encodeWav, type SaveFormat } from '../src/index.ts';
import type { App } from './app.ts';
import { alertDialog, attempt, dialog, formDialog, h, toast } from './dom.ts';

/** The part of the File System Access API that is used here; not all browsers have it. */
interface FileHandle {
	readonly name: string;
	createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }>;
}
type SavePicker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<FileHandle>;

export const SONG_TYPES: readonly (readonly [NewSongType, string])[] = [
	['mptm', 'OpenMPT Module (MPTM)'], ['it', 'Impulse Tracker (IT)'], ['xm', 'FastTracker 2 (XM)'], ['s3m', 'Scream Tracker 3 (S3M)'],
	['mod', 'ProTracker MOD (Amiga)'], ['mod-pc', 'FastTracker MOD (PC)'],
];
export const SAVE_FORMATS: readonly (readonly [SaveFormat, string])[] = SONG_TYPES.slice(0, 5) as readonly (readonly [SaveFormat, string])[];

const baseName = (name: string): string => name.replace(/\.[^.]*$/, '') || name;
const extensionOf = (name: string): string => /\.([^.]*)$/.exec(name)?.[1].toLowerCase() ?? '';

/** Offers data as a download. */
export function download(data: Uint8Array, name: string, type = 'application/octet-stream'): void {
	const url = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type }));
	h('a', { href: url, download: name }).click();
	setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Asks for files. The result is empty if the dialog was cancelled. */
export function pickFiles({ multiple = false, accept }: { multiple?: boolean; accept?: string } = {}): Promise<File[]> {
	return new Promise(resolve => {
		const input = h('input', { type: 'file', multiple, accept, class: 'file-input', 'aria-hidden': 'true', tabindex: '-1' });
		const done = (): void => {
			input.remove();
			resolve([...input.files ?? []]);
		};
		input.addEventListener('change', done);
		input.addEventListener('cancel', done);
		document.body.append(input);
		input.click();
	});
}

/** Shows the progress of an operation that is done in steps. `step` returns the completed part, or null when it is finished. Returns false if it was cancelled. */
async function withProgress(title: string, step: () => number | null): Promise<boolean> {
	const bar = progressBar({ value: 0, ariaLabel: title }), text = h('p', { 'aria-live': 'off' }, '0%'), finished = new AbortController();
	let cancelled = false;
	const closed = dialog(title, [bar, text], [{ label: 'Cancel', value: true }], { signal: finished.signal }).then(() => { cancelled = true; });
	try {
		for(let last = performance.now(); !cancelled;) {
			const part = step();
			if(part === null) return true;
			if(performance.now() - last < 40) continue;
			bar.set(part);
			text.textContent = `${Math.min(100, Math.round(part * 100))}%`;
			await new Promise(resolve => setTimeout(resolve));
			last = performance.now();
		}
		return false;
	} finally {
		finished.abort();
		await closed;
	}
}

export class Files {
	private readonly app: App;
	private handle: FileHandle | null = null;
	/** Called after the changes have been saved or discarded */
	onClean: () => void = () => {};

	constructor(app: App) { this.app = app; }

	get fullName(): string { return `${this.app.fileName}.${this.app.doc.specs.fileExtension}`; }

	/** Asks what to do with unsaved changes. Returns false if the current song must be kept. */
	async confirmClose(): Promise<boolean> {
		if(!this.app.doc.modified) return true;
		const choice = await dialog('Unsaved Changes', [h('p', {}, `“${this.app.title}” has changes that have not been saved.`)], [
			{ label: 'Cancel', value: 'cancel' }, { label: 'Discard Changes', value: 'discard', kind: 'danger' }, { label: 'Save', value: 'save', kind: 'primary' },
		] as const);
		if(choice === 'save') return this.save();
		return choice === 'discard';
	}
	private show(doc: SongDocument, name: string): void {
		this.handle = null;
		this.app.open(doc, name);
		this.app.emit('file');
		this.onClean();
	}

	async newSong(type: NewSongType): Promise<void> {
		if(await this.confirmClose()) attempt(() => this.show(SongDocument.create(type), 'untitled'));
	}
	async openDialog(): Promise<void> {
		const [file] = await pickFiles();
		if(file) await this.openFile(file);
	}

	/** Opens a module. Sample and instrument files are added to the current song. */
	async openFile(file: File): Promise<boolean> {
		let data: Uint8Array;
		try {
			data = new Uint8Array(await file.arrayBuffer());
		} catch {
			void alertDialog('Cannot Open File', `“${file.name}” cannot be read. It may have been moved, or it is a folder.`);
			return false;
		}
		return this.openData(data, file.name);
	}
	async openData(data: Uint8Array, name: string): Promise<boolean> {
		// These files can also be loaded as a module, but that is rarely wanted.
		const magic = String.fromCharCode(...data.subarray(0, 4), ...data.subarray(8, 12));
		if(magic === 'RIFFWAVE' && this.importSampleData(data, name)) return true;
		let doc: SongDocument;
		try {
			doc = SongDocument.load(data);
		} catch(e) {
			if(this.importSampleData(data, name)) return true;
			void alertDialog('Cannot Open File', data.length
				? `“${name}” is not a module, sample or instrument in a supported format, or it is damaged. (${(e as Error).message})`
				: `“${name}” is empty.`);
			return false;
		}
		if(!await this.confirmClose()) return false;
		this.show(doc, baseName(name));
		const { snd } = doc;
		if(extensionOf(name) !== doc.specs.fileExtension && snd.originalFormatName) toast(`${snd.originalFormatName} has been converted to ${doc.formatName} for editing.`);
		return true;
	}

	// ---------------------------------------------------------------- Samples and instruments

	/** Adds a sample or instrument file to the song, or replaces the given one. */
	importSampleData(data: Uint8Array, name: string, target?: { sample?: number; instrument?: number }): boolean {
		const { app } = this, { doc, snd } = app, options = { charset: snd.charset };
		const isInstrument = isInstrumentFile(data) && target?.sample === undefined;
		const source = isInstrument ? readInstrumentFile(data, options) : readSampleFile(data, options);
		if(!source) return false;
		if(isInstrument) {
			attempt(() => {
				const index = doc.edit('Import Instrument', ['song', 'sample:*', 'instrument:*', 'pattern:*'], () => {
					if(!snd.m_nInstruments && !doc.specs.instrumentsMax) throw new EditError(`The ${doc.formatName} format does not support instruments.`);
					const slot = target?.instrument ?? doc.insertInstrument({ sample: 0 });
					importInstrument(doc, slot, source);
					return slot;
				});
				app.selectInstrument(index);
				app.show('instruments');
			});
			return true;
		}
		attempt(() => {
			const index = doc.edit('Import Sample', ['sample:*', 'instrument:*'], () => {
				const slot = target?.sample ?? doc.insertSample();
				importSample(doc, slot, source);
				if(!snd.Samples[slot].name) snd.Samples[slot].name = app.encode(baseName(name)).slice(0, doc.specs.sampleNameLengthMax);
				if(target?.instrument) snd.Instruments[target.instrument]!.Keyboard.fill(slot);
				return slot;
			});
			app.selectSample(index);
			app.show('samples');
		});
		return true;
	}
	async importSamples(target?: { sample?: number; instrument?: number }): Promise<void> {
		const files = await pickFiles({ multiple: target === undefined });
		for(const file of files) {
			const ok = this.importSampleData(new Uint8Array(await file.arrayBuffer()), file.name, target);
			if(!ok) toast(`“${file.name}” is not a sample or instrument in a supported format. Raw data can be imported with Sample > Import Raw Data.`, 'error');
		}
	}

	// ---------------------------------------------------------------- Saving

	private async write(data: Uint8Array, handle: FileHandle): Promise<void> {
		const file = await handle.createWritable();
		await file.write(data);
		await file.close();
	}
	/** Asks for a file if the browser supports it. Returns null if it was cancelled, and false if there is no such dialog. */
	private async pickTarget(name: string): Promise<FileHandle | null | false> {
		const pick = (window as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
		if(!pick) return false;
		try {
			return await pick.call(window, { suggestedName: name, types: [{ description: 'Module', accept: { 'application/octet-stream': [`.${extensionOf(name)}`] } }] });
		} catch(e) {
			return (e as Error).name === 'AbortError' ? null : false;
		}
	}

	/** Returns whether the song has been saved. */
	async save(saveAs = false): Promise<boolean> {
		const { app } = this, { doc } = app;
		try {
			let handle: FileHandle | null | false = !saveAs && this.handle && extensionOf(this.handle.name) === doc.specs.fileExtension ? this.handle : null;
			handle ||= await this.pickTarget(this.fullName);
			if(handle === null) return false;
			const data = doc.save(), count = this.changes;
			if(handle) {
				await this.write(data, handle);
				this.handle = handle;
				app.fileName = baseName(handle.name);
			} else {
				download(data, this.fullName);
			}
			// The song may have been changed while the file was written.
			if(count === this.changes) {
				doc.markSaved();
				this.onClean();
			}
			app.emit('file');
			toast(`“${handle ? handle.name : this.fullName}” has been saved.`);
			return true;
		} catch(e) {
			void alertDialog('Cannot Save File', `The song has not been saved. ${(e as Error).message} Try to save it with another name or in another folder.`);
			return false;
		}
	}
	/** Number of edits, to notice changes during asynchronous operations */
	changes = 0;

	/** Saves a copy in another format. The current song is not changed. */
	async saveCopy(): Promise<void> {
		const { app } = this, { doc } = app;
		const v = await formDialog('Save a Copy', {
			format: { label: 'Format', type: 'select', value: doc.specs.fileExtension, options: SAVE_FORMATS },
			compat: { label: 'For the original tracker (without OpenMPT extensions; IT and XM only)', type: 'checkbox', value: false },
		}, 'Save…', { intro: 'The song that is being edited stays as it is.' });
		if(!v) return;
		const result = attempt(() => {
			const copy = SongDocument.load(doc.save()), warnings = v.format === copy.specs.fileExtension ? [] : copy.convert(v.format as SaveFormat);
			return { data: copy.save({ compat: v.compat }), warnings };
		});
		if(!result) return;
		if(result.warnings.length && !await this.confirmWarnings(v.format, result.warnings, 'Save Anyway')) return;
		const name = `${app.fileName}.${v.format}`, handle = await this.pickTarget(name);
		if(handle === null) return;
		try {
			if(handle) await this.write(result.data, handle);
			else download(result.data, name);
			toast(`“${handle ? handle.name : name}” has been saved.`);
		} catch(e) {
			toast(`The copy has not been saved. ${(e as Error).message}`, 'error');
		}
	}
	private async confirmWarnings(format: string, warnings: readonly string[], ok: string): Promise<boolean> {
		return await dialog(`Conversion to ${format.toUpperCase()}`, [h('p', {}, 'Some features are not available in this format:'), h('ul', {}, ...warnings.map(w => h('li', {}, w)))],
			[{ label: 'Cancel', value: false }, { label: ok, value: true, kind: 'primary' }]) === true;
	}
	/** Changes the format of the song that is being edited. */
	async convert(): Promise<void> {
		const { doc } = this.app;
		const v = await formDialog('Convert Song', { format: { label: 'New format', type: 'select', value: doc.specs.fileExtension, options: SAVE_FORMATS } }, 'Convert', { intro: 'Features that the new format does not support are removed. You can undo this.' });
		if(!v || v.format === doc.specs.fileExtension) return;
		const warnings = attempt(() => doc.convert(v.format as SaveFormat));
		if(!warnings) return;
		this.app.emit('file');
		if(warnings.length && !await this.confirmWarnings(v.format, warnings, 'Keep')) doc.undo();
		this.app.emit('file');
	}

	// ---------------------------------------------------------------- Export

	async exportWav(): Promise<void> {
		const { app } = this, { doc, snd } = app, last = Math.max(0, snd.Order.length - 1);
		const v = await formDialog('Export Audio', {
			rate: { label: 'Sample rate', type: 'select', value: '48000', options: [['44100', '44100 Hz'], ['48000', '48000 Hz'], ['88200', '88200 Hz'], ['96000', '96000 Hz']] },
			format: { label: 'Format', type: 'select', value: 'int16', options: [['int16', '16 bit'], ['float32', '32 bit floating point']] },
			sequence: { label: 'Subsong', type: 'select', value: String(snd.currentSequence), options: snd.Sequences.map((seq, i) => [String(i), `${i + 1}: ${app.text(seq.name) || 'untitled'}`]), hidden: snd.Sequences.length < 2 },
			parts: { label: 'Files', type: 'select', value: 'song', options: [['song', 'Whole song in one file'], ['channel', 'One file per channel'], ['instrument', 'One file per instrument']] },
			part: { label: 'Only a part of the order list', type: 'checkbox', value: false },
			first: { label: 'First order', type: 'number', value: 0, min: 0, max: last },
			last: { label: 'Last order', type: 'number', value: last, min: 0, max: last },
			repeat: { label: 'Repetitions', type: 'number', value: 0, min: 0, max: 100 },
			normalize: { label: 'Normalize (use the full volume range)', type: 'checkbox', value: false },
		}, 'Export', { check: x => (x.part && x.last < x.first ? 'The last order must not be before the first one.' : null) });
		if(!v) return;
		app.playback.stop();
		const rate = Number(v.rate), options: RenderOptions = {
			sampleRate: rate, interpolation: app.settings.interpolation, sequence: Number(v.sequence), repeatCount: v.repeat, orders: v.part ? [v.first, v.last] : undefined,
		};
		const jobs: { name: string; options: RenderOptions }[] = v.parts === 'song' ? [{ name: app.fileName, options }]
			: renderableParts(doc, v.parts as 'channel' | 'instrument').map(({ index, name }) => {
				const number = v.parts === 'channel' ? index + 1 : index;
				return { name: `${app.fileName} - ${v.parts} ${String(number).padStart(2, '0')}${name ? ` ${app.text(name).replace(/[\\/:*?"<>|]/g, '_').trim()}` : ''}`, options: { ...options, [v.parts]: index } };
			});
		if(!jobs.length) return toast('There is nothing to export. All channels are empty or muted.', 'error');
		try {
			let index = 0, renderer: SongRenderer | null = null, chunks: Float32Array[] = [];
			const finished = await withProgress('Exporting Audio', () => {
				if(index >= jobs.length) return null;
				renderer ??= new SongRenderer(snd, jobs[index].options);
				const chunk = renderer.read(8192);
				if(chunk) {
					chunks.push(chunk);
					return (index + renderer.frames / Math.max(renderer.totalFrames, 1)) / jobs.length;
				}
				const audio = new Float32Array(renderer.frames * 2);
				let pos = 0;
				for(const c of chunks) {
					audio.set(c, pos);
					pos += c.length;
				}
				chunks = [];
				renderer = null;
				if(v.normalize) normalizeAudio(audio);
				download(encodeWav(audio, rate, v.format as 'int16' | 'float32'), `${jobs[index].name}.wav`, 'audio/wav');
				return ++index / jobs.length;
			});
			toast(finished ? (jobs.length === 1 ? `“${jobs[0].name}.wav” has been exported.` : `${jobs.length} files have been exported.`) : 'The export has been cancelled.');
		} catch(e) {
			toast(`The audio has not been exported. ${(e as Error).message}`, 'error');
		}
	}
	exportMidi(): void {
		attempt(() => {
			download(exportMidi(this.app.snd), `${this.app.fileName}.mid`, 'audio/midi');
			toast(`“${this.app.fileName}.mid” has been exported.`);
		});
	}
}
