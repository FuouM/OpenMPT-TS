// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Copies of unsaved songs in the browser, for recovering them after a crash (upstream: mptrack/AutoSaver.cpp).

import type { App } from './app.ts';
import { dialog, h, toast } from './dom.ts';
import type { Files } from './files.ts';

const DATABASE = 'openmpt-ts', STORE = 'recovery';
/** Time after the last change, and the longest time during playback, because saving takes a moment */
const DELAY = 4000, PLAYING_DELAY = 30000;

interface Entry { id: string; name: string; extension: string; title: string; time: number; data: Uint8Array }

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error as Error);
	});
}
let database: Promise<IDBDatabase> | null = null;
async function store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
	database ??= (() => {
		const open = indexedDB.open(DATABASE, 1);
		open.onupgradeneeded = () => { open.result.createObjectStore(STORE, { keyPath: 'id' }); };
		return request(open);
	})();
	return (await database).transaction(STORE, mode).objectStore(STORE);
}

export class Autosave {
	/** Every tab has an entry of its own. */
	private readonly id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	private readonly app: App;
	private readonly files: Files;
	private timer = 0;
	private lastSave = 0;
	private hasFailed = false;

	constructor(app: App, files: Files) {
		this.app = app;
		this.files = files;
		// Shows other tabs that the entry is in use, as long as this one exists.
		void navigator.locks?.request(this.lockName(this.id), () => new Promise(() => {}));
		app.on('change', () => this.schedule());
		files.onClean = () => { void this.discard(); };
		document.addEventListener('visibilitychange', () => { if(document.hidden && this.timer) void this.save(); });
	}
	private lockName(id: string): string { return `${DATABASE}-${id}`; }

	private schedule(): void {
		clearTimeout(this.timer);
		const wait = this.app.playback.isPlaying ? Math.max(DELAY, this.lastSave + PLAYING_DELAY - Date.now()) : DELAY;
		this.timer = window.setTimeout(() => { void this.save(); }, wait);
	}
	async save(): Promise<void> {
		const { app } = this;
		clearTimeout(this.timer);
		this.timer = 0;
		if(!app.doc.modified) return;
		this.lastSave = Date.now();
		try {
			app.playback.bufferAhead();
			const entry: Entry = { id: this.id, name: app.fileName, extension: app.doc.specs.fileExtension, title: app.title, time: Date.now(), data: app.doc.save() };
			await request((await store('readwrite')).put(entry));
		} catch(e) {
			// Not available in private windows of some browsers
			if(!this.hasFailed) toast(`Unsaved changes cannot be backed up in this browser. Save your work regularly. (${(e as Error).message})`, 'error');
			this.hasFailed = true;
		}
	}
	async discard(id = this.id): Promise<void> {
		if(id === this.id) {
			clearTimeout(this.timer);
			this.timer = 0;
		}
		try {
			await request((await store('readwrite')).delete(id));
		} catch { /* There is no copy. */ }
	}

	/** Offers songs of tabs that do not exist anymore. */
	async recover(): Promise<void> {
		let entries: Entry[];
		try {
			const held = new Set((await navigator.locks?.query())?.held?.map(lock => lock.name));
			entries = (await request<Entry[]>((await store('readonly')).getAll())).filter(entry => entry.id !== this.id && !held.has(this.lockName(entry.id)));
		} catch {
			return;
		}
		entries.sort((a, b) => b.time - a.time);
		for(const entry of entries) {
			const choice = await dialog('Recover Unsaved Song', [
				h('p', {}, `“${entry.title}” (${entry.name}.${entry.extension}) was not saved before the tracker was closed.`),
				h('p', {}, `The last copy is from ${new Date(entry.time).toLocaleString()}.`),
			], [{ label: 'Delete Copy', value: 'delete', kind: 'danger' }, { label: 'Later', value: 'later' }, { label: 'Recover', value: 'recover', kind: 'primary' }] as const);
			if(choice === 'delete') await this.discard(entry.id);
			if(choice !== 'recover') continue;
			if(!await this.files.openData(entry.data, `${entry.name}.${entry.extension}`)) continue;
			this.app.doc.modified = true;
			this.app.emit('file');
			await this.save();
			await this.discard(entry.id);
			return;
		}
	}
}
