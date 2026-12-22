// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Main window: menus, playback controls and pages.

import { createSoulWindow, type LayoutPref } from 'soulwindow/runtime';
import { appBar as createAppBar, bottomNav as createBottomNav, icon as createIcon, levelMeter, menuBar as createMenuBar, subTabs } from 'soulwindow/vanilla';
import * as D from '../src/defs.ts';
import { cleanupSong, CLEANUP_PRESETS, renderToSample, SongDocument } from '../src/editor/index.ts';
import { AdjustMode } from '../src/length.ts';
import { App, type PageId, type Settings } from './app.ts';
import { Autosave } from './autosave.ts';
import { chordDialog, splitDialog } from './chorddialog.ts';
import { type Command, Commands } from './commands.ts';
import { alertDialog, attempt, formDialog, h, iconButton, type MenuItem, menuItems, OVERLAYS, slider, toast } from './dom.ts';
import { Files, SONG_TYPES } from './files.ts';
import { keyDialog, showKeys } from './keydialog.ts';
import { MidiInput } from './midi.ts';
import { PAGES } from './pages.ts';
import { PatternPage } from './patternpage.ts';
import { Sidebar } from './sidebar.ts';
import { behaviourDialog, macroDialog, swingDialog } from './songdialogs.ts';
import { SOULWINDOW } from './theme.ts';
import { tuningDialog } from './tuningdialog.ts';

const soul = createSoulWindow(SOULWINDOW);
const app = new App(), commands = new Commands(app.keys), files = new Files(app), midi = new MidiInput();
const pattern = new PatternPage(app, commands);
const otherPages = PAGES.map(({ id, label, create }) => ({ id, label, page: create({ app, commands, files }) }));
const pageList: readonly (readonly [PageId, string])[] = [['pattern', 'Patterns'], ...otherPages.map(p => [p.id, p.label] as const)];

// ---------------------------------------------------------------- Commands

const COMMANDS: Record<string, Command> = {};
function add(group: string, id: string, label: string, keys: string | readonly string[], run: () => unknown, more: Partial<Command> = {}): void {
	COMMANDS[id] = { group, label, keys: typeof keys === 'string' ? (keys ? [keys] : []) : keys, run, ...more };
}
const { settings, playback } = app;
const toggle = (key: 'record' | 'follow' | 'repeat' | 'sidebar') => (): void => app.set({ [key]: !settings[key] });

add('File', 'file.new', 'New…', ['Ctrl+Alt+N', 'Ctrl+N'], () => newSong(), { global: true });
add('File', 'file.open', 'Open…', 'Ctrl+O', () => files.openDialog(), { global: true });
add('File', 'file.save', 'Save', 'Ctrl+S', () => files.save(), { global: true });
add('File', 'file.saveAs', 'Save As…', 'Ctrl+Shift+S', () => files.save(true), { global: true });
add('File', 'file.saveCopy', 'Save a Copy in Another Format…', '', () => files.saveCopy());
add('File', 'file.wav', 'Export Audio (WAV)…', '', () => files.exportWav());
add('File', 'file.midi', 'Export MIDI', '', () => files.exportMidi());
add('File', 'file.import', 'Import Samples or Instruments…', '', () => files.importSamples());

add('Edit', 'edit.undo', 'Undo', 'Ctrl+Z', () => {
	if(!app.doc.undo()) toast('There is nothing to undo.');
}, { enabled: () => app.doc.history.undoName() !== null });
add('Edit', 'edit.redo', 'Redo', ['Ctrl+Y', 'Ctrl+Shift+Z'], () => app.doc.redo(), { enabled: () => app.doc.history.redoName() !== null });

add('Playback', 'play.toggle', 'Play / Stop', 'F5', () => app.togglePlay(), { global: true });
add('Playback', 'play.start', 'Play Song from Start', 'F6', () => app.play('song', 'start'), { global: true });
add('Playback', 'play.cursor', 'Play Song from Cursor', 'Ctrl+F6', () => app.play('song', 'cursor'), { global: true });
add('Playback', 'play.pattern', 'Play Pattern', 'F7', () => app.play('pattern', 'start'), { global: true });
add('Playback', 'play.patternCursor', 'Play Pattern from Cursor', 'Ctrl+F7', () => app.play('pattern', 'cursor'), { global: true });
add('Playback', 'play.stop', 'Stop', ['F8', 'Escape'], () => {
	app.releaseAll();
	playback.stop();
});
add('Playback', 'play.repeat', 'Repeat Song', 'Shift+F11', toggle('repeat'), { checked: () => settings.repeat });
add('Playback', 'play.follow', 'Follow Song', ['ScrollLock', 'Ctrl+Shift+F'], toggle('follow'), { checked: () => settings.follow });
add('Playback', 'play.record', 'Record Notes', 'Ctrl+Space', toggle('record'), { checked: () => settings.record });
add('Playback', 'play.midi', 'MIDI Input', 'F9', async () => {
	await midi.enable(!midi.enabled);
	app.set({ midi: midi.enabled });
}, { checked: () => midi.enabled });
add('Playback', 'play.octaveUp', 'Octave Up', 'Num*', () => app.set({ octave: Math.min(9, settings.octave + 1) }));
add('Playback', 'play.octaveDown', 'Octave Down', 'Num/', () => app.set({ octave: Math.max(0, settings.octave - 1) }));

const PAGE_KEYS: Readonly<Record<PageId, string>> = { general: 'Alt+G', pattern: 'Alt+P', samples: 'Alt+S', instruments: 'Alt+N', plugins: 'Alt+L', comments: 'Alt+C' };
for(const [id, label] of pageList) add('View', `view.${id}`, label, PAGE_KEYS[id], () => app.show(id), { checked: () => app.page === id, global: true });
add('View', 'view.sidebar', 'Song Contents', 'Alt+B', toggle('sidebar'), { checked: () => settings.sidebar });
add('View', 'view.menu', 'Go to Menu Bar', 'Alt+M', () => menuBar.querySelector<HTMLElement>('.daw-menu-btn')?.focus());
add('View', 'view.settings', 'Settings…', 'Ctrl+,', () => settingsDialog());
add('View', 'view.keys', 'Change Keyboard Shortcuts…', '', () => keyDialog(app));
add('Edit', 'edit.chords', 'Chord Editor…', '', () => chordDialog(app));
add('Edit', 'edit.split', 'Split Keyboard…', 'Ctrl+E', () => splitDialog(app), { page: 'pattern' });
add('View', 'view.zoomIn', 'Larger Pattern Font', '', () => app.set({ fontSize: Math.min(24, settings.fontSize + 1) }));
add('View', 'view.zoomOut', 'Smaller Pattern Font', '', () => app.set({ fontSize: Math.max(9, settings.fontSize - 1) }));

add('Song', 'song.convert', 'Convert to Another Format…', '', () => files.convert());
add('Song', 'song.macros', 'Macros…', '', () => macroDialog(app));
add('Song', 'song.tunings', 'Tunings…', '', () => tuningDialog(app), { enabled: () => app.snd.m_nType === D.MOD_TYPE_MPT });
add('Song', 'song.swing', 'Tempo Swing…', '', () => swingDialog(app), { enabled: () => app.snd.m_nType === D.MOD_TYPE_MPT });
add('Song', 'song.behaviour', 'Compatibility Settings…', '', () => behaviourDialog(app));
add('Song', 'song.cleanup', 'Clean Up…', '', () => cleanup());
add('Song', 'song.split', 'Split Subsongs', '', () => { if(!app.doc.splitSubsongs()) toast('The song has no hidden subsongs.'); }, { enabled: () => app.doc.specs.sequencesMax > 1 });
add('Song', 'song.length', 'Song Length', '', () => alertDialog('Song Length', [h('ul', {}, ...app.snd.GetAllSubSongs().map((s, i) =>
	h('li', {}, `Subsong ${i + 1}: ${timeText(s.duration, true)}, starts at order ${s.startOrder}, row ${s.startRow}`)))]));
add('Song', 'song.renderPattern', 'Render Pattern to Sample', '', () => {
	playback.stop();
	const index = renderToSample(app.doc, { orders: [app.order, app.order], interpolation: settings.interpolation });
	app.selectSample(index);
	app.show('samples');
}, { enabled: () => app.snd.Order.at(app.order) === app.pattern });

add('Help', 'help.keys', 'Keyboard Shortcuts', 'F1', () => showKeys(app));
add('Help', 'help.about', 'About OpenMPT-TS', '', () => alertDialog('OpenMPT-TS', [
	h('p', {}, 'A music tracker for the browser, based on a TypeScript port of OpenMPT.'),
	h('p', {}, 'Your songs stay on this computer. Nothing is uploaded.'),
	h('p', {}, 'Copyright © 2004–2026 OpenMPT Project Developers and Contributors, © 1997–2003 Olivier Lapicque. BSD-3-Clause license.'),
]));
commands.add(COMMANDS);
app.loadKeys();

async function newSong(): Promise<void> {
	const v = await formDialog('New Song', { type: { label: 'Type', type: 'select', value: 'mptm', options: SONG_TYPES } }, 'Create', { intro: 'MPTM supports all features. The other formats are for the original trackers and other players.' });
	if(v) await files.newSong(v.type as typeof SONG_TYPES[number][0]);
}
async function cleanup(): Promise<void> {
	const labels = {
		unusedPatterns: 'Remove unused patterns', duplicatePatterns: 'Merge duplicate patterns', sortPatterns: 'Sort patterns by order', unusedSamples: 'Remove unused samples',
		optimizeSamples: 'Optimize samples (remove unused ends, convert mono-compatible stereo)', emptySamples: 'Remove empty sample slots', unusedInstruments: 'Remove unused instruments', unusedPlugins: 'Remove unused plugins',
		unusedChannels: 'Remove unused channels', removeAllPatterns: 'Remove all patterns', removeAllInstruments: 'Convert instruments to samples', resetVariables: 'Reset song properties',
	} as const;
	const fields = Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, { label, type: 'checkbox' as const, value: key in CLEANUP_PRESETS.song }]));
	const v = await formDialog('Clean Up Song', fields, 'Clean Up', { intro: 'You can undo this.' });
	if(!v || !Object.values(v).some(Boolean)) return;
	playback.stop();
	const log = attempt(() => cleanupSong(app.doc, v));
	if(log) void alertDialog('Clean Up Song', log.length ? [h('ul', {}, ...log.map(line => h('li', {}, line)))] : 'There was nothing to clean up.');
}

async function settingsDialog(): Promise<void> {
	const { PRESETS } = soul.kit, accent = soul.accent();
	const v = await formDialog('Settings', {
		theme: { label: 'Theme', type: 'select', value: soul.themePref(), options: [['system', 'As in the system'], ...Object.entries(soul.themes).map(([id, { label }]) => [id, label] as const)] },
		accent: { label: 'Accent colour', type: 'select', value: accent, options: [...PRESETS.map(({ id, label }) => [id, label] as const), ...(PRESETS.some(({ id }) => id === accent) ? [] : [[accent, accent] as const])] },
		display: { label: 'Layout', type: 'select', value: soul.layoutPref(), options: [['auto', 'Automatic'], ['desktop', 'Desktop'], ['mobile', 'Phone'], ['mobile-dense', 'Phone, compact']] },
		fontSize: { label: 'Pattern font size', type: 'number', value: settings.fontSize, min: 9, max: 24 },
		layout: { label: 'Note keys', type: 'select', value: settings.layout, options: [['rows', 'One octave per row of keys (OpenMPT)'], ['piano', 'Like a piano (other trackers)']] },
		noteNames: { label: 'Black keys', type: 'select', value: settings.noteNames, options: [['sharp', 'Sharp (C#)'], ['flat', 'Flat (Db)']] },
		interpolation: { label: 'Interpolation', type: 'select', value: settings.interpolation, options: [['nearest', 'None'], ['linear', 'Linear'], ['cubic', 'Cubic'], ['sinc', 'Sinc (best)']] },
		stereoSeparation: { label: 'Stereo separation (%)', type: 'number', value: settings.stereoSeparation, min: 0, max: 200 },
		previewNotes: { label: 'Play notes while entering them', type: 'checkbox', value: settings.previewNotes },
		continuousScroll: { label: 'Continue in the next pattern at the end', type: 'checkbox', value: settings.continuousScroll },
		defaultVolume: { label: 'Show the default volume of notes', type: 'checkbox', value: settings.defaultVolume },
		hexVolume: { label: 'Hexadecimal volume column', type: 'checkbox', value: settings.hexVolume },
		recordNoteOff: { label: 'Record note ends when keys are released', type: 'checkbox', value: settings.recordNoteOff },
		recordDelay: { label: 'Record the exact time with note delays', type: 'checkbox', value: settings.recordDelay },
		midiVelocity: { label: 'Record the velocity of MIDI keys', type: 'checkbox', value: settings.midiVelocity },
	}, 'Apply');
	if(!v) return;
	const { theme, accent: newAccent, display, ...rest } = v;
	soul.setTheme(theme);
	soul.setAccent(newAccent);
	soul.setLayout(display as LayoutPref);
	app.set({ ...rest, fontSize: Math.round(v.fontSize) } as Partial<Settings>);
}

// ---------------------------------------------------------------- Menu bar

const MENUS: Readonly<Record<string, () => MenuItem[]>> = {
	File: () => commands.menu('file.new', 'file.open', '-', 'file.save', 'file.saveAs', 'file.saveCopy', '-', 'file.import', 'file.wav', 'file.midi'),
	Edit: () => {
		const [undo, redo] = commands.menu('edit.undo', 'edit.redo') as Exclude<MenuItem, '-'>[], { history } = app.doc;
		if(history.undoName()) undo.label = `Undo ${history.undoName()}`;
		if(history.redoName()) redo.label = `Redo ${history.redoName()}`;
		return [undo, redo, '-', ...(app.page === 'pattern' ? [...pattern.menu(), '-' as const, ...commands.menu('pat.selectAll', 'pat.selectChannel', 'pat.selectColumn', '-', 'pat.find', 'pat.findNext', 'pat.goto')]
			: otherPages.find(p => p.id === app.page)?.page.menu?.() ?? [])];
	},
	View: () => commands.menu(...pageList.map(([id]) => `view.${id}`), '-', 'view.sidebar', 'view.zoomIn', 'view.zoomOut', '-', 'view.settings', 'view.keys', 'edit.chords', 'edit.split'),
	Play: () => commands.menu('play.toggle', 'play.start', 'play.cursor', 'play.pattern', 'play.patternCursor', 'pat.playRow', 'play.stop', '-', 'play.repeat', 'play.follow', 'play.record', 'play.midi'),
	Song: () => commands.menu('song.macros', 'song.tunings', 'song.swing', 'song.behaviour', '-', 'song.convert', 'song.cleanup', 'song.split', 'song.renderPattern', '-', 'song.length'),
	Help: () => commands.menu('help.keys', 'help.about'),
};
const title = h('span', { class: 'daw-doc-path' });
const themeButton = iconButton('theme', 'Next theme', () => soul.cycleTheme());
const menuBar = createMenuBar({
	ariaLabel: 'Menu', menus: Object.entries(MENUS).map(([label, items]) => ({ label, items: () => menuItems(items()) })),
	brand: h('span', { class: 'daw-brand sw-desktop-only' }, h('img', { class: 'daw-brand-icon', src: 'icon.svg', alt: '' }), 'OpenMPT-TS'), right: [h('span', { class: 'daw-doc-title sw-desktop-only' }, title), themeButton],
});

// ---------------------------------------------------------------- Playback controls

/** Labels that contain the key of a command, which can change */
const keyTitles: (() => void)[] = [];
function setTitle(el: HTMLElement, id: string, label: string, isName = true): void {
	el.title = commands.withHint(label, id);
	if(isName) el.setAttribute('aria-label', el.title);
}
function keyTitle<E extends HTMLElement>(el: E, id: string, label: string, isName = true): E {
	keyTitles.push(() => setTitle(el, id, label, isName));
	setTitle(el, id, label, isName);
	return el;
}
const press = (id: string, icon: string, label: string, kind = ''): HTMLButtonElement =>
	keyTitle(h('button', { type: 'button', class: `daw-tbtn ${kind}`, onclick: () => commands.run(id) }, createIcon(icon)), id, label);
const playButton = press('play.toggle', 'play-fill', 'Play', 'daw-tbtn-play'), toggles = [
	['repeat', press('play.repeat', 'repeat', 'Repeat the song')], ['follow', press('play.follow', 'arrow-bar-down', 'Follow the song')], ['record', press('play.record', 'record-fill', 'Enter notes in the pattern', 'daw-tbtn-record')],
] as const;
const volume = slider({ min: 0, max: 100, 'aria-label': 'Master volume', title: 'Master volume', oninput: () => app.set({ volume: Number(volume.value) }) });
const meters = [0, 1].map(() => levelMeter({ orientation: 'horizontal', decorative: true }));
const positionField = (label: string): HTMLElement => h('b', { 'data-label': label });
const position = { order: positionField('ORD'), pattern: positionField('PAT'), row: positionField('ROW'), tempo: positionField('BPM'), speed: positionField('SPD'), time: positionField('TIME') };
/** Shows the list of samples and other parts of the song, which covers a part of the page on phones. */
function toggleSidebar(): void {
	if(soul.isMobile()) document.body.classList.toggle('show-sidebar');
	else commands.run('view.sidebar');
}
const transport = h('div', { class: 'daw-transport', role: 'toolbar', 'aria-label': 'Playback' },
	keyTitle(h('button', { type: 'button', class: 'daw-tbtn sw-desktop-only', onclick: toggleSidebar }, createIcon('layout-sidebar')), 'view.sidebar', 'Song contents'),
	h('div', { class: 'daw-transport-group' }, playButton, press('play.pattern', 'skip-start-fill', 'Play the pattern repeatedly'), press('play.stop', 'stop-fill', 'Stop')),
	h('div', { class: 'daw-transport-group' }, ...toggles.map(t => t[1])),
	h('div', { class: 'daw-lcd', role: 'group', 'aria-label': 'Position' }, h('div', { class: 'daw-lcd-glass' }, ...Object.values(position))),
	h('span', { class: 'daw-transport-spacer' }),
	h('div', { class: 'master' }, volume, h('div', { class: 'daw-meter-pair daw-meter-pair--horizontal' }, ...meters)));

const appBar = createAppBar({ class: 'sw-mobile-only', leading: [iconButton('menu', 'Song contents', toggleSidebar)], actions: [iconButton('open', 'Open a song', () => commands.run('file.open')), iconButton('save', 'Save the song', () => commands.run('file.save'))] });
const PAGE_ICONS: Readonly<Record<PageId, string>> = { pattern: 'grid-3x3', samples: 'soundwave', instruments: 'music-note-beamed', general: 'sliders', plugins: 'plug', comments: 'chat-left-text' };
const tabs = subTabs({ class: 'sw-desktop-only', ariaLabel: 'Pages', activeTab: app.page, tabs: pageList.map(([id, label]) => ({ id, label, icon: PAGE_ICONS[id] })), onSwitch: id => app.show(id) });
tabs.querySelectorAll<HTMLElement>('[role=tab]').forEach((el, i) => keyTitle(el, `view.${pageList[i][0]}`, pageList[i][1], false));
const bottomNav = createBottomNav({ class: 'sw-mobile-only', ariaLabel: 'Pages', value: app.page, items: pageList.map(([value, text]) => ({ value, text, icon: PAGE_ICONS[value] })), onChange: id => app.show(id) });
const pages = new Map<PageId, HTMLElement>([['pattern', pattern.el], ...otherPages.map(p => [p.id, p.page.el] as const)]);
const main = h('main', {}, ...pages.values());
const statusText = { format: h('span', { class: 'daw-status-cell' }), info: h('span', { class: 'daw-status-cell daw-status-cell--grow' }), load: h('span', { class: 'daw-status-cell' }) };
const status = h('footer', { class: 'daw-statusbar sw-desktop-only' }, ...Object.values(statusText));
const sidebar = new Sidebar(app, () => { void files.importSamples(); }, () => { void files.importSamples(); });
document.body.append(appBar, menuBar, transport, h('div', { class: 'workspace' }, sidebar.el, h('div', { class: 'content' }, tabs, main)), status, bottomNav);

// ---------------------------------------------------------------- Display

function timeText(seconds: number, tenths = false): string {
	const s = Math.max(0, tenths ? Math.round(seconds * 10) / 10 : Math.floor(seconds));
	return `${Math.floor(s / 60)}:${(s % 60).toFixed(tenths ? 1 : 0).padStart(tenths ? 4 : 2, '0')}`;
}
function updateSettings(): void {
	for(const [key, el] of toggles) {
		el.classList.toggle('daw-on', settings[key]);
		el.setAttribute('aria-pressed', String(settings[key]));
	}
	volume.value = String(settings.volume);
	document.body.classList.toggle('no-sidebar', !settings.sidebar);
}
function updateTitle(): void {
	const { doc } = app;
	title.textContent = `${doc.modified ? '• ' : ''}${app.title}`;
	appBar.setTitle(title.textContent);
	title.title = `${files.fullName}${doc.modified ? ' (changed)' : ''}`;
	document.title = `${doc.modified ? '• ' : ''}${app.title} – OpenMPT-TS`;
	statusText.format.textContent = `${doc.formatName}, ${app.snd.GetNumChannels()} channels`;
}
let songLength = 0, lengthTimer = 0;
/** Playing through the song takes a moment, so this is not done after every edit. */
function updateLength(delay = 600): void {
	clearTimeout(lengthTimer);
	lengthTimer = window.setTimeout(() => {
		if(playback.isPlaying) return updateLength(3000);
		songLength = app.snd.GetLength(AdjustMode.None, { mode: 'none', startOrder: 0, startRow: 0 }).at(-1)?.duration ?? 0;
	}, delay);
}
function updatePage(): void {
	for(const [id, el] of pages) el.hidden = id !== app.page;
	tabs.set(app.page);
	bottomNav.set(app.page);
	document.body.classList.remove('show-sidebar');
}

const levels = [0, 0], shown = new Map<HTMLElement, string>();
function setText(el: HTMLElement, text: string): void {
	if(shown.get(el) === text) return;
	shown.set(el, text);
	el.textContent = text;
}
let wasPlaying = false;
function animate(): void {
	requestAnimationFrame(animate);
	const pos = playback.position(), isPlaying = pos !== null && pos.mode !== 'stopped', { order } = app.doc;
	pattern.animate(pos);
	otherPages.find(p => p.id === app.page)?.page.animate?.();
	setText(position.order, isPlaying && pos.mode !== 'song' ? '–' : `${isPlaying ? pos.order : app.order}/${Math.max(0, order.length - 1)}`);
	setText(position.pattern, String(isPlaying ? pos.pattern : app.pattern));
	setText(position.row, `${isPlaying ? pos.row : app.cursor.row}/${(isPlaying ? app.snd.Patterns[pos.pattern]?.numRows ?? 1 : app.numRows) - 1}`);
	setText(position.tempo, String(Number((isPlaying ? pos.tempo : order.defaultTempo / 10000).toFixed(2))));
	setText(position.speed, String(isPlaying ? pos.speed : order.defaultSpeed));
	setText(position.time, `${isPlaying ? timeText(pos.seconds) : '0:00'}${isPlaying && pos.mode !== 'song' ? '' : ` / ${Number.isFinite(songLength) ? timeText(songLength) : '∞'}`}`);
	const peaks = playback.takePeaks();
	for(const c of [0, 1]) {
		levels[c] = Math.max(peaks[c], levels[c] * 0.92 - 0.002, 0);
		// 48 dB range
		const level = Math.max(0, 1 + Math.log10(Math.max(levels[c], 1e-6)) / 2.4);
		meters[c].set({ level: Math.min(level, 1), clipped: levels[c] > 1 });
	}
	setText(statusText.load, pos ? `${pos.voices} voice${pos.voices === 1 ? '' : 's'}, CPU ${Math.round(playback.load * 100)}%` : '');
	if(isPlaying !== wasPlaying) document.body.classList.toggle('playing', isPlaying);
	wasPlaying = isPlaying;
}

// ---------------------------------------------------------------- Events

app.on('document', () => {
	updateTitle();
	updateLength(50);
});
app.on('change', () => {
	files.changes++;
	updateTitle();
	updateLength();
});
app.on('file', updateTitle);
app.on('settings', () => {
	updateSettings();
	for(const update of keyTitles) update();
	updatePlayButton();
});
app.onShow = updatePage;
const updatePlayButton = (): void => setTitle(playButton, 'play.toggle', playback.isPlaying ? 'Stop' : 'Play');
app.on('playback', () => {
	updatePlayButton();
	playButton.classList.toggle('daw-on', playback.isPlaying);
});
soul.subscribe(() => {
	pattern.view.updateStyle();
	for(const { page } of otherPages) page.restyle?.();
});
playback.onError = message => toast(message, 'error');
midi.onNote = (id, note, vol) => {
	const velocity = settings.midiVelocity ? vol : undefined;
	if(app.page === 'pattern') attempt(() => pattern.enterNote(id, note, velocity));
	else app.press(id, note, { ...(app.page === 'samples' ? { sample: app.sample } : { instr: app.instrument }), volume: velocity === undefined ? undefined : velocity * 4 });
};
midi.onRelease = id => pattern.releaseNote(id);

const TEXT_INPUTS = 'input:not([type=checkbox], [type=range]), textarea, select, [contenteditable]';
document.addEventListener('keydown', e => {
	const target = e.target as HTMLElement, inText = target.matches(TEXT_INPUTS);
	if(document.querySelector(OVERLAYS)) return;
	// Controls use these keys themselves.
	if(!inText && target.matches('button, summary, a, input, [role=listbox]') && !e.ctrlKey && !e.altKey && ['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) return;
	if(inText && e.key === 'Escape') {
		if(app.page === 'pattern') pattern.focus();
		else target.blur();
		return;
	}
	// On some keyboards, this effect is on the same key as a command.
	if(app.page === 'pattern' && e.key === ':' && !inText && pattern.handleKey(e)) return;
	if(commands.handle(e, app.page, inText) || inText) return;
	if(app.page === 'pattern') {
		if(pattern.handleKey(e) || pattern.view.scroller.contains(document.activeElement)) return;
	} else if(otherPages.find(p => p.id === app.page)?.page.handleKey?.(e)) {
		return;
	}
	const note = e.ctrlKey || e.altKey || e.metaKey || e.shiftKey ? 0 : app.noteOfKey(e.code);
	if(!note) return;
	e.preventDefault();
	if(!e.repeat) app.press(e.code, note, app.page === 'samples' ? { sample: app.sample } : { instr: app.instrument || 1 });
});
document.addEventListener('keyup', e => pattern.handleKeyUp(e));
window.addEventListener('blur', () => app.releaseAll());

// Buttons do not take the focus from the pattern when they are clicked, and it returns there from lists.
let lastInputWasPointer = false;
document.addEventListener('pointerdown', () => { lastInputWasPointer = true; }, true);
document.addEventListener('keydown', () => { lastInputWasPointer = false; }, true);
document.addEventListener('mousedown', e => {
	if((e.target as HTMLElement).closest('button') && !(e.target as HTMLElement).closest(`${OVERLAYS}, .daw-menubar`)) e.preventDefault();
});
document.addEventListener('change', e => {
	const el = e.target as HTMLElement;
	if(app.page === 'pattern' && !el.closest(OVERLAYS) && el.matches('select, input[type=range], input[type=checkbox]') && lastInputWasPointer) pattern.focus();
});
document.addEventListener('keydown', e => {
	const el = e.target as HTMLElement;
	if(e.key === 'Enter' && app.page === 'pattern' && el.matches('.sw-spin-input') && !el.closest(OVERLAYS)) pattern.focus();
});

const clipboardEvent = (type: 'copy' | 'cut' | 'paste') => (e: ClipboardEvent): void => {
	if((e.target as HTMLElement | null)?.matches?.(TEXT_INPUTS) || document.querySelector('.ds-modal-backdrop')) return;
	const page = app.page === 'pattern' ? pattern : otherPages.find(p => p.id === app.page)?.page;
	if(!page?.copyText || (type !== 'paste' && !document.getSelection()?.isCollapsed)) return;
	e.preventDefault();
	attempt(() => {
		if(type === 'paste') {
			page.pasteText!(e.clipboardData?.getData('text/plain') ?? '');
			return;
		}
		const text = page.copyText!();
		if(text === null) return;
		app.rememberText(text);
		e.clipboardData?.setData('text/plain', text);
		if(type === 'cut') page.clear!();
	});
};
for(const type of ['copy', 'cut', 'paste'] as const) document.addEventListener(type, clipboardEvent(type));

document.addEventListener('dragover', e => {
	if(!e.dataTransfer?.types.includes('Files')) return;
	e.preventDefault();
	document.body.classList.add('dropping');
});
document.addEventListener('dragleave', e => { if(!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', e => {
	document.body.classList.remove('dropping');
	if(!e.dataTransfer?.files.length) return;
	e.preventDefault();
	void (async () => {
		for(const file of [...e.dataTransfer!.files]) if(!await files.openFile(file)) break;
	})();
});
window.addEventListener('beforeunload', e => { if(app.doc.modified) e.preventDefault(); });

// ---------------------------------------------------------------- Start

app.open(SongDocument.create('mptm'), 'untitled');
const autosave = new Autosave(app, files);
updateSettings();
updatePage();
pattern.focus();
animate();
if(settings.midi) void midi.enable(true);
void autosave.recover();
// For tests and experiments in the console
Object.assign(window, { tracker: { app, commands, files, midi, autosave } });
