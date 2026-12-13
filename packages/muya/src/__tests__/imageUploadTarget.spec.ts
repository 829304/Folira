// @vitest-environment happy-dom

import type Content from '../block/base/content';
import type { IImageActionState, IMuyaOptions } from '../types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Muya } from '../muya';
import { getUploadTargetId } from '../utils';

// An asynchronous image upload only knows the `loading-*` alt marker it started
// from. These tests pin the contract the host relies on: the marker reaches
// `imageAction` as `targetId`, and `Muya.replaceImageByTarget` resolves that
// exact image — out of order, across a document rebuild, and undoably.

const bootedHosts: HTMLElement[] = [];
let originalVersion: string | undefined;
let hadVersion = false;

beforeEach(() => {
    hadVersion = 'MUYA_VERSION' in window;
    originalVersion = window.MUYA_VERSION;
    window.MUYA_VERSION = 'test';
});

afterEach(() => {
    while (bootedHosts.length)
        bootedHosts.pop()!.remove();
    if (hadVersion)
        window.MUYA_VERSION = originalVersion as string;
    else
        delete (window as Partial<Window>).MUYA_VERSION;
});

function bootMuya(markdown: string, options: Partial<IMuyaOptions> = {}): Muya {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const muya = new Muya(host, { markdown, ...options } as ConstructorParameters<typeof Muya>[1]);
    muya.init();
    bootedHosts.push(muya.domNode);
    return muya;
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function loadingTargets(muya: Muya): string[] {
    return Array.from(muya.domNode.querySelectorAll<HTMLElement>('span.mu-inline-image'))
        .map(wrapper => wrapper.getAttribute('data-id'))
        .filter((id): id is string => id !== null);
}

async function waitForLoadingTargets(muya: Muya, count: number): Promise<string[]> {
    let targets: string[] = [];
    await vi.waitFor(() => {
        targets = loadingTargets(muya);
        expect(targets).toHaveLength(count);
    });
    return targets;
}

function placeCaretAtEnd(muya: Muya): Content {
    const block = muya.editor.scrollPage!.firstContentInDescendant()!;
    block.setCursor(block.text.length, block.text.length, true);
    muya.editor.activeContentBlock = block;
    return block;
}

describe('image upload target', () => {
    it('keeps target ids unique even when the in-process counter restarts', () => {
        const ids = new Set(Array.from({ length: 500 }, () => getUploadTargetId()));
        expect(ids.size).toBe(500);
        for (const id of ids)
            expect(id).toMatch(/^loading-/);
    });

    it('resolves two same-src uploads out of order onto their own image', async () => {
        const pending: Array<{ state: IImageActionState; resolve: (src: string) => void }> = [];
        const imageAction = vi.fn((state: IImageActionState) => new Promise<string>((resolve) => {
            pending.push({ state, resolve });
        }));
        const muya = bootMuya('start\n', { imageAction });

        placeCaretAtEnd(muya);
        const firstPaste = muya.pasteImage('/tmp/same.png');
        await vi.waitFor(() => expect(pending).toHaveLength(1));

        placeCaretAtEnd(muya);
        const secondPaste = muya.pasteImage('/tmp/same.png');
        await vi.waitFor(() => expect(pending).toHaveLength(2));

        const secondTarget = pending[1].state.targetId!;
        const firstTarget = pending[0].state.targetId!;
        expect(firstTarget).not.toBe(secondTarget);
        // Both placeholders rendered; insertion order need not match call order.
        const targets = await waitForLoadingTargets(muya, 2);
        expect([...targets].sort()).toEqual([firstTarget, secondTarget].sort());

        // Resolve the later upload first; only its own placeholder may change.
        pending[1].resolve('assets/second.png');
        await secondPaste;
        muya.flush();

        let markdown = muya.getMarkdown();
        expect(markdown).toContain('![](assets/second.png)');
        expect(markdown).toContain(`![${firstTarget}](/tmp/same.png)`);
        expect(markdown).not.toContain('assets/first.png');

        pending[0].resolve('assets/first.png');
        await firstPaste;
        muya.flush();

        markdown = muya.getMarkdown();
        expect(markdown).toContain('![](assets/first.png)');
        expect(markdown).toContain('![](assets/second.png)');
        expect(markdown).not.toContain('loading-');
    });

    it('replaces a host-saved local src while the upload is still pending', async () => {
        const upload = deferred<string>();
        const muya = bootMuya('start\n', { imageAction: () => upload.promise });
        placeCaretAtEnd(muya);
        const done = muya.pasteImage('/tmp/original.png');
        const [target] = await waitForLoadingTargets(muya, 1);

        // The host preserves the local copy for display while the upload is in
        // flight and keeps the marker alt, so the image stays targetable.
        expect(
            muya.replaceImageByTarget(target, { src: 'assets/local-copy.png', alt: target }),
        ).toBe(true);
        muya.flush();
        expect(muya.getMarkdown()).toContain(`![${target}](assets/local-copy.png)`);
        expect(await waitForLoadingTargets(muya, 1)).toEqual([target]);

        // The still-pending imageAction can finalize through the same target.
        upload.resolve('assets/remote.png');
        await done;
        muya.flush();
        expect(muya.getMarkdown()).toContain('![](assets/remote.png)');
        expect(muya.getMarkdown()).not.toContain('loading-');
    });

    it('keeps a manual source edit when both the local preview and final result arrive late', async () => {
        const upload = deferred<string>();
        const muya = bootMuya('start\n', { imageAction: () => upload.promise });
        placeCaretAtEnd(muya);
        const done = muya.pasteImage('/tmp/original.png');
        const [target] = await waitForLoadingTargets(muya, 1);
        muya.setContent(`![${target}](manual.png "new title")\n`);
        await waitForLoadingTargets(muya, 1);
        const acceptSource = (src: string) => src === '/tmp/original.png';
        expect(muya.replaceImageByTarget(target, { src: 'assets/local.png', alt: target, acceptSource })).toBe(false);
        expect(muya.replaceImageByTarget(target, { src: 'https://cdn/old.png', alt: 'original', acceptSource })).toBe(true);
        upload.resolve('https://cdn/old.png');
        await done;
        muya.flush();
        expect(muya.getMarkdown()).toContain('![original](manual.png "new title")');
    });

    it('preserves a title edited while the upload is pending', async () => {
        const muya = bootMuya('![loading-mu-title](/tmp/pending.png "Draft (v2)")\n');
        await waitForLoadingTargets(muya, 1);

        expect(muya.replaceImageByTarget('loading-mu-title', {
            src: 'assets/final.png',
            alt: 'shot',
            preserveTitle: true,
        })).toBe(true);
        muya.flush();

        expect(muya.getMarkdown()).toContain('![shot](assets/final.png "Draft (v2)")');
    });

    it('returns false after the host finalizes the image with its final alt', async () => {
        const upload = deferred<string>();
        const muya = bootMuya('start\n', { imageAction: () => upload.promise });
        placeCaretAtEnd(muya);
        const done = muya.pasteImage('/tmp/original.png');
        const [target] = await waitForLoadingTargets(muya, 1);

        // Finalizing drops the loading marker: the target is consumed.
        expect(muya.replaceImageByTarget(target, { src: 'assets/final.png', alt: 'shot' })).toBe(true);
        muya.flush();
        expect(muya.getMarkdown()).toContain('![shot](assets/final.png)');
        expect(muya.replaceImageByTarget(target, { src: 'assets/other.png' })).toBe(false);

        // The late upload result must not overwrite the finalized image.
        upload.resolve('assets/remote.png');
        await done;
        muya.flush();
        expect(muya.getMarkdown()).toContain('![shot](assets/final.png)');
        expect(muya.getMarkdown()).not.toContain('assets/remote.png');
    });

    it('keeps a target addressable after setContent rebuilds the document', async () => {
        const muya = bootMuya('![loading-mu-target](/tmp/pending.png)\n');
        await waitForLoadingTargets(muya, 1);

        muya.setContent(muya.getMarkdown());
        expect(await waitForLoadingTargets(muya, 1)).toEqual(['loading-mu-target']);

        expect(
            muya.replaceImageByTarget('loading-mu-target', { src: 'assets/final.png', alt: 'done' }),
        ).toBe(true);
        muya.flush();

        expect(muya.getMarkdown()).toContain('![done](assets/final.png)');
        expect(muya.getMarkdown()).not.toContain('loading-');
    });

    it('finishes a pending upload after the document is rebuilt with the same target', async () => {
        const upload = deferred<string>();
        const muya = bootMuya('start\n', { imageAction: () => upload.promise });
        placeCaretAtEnd(muya);
        const done = muya.pasteImage('/tmp/pending.png');
        const [target] = await waitForLoadingTargets(muya, 1);
        muya.flush();

        // The rebuild replaces the block instance captured by the paste; only
        // the target marker survives.
        muya.setContent(muya.getMarkdown());
        expect(await waitForLoadingTargets(muya, 1)).toEqual([target]);

        upload.resolve('assets/final.png');
        await done;
        muya.flush();

        expect(muya.getMarkdown()).toContain('![](assets/final.png)');
        expect(muya.getMarkdown()).not.toContain('loading-');
    });

    it('returns false once the target is gone or already replaced', async () => {
        const muya = bootMuya('![loading-mu-gone](/tmp/pending.png)\n');
        await waitForLoadingTargets(muya, 1);

        expect(muya.replaceImageByTarget('missing-target', { src: 'assets/none.png' })).toBe(false);
        expect(muya.replaceImageByTarget('loading-mu-gone', { src: 'assets/first.png' })).toBe(true);
        muya.flush();
        // Omitted alt/title default to empty, matching Format.replaceImage.
        expect(muya.getMarkdown()).toContain('![](assets/first.png)');

        // The replacement consumed the loading marker.
        expect(muya.replaceImageByTarget('loading-mu-gone', { src: 'assets/second.png' })).toBe(false);

        muya.setContent('replacement');
        muya.flush();
        expect(muya.getMarkdown()).toContain('replacement');
        expect(muya.replaceImageByTarget('loading-mu-gone', { src: 'assets/third.png' })).toBe(false);
    });

    it('records one undoable edit that restores the previous image', async () => {
        const muya = bootMuya('![loading-mu-undo](/tmp/pending.png)\n');
        await waitForLoadingTargets(muya, 1);

        expect(muya.replaceImageByTarget('loading-mu-undo', { src: 'assets/final.png' })).toBe(true);
        muya.flush();
        expect(muya.getMarkdown()).toContain('![](assets/final.png)');

        muya.undo();
        expect(muya.getMarkdown()).toContain('![loading-mu-undo](/tmp/pending.png)');
        expect(muya.getMarkdown()).not.toContain('assets/final.png');
    });
});
