// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Character sets of module files, from src/mpt/string_transcode/transcode.hpp and common/mptString.cpp.

const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00A0';
const WINDOWS_1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ\u00A0¡¢£¤¥¦§¨©ª«¬\u00AD®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
const LATIN1 = '\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008A\u008B\u008C\u008D\u008E\u008F\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009A\u009B\u009C\u009D\u009E\u009F\u00A0¡¢£¤¥¦§¨©ª«¬\u00AD®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
const AMIGA = '\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008A\u008B\u008C\u008D\u008E\u008F\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009A\u009B\u009C\u009D\u009E\u009F\u00A0¡¢£¤¥¦§¨©ª«¬–®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
const RISC_OS = '€Ŵŵ◰\u{1FBC0}Ŷŷ\uFFFD⇦⇨⇩⇧…™‰•‘’‹›“”„–—−Œœ†‡\uFB01\uFB02\u00A0¡¢£¤¥¦§¨©ª«¬\u00AD®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
const ATARI_ST = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥ßƒáíóúñÑªº¿⌐¬½¼¡«»ãõØøœŒÀÃÕ¨´†¶©®™ĳĲאבגדהוזחטיכלמנסעפצקרשתןךםףץ§∧∞αβΓπΣσµτΦΘΩδ∮φ∈∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²³¯';

/** `*_no_c1` replaces the control characters from 0x80 to 0x9F. */
export type Charset = 'cp437' | 'cp437ams' | 'cp437ams2' | 'windows-1252' | 'latin1' | 'latin1_no_c1' | 'amiga_no_c1' | 'risc_os' | 'atari_st' | 'utf-8';

const noC1 = (table: string): string => '\uFFFD'.repeat(32) + table.slice(32);
const TABLES: Readonly<Record<Exclude<Charset, 'utf-8'>, readonly string[]>> = {
	cp437: [...CP437], cp437ams: [...CP437], cp437ams2: [...CP437], 'windows-1252': [...WINDOWS_1252], latin1: [...LATIN1],
	latin1_no_c1: [...noC1(LATIN1)], amiga_no_c1: [...noC1(AMIGA)], risc_os: [...RISC_OS], atari_st: [...ATARI_ST],
};

/** Differences to ASCII below 0x80. */
const LOW: Readonly<Partial<Record<Charset, Readonly<Record<number, string>>>>> = {
	cp437ams: { 0: ' ', 4: 'ä', 6: 'å', 14: 'Ä', 15: 'Å', 20: 'ö', 25: 'Ö', 127: '⌂' },
	cp437ams2: { ...Object.fromEntries([...' ©√·0123456789ABCDEF §          '].map((c, i) => [i, c])), 127: '⌂' },
	amiga_no_c1: { 127: '▒' },
};

/** Everything after an incomplete sequence is considered invalid. */
function decodeUTF8(bytes: string): string {
	let out = '', left = 0, code = 0;
	for(let i = 0; i < bytes.length; i++) {
		const c = bytes.charCodeAt(i);
		if(left === 0) {
			left = c < 0xC0 ? 0 : c < 0xE0 ? 1 : c < 0xF0 ? 2 : c < 0xF8 ? 3 : 0;
			code = c & (0x3F >> left);
			if(!left) out += c < 0x80 ? bytes[i] : '\uFFFD';
			continue;
		}
		if((c & 0xC0) !== 0x80) {
			out += '\uFFFD';
			left = Infinity;
		}
		code = (code << 6) | (c & 0x3F);
		if(--left === 0) out += code > 0x10FFFF || (code >= 0xD800 && code < 0xE000) ? '\uFFFD' : String.fromCodePoint(code);
	}
	return left ? out + '\uFFFD' : out;
}

/** Module strings are kept as byte strings (one char per byte) until displayed. */
export function decodeText(bytes: string, charset: Charset): string {
	if(charset === 'utf-8') return decodeUTF8(bytes);
	const table = TABLES[charset], low = LOW[charset];
	let out = '';
	for(let i = 0; i < bytes.length; i++) {
		const c = bytes.charCodeAt(i);
		out += c >= 0x80 ? table[c - 0x80] : low?.[c] ?? bytes[i];
	}
	return out;
}

/** Byte string for text; characters that do not exist in the character set become question marks. */
export function encodeText(text: string, charset: Charset): string {
	if(charset === 'utf-8') return Array.from(new TextEncoder().encode(text), b => String.fromCharCode(b)).join('');
	const table = TABLES[charset];
	let out = '';
	for(const c of text) {
		const index = c.charCodeAt(0) < 0x80 ? -1 : table.indexOf(c);
		out += c.charCodeAt(0) < 0x80 ? c : index >= 0 && c !== '\uFFFD' ? String.fromCharCode(0x80 + index) : '?';
	}
	return out;
}
