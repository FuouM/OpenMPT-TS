// Compares converted and saved modules byte by byte with those of the original code (OpenMPT 1.32.13).
// The hashes in converted.json were created by loading a file, converting it with XChangeModType and saving it without an edit history.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { convertModule, Module, saveFormat, type SaveFormat, saveModule } from '../src/index.ts';

const fixture = (name: string): Buffer => readFileSync(new URL(`fixtures/${name}`, import.meta.url));
const converted = JSON.parse(fixture('converted.json').toString()) as Record<string, Partial<Record<SaveFormat, string>>>;

for(const [file, formats] of Object.entries(converted)) {
	for(const format of Object.keys(formats) as SaveFormat[]) {
		test(`${file} to ${format}`, () => {
			const snd = new Module(fixture(file)).soundFile;
			snd.m_fileHistory = [];
			// Only the tracker keeps the colours of channels, and the hashes were created with the library.
			for(const chn of snd.ChnSettings) delete chn.color;
			convertModule(snd, format);
			assert.equal(saveFormat(snd), format);
			assert.equal(createHash('sha256').update(saveModule(snd)).digest('hex'), formats[format]);
		});
	}
	test(`${file} saved, loaded and saved again`, () => {
		const save = (data: Uint8Array): Uint8Array => saveModule(new Module(data).soundFile);
		// The first pass can still drop empty patterns.
		const saved = save(save(fixture(file)));
		assert.equal(save(saved).length, saved.length);
	});
}
