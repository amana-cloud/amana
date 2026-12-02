/**
 * Images a message brings, turned into object URLs on the app's own origin.
 *
 * An object URL is served by the app's origin: opened in a tab of its own, an HTML or SVG document
 * behind it would run as the app, next to the person's tokens. Only raster images get one, and with
 * a type of our choosing, so the browser never reads the content as anything else.
 */
const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);

/** The type as a raster image's, or null for anything else (SVG included). */
export function rasterType(type: string | null | undefined): string | null {
  const bare = (type ?? '').split(';')[0].trim().toLowerCase();
  const known = bare === 'image/jpg' || bare === 'image/pjpeg' ? 'image/jpeg' : bare;
  return RASTER.has(known) ? known : null;
}

/** The content as a raster image of the given type, or null when the type is not one. */
export function rasterImage(content: Blob, type: string | null | undefined): Blob | null {
  const raster = rasterType(type);
  return raster ? new Blob([content], { type: raster }) : null;
}
