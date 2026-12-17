/**
 * The URL transform the Markdown viewer renders with: react-markdown's own
 * defaults, plus data URLs of the four raster types on an img `src` — the data
 * URLs an encrypted page keeps inside itself (PR 4b). Nothing else passes: no
 * other data type, no SVG. Pure, so node --test runs it without a DOM.
 */

import { defaultUrlTransform } from "react-markdown";
import type { Element } from "hast";

/** `data:image/(png|jpeg|gif|webp);base64,<bytes>` and nothing looser. */
const RASTER_DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

export function rasterDataUrlTransform(
  url: string,
  key: string,
  node: Readonly<Element>,
): string {
  if (key === "src" && node.tagName === "img" && RASTER_DATA_URL.test(url)) return url;
  // The default reads the URL alone (its signature takes one argument), so the
  // key and node only decide whether it runs at all.
  return defaultUrlTransform(url) ?? "";
}
