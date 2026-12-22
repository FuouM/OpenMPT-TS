// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Song message.

import { affects } from './app.ts';
import { attempt, h } from './dom.ts';
import type { Page, PageContext } from './pages.ts';

export class CommentsPage implements Page {
	readonly el: HTMLElement;

	constructor({ app }: PageContext) {
		const text = h('textarea', { class: 'comments', 'aria-label': 'Song message', spellcheck: 'false', placeholder: 'Message to the listeners' });
		// Typing is a single undo step until the text field is left.
		text.addEventListener('input', () => attempt(() => app.doc.setSongProperties({ message: app.encode(text.value) }, { merge: 'comments' })));
		text.addEventListener('blur', () => app.doc.history.endMerge());
		this.el = h('section', { class: 'page', 'aria-label': 'Comments' }, text);
		const update = (): void => {
			if(app.page !== 'comments') return;
			const { hasComments } = app.doc.specs, value = app.text(app.snd.m_songMessage).replace(/\r\n?/g, '\n');
			text.readOnly = !hasComments;
			text.placeholder = hasComments ? 'Message to the listeners' : `The ${app.doc.formatName} format does not support comments. Many musicians use the sample names instead.`;
			if(text.value !== value) text.value = value;
		};
		for(const event of ['document', 'page'] as const) app.on(event, update);
		app.on('change', parts => { if(affects(parts, 'song')) update(); });
	}
}
