// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// List of all pages except the pattern editor.

import type { App, PageId } from './app.ts';
import type { Commands } from './commands.ts';
import { CommentsPage } from './commentspage.ts';
import type { MenuItem } from './dom.ts';
import type { Files } from './files.ts';
import { GeneralPage } from './generalpage.ts';
import { InstrumentPage } from './instrumentpage.ts';
import { PluginPage } from './pluginpage.ts';
import { SamplePage } from './samplepage.ts';

export interface PageContext { app: App; commands: Commands; files: Files }
export interface Page {
	readonly el: HTMLElement;
	/** Items of the edit menu */
	menu?(): MenuItem[];
	/** Called for every frame of the display while the page is visible */
	animate?(): void;
	/** Called after the colours have changed */
	restyle?(): void;
	handleKey?(e: KeyboardEvent): boolean;
	/** Text for the clipboard, or null if the page has copied something itself */
	copyText?(): string | null;
	pasteText?(text: string): void;
	clear?(): void;
}

export const PAGES: readonly { id: PageId; label: string; create: (context: PageContext) => Page }[] = [
	{ id: 'samples', label: 'Samples', create: context => new SamplePage(context) },
	{ id: 'instruments', label: 'Instruments', create: context => new InstrumentPage(context) },
	{ id: 'general', label: 'General', create: context => new GeneralPage(context) },
	{ id: 'plugins', label: 'Plugins', create: context => new PluginPage(context) },
	{ id: 'comments', label: 'Comments', create: context => new CommentsPage(context) },
];
