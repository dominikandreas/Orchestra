import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { AttachmentInput, processFiles } from '../src/web/attachments.js';

test('resize is opt-in, shared across composers and persisted for subsequent uploads', async () => {
  let decodes = 0;
  let width = 3840;
  let outputSize = 10;
  let dimensions: number[] = [];
  class Screenshot {
    naturalWidth = width;
    naturalHeight = 1080;
    async decode() { decodes++; }
  }
  const env = createJsdomEnv({ globals: { Image: Screenshot } });
  const { dom, host } = env;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  const canvas = dom.window.HTMLCanvasElement.prototype;
  Object.assign(canvas, {
    getContext: () => ({ drawImage() {} }),
    toBlob(this: HTMLCanvasElement, done: BlobCallback, type: string) {
      dimensions = [this.width, this.height];
      done(new dom.window.Blob([new Uint8Array(outputSize)], { type }));
    }
  });
  const file = new File(['x'.repeat(100)], 'screen.png', { type: 'image/png' });
  const input = React.createElement(AttachmentInput, {
    images: [], attachments: [], onAdd() {}, onRemoveAttachment() {}, onRemoveImage() {}
  });
  try {
    await act(async () => root.render(React.createElement('div', null, input, input)));
    const [first, second] = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    assert.match(first.closest('label')!.textContent, /Resize images/);
    assert.equal(first.checked, false);
    const original = (await processFiles([file])).images[0];
    assert.equal(original.mimeType, 'image/png');
    assert.equal(decodes, 0);
    await act(async () => first.click());
    assert.equal(second.checked, true);
    assert.equal(localStorage.getItem('orchestra.resizeImages'), 'true');
    const gif = new File(['GIF89a'], 'animation.gif', { type: 'image/gif' });
    const svg = new File(['<svg/>'], 'vector.svg', { type: 'image/svg+xml' });
    const { images, attachments } = await processFiles([file, gif, svg]);
    assert.equal(decodes, 1);
    assert.deepEqual(dimensions, [1920, 540]);
    assert.equal(images[0].mimeType, 'image/webp');
    assert.equal(images[0].name, 'screen.webp');
    assert.equal(images[0].url, `data:image/webp;base64,${images[0].data}`);
    assert.equal(images[1].mimeType, 'image/gif');
    assert.equal(attachments[0].data, '<svg/>');

    outputSize = 101;
    assert.deepEqual((await processFiles([file])).images[0], original);
    outputSize = 10;
    width = 1920;
    assert.deepEqual((await processFiles([file])).images[0], original);
    width = 3840;
    Object.assign(canvas, { getContext: () => null });
    assert.deepEqual((await processFiles([file])).images[0], original);
    Object.assign(globalThis, { Image: undefined });
    assert.deepEqual((await processFiles([file])).images[0], original);
    await act(async () => second.click());
    assert.equal(first.checked, false);
    assert.equal(localStorage.getItem('orchestra.resizeImages'), 'false');
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});
