// @vitest-environment happy-dom

import type Content from '../block/base/content';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Muya } from '../muya';

const bootedHosts: HTMLElement[] = [];
let originalVersion: string | undefined;
let hadVersion = false;
type CaretDocument = Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

const caretDocument = document as CaretDocument;
const originalCaret = caretDocument.caretRangeFromPoint;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
    caretDocument.caretRangeFromPoint = originalCaret;
});

afterEach(() => {
    while (bootedHosts.length)
        bootedHosts.pop()!.remove();
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
    caretDocument.caretRangeFromPoint = originalCaret;
});

function bootMuya(markdown: string): Muya {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown });
    muya.init();
    bootedHosts.push(muya.domNode);
    return muya;
}

function firstBlock(muya: Muya): Content {
    return muya.editor.scrollPage!.firstContentInDescendant()!;
}

describe('setCursorByPoint', () => {
    it('places the caret at the text node under the drop point', () => {
        const muya = bootMuya('alpha paragraph\n');
        const block = firstBlock(muya);
        const node = block.domNode;
        if (!node)
            throw new Error('The first block was not mounted');
        const content = node.matches('.mu-content') ? node : node.querySelector('.mu-content');
        const text = content && document.createTreeWalker(content, NodeFilter.SHOW_TEXT).nextNode();
        if (!text)
            throw new Error('Missing caret text node');
        const range = document.createRange();
        range.setStart(text, 2);
        caretDocument.caretRangeFromPoint = () => range;

        expect(muya.setCursorByPoint(40, 30)).toBe(true);
        expect(block.getCursor()?.start.offset).toBe(2);
    });

    it('refuses a point outside editable content', () => {
        const muya = bootMuya('alpha paragraph\n');
        caretDocument.caretRangeFromPoint = () => null;

        expect(muya.setCursorByPoint(10, 10)).toBe(false);
    });
});
