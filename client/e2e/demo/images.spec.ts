import { expect, test } from '@playwright/test';

/**
 * What a message's images may become on the app's origin (src/images.ts): raster images, with a
 * type of our choosing, and nothing else.
 */

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('keeps raster images, typed as such, and drops HTML and SVG parts', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/images.ts';
    const { rasterImage } = await import(/* @vite-ignore */ path);
    const of = (type: string) => (rasterImage(new Blob(['x']), type) as Blob | null)?.type ?? null;
    return {
      png: of('image/png'),
      jpeg: of('IMAGE/JPG; name=photo.jpg'),
      webp: of('image/webp'),
      html: of('text/html'),
      svg: of('image/svg+xml'),
      xhtml: of('application/xhtml+xml'),
      none: of(''),
    };
  });
  expect(result).toEqual({
    png: 'image/png',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    html: null,
    svg: null,
    xhtml: null,
    none: null,
  });
});
