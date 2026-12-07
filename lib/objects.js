/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * The editor's document model and its PDF renderer.
 *
 * Every object is stored in **PDF user-space points**, not screen pixels. That
 * makes the model independent of the zoom level and correct on rotated pages —
 * pdf.js converts both ways with the page viewport, so nothing here has to know
 * about /Rotate at all.
 */

export const OBJECT_TYPES = ["text", "whiteout", "highlight", "rect", "ellipse", "line", "ink", "image"];

let counter = 0;
export const nextId = () => `o${++counter}`;

/** #rrggbb → pdf-lib rgb components. */
export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** Bounding box of an object, in PDF points, as {x, y, w, h} with y at the bottom. */
export function boundsOf(o) {
  switch (o.type) {
    case "text":
      return { x: o.x, y: o.y, w: (o.text.length || 1) * o.size * 0.5, h: o.size };
    case "line":
      return {
        x: Math.min(o.x1, o.x2), y: Math.min(o.y1, o.y2),
        w: Math.abs(o.x2 - o.x1) || 1, h: Math.abs(o.y2 - o.y1) || 1,
      };
    case "ink": {
      const xs = o.points.map((p) => p[0]);
      const ys = o.points.map((p) => p[1]);
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs) || 1, h: Math.max(...ys) - Math.min(...ys) || 1 };
    }
    default:
      return { x: o.x, y: o.y, w: o.w, h: o.h };
  }
}

/** Moves an object by a delta in PDF points. */
export function translate(o, dx, dy) {
  if (o.type === "line") {
    o.x1 += dx; o.x2 += dx; o.y1 += dy; o.y2 += dy;
  } else if (o.type === "ink") {
    o.points = o.points.map(([x, y]) => [x + dx, y + dy]);
  } else {
    o.x += dx; o.y += dy;
  }
}

/**
 * Draws every object onto its page of a pdf-lib document.
 *
 * @param {*} doc            pdf-lib PDFDocument
 * @param {*} objects        model objects, in PDF points
 * @param {*} PDFLib         the pdf-lib namespace
 */
export async function applyObjects(doc, objects, PDFLib) {
  const { StandardFonts, rgb, degrees } = PDFLib;
  if (!objects.length) return;

  const fonts = {
    normal: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
  };
  const pages = doc.getPages();

  for (const o of objects) {
    const page = pages[o.page];
    if (!page) continue;
    const colour = (hex) => rgb(...hexToRgb(hex));
    // Positions are stored in unrotated user space, which is where pdf-lib draws,
    // so they need no adjustment. Orientation does: the author placed the object
    // against a page that pdf.js had already turned by /Rotate, so drawing it flat
    // would come out sideways. The sign was settled by rendering a /Rotate 90 page
    // both ways rather than by reasoning about it.
    const spin = page.getRotation().angle % 360;

    switch (o.type) {
      case "text":
        page.drawText(o.text, {
          x: o.x, y: o.y, size: o.size,
          font: o.bold ? fonts.bold : fonts.normal,
          color: colour(o.color),
          rotate: degrees(spin + (o.rotate || 0)),
        });
        break;

      case "whiteout":
        page.drawRectangle({ x: o.x, y: o.y, width: o.w, height: o.h, color: colour(o.fill || "#ffffff") });
        break;

      case "highlight":
        page.drawRectangle({ x: o.x, y: o.y, width: o.w, height: o.h, color: colour(o.fill || "#ffe14d"), opacity: o.opacity ?? 0.4 });
        break;

      case "rect":
        page.drawRectangle({
          x: o.x, y: o.y, width: o.w, height: o.h,
          borderColor: colour(o.stroke), borderWidth: o.strokeWidth,
          color: o.fill ? colour(o.fill) : undefined,
          opacity: o.fill ? (o.opacity ?? 1) : undefined,
        });
        break;

      case "ellipse":
        page.drawEllipse({
          x: o.x + o.w / 2, y: o.y + o.h / 2, xScale: o.w / 2, yScale: o.h / 2,
          borderColor: colour(o.stroke), borderWidth: o.strokeWidth,
          color: o.fill ? colour(o.fill) : undefined,
          opacity: o.fill ? (o.opacity ?? 1) : undefined,
        });
        break;

      case "line":
        page.drawLine({
          start: { x: o.x1, y: o.y1 }, end: { x: o.x2, y: o.y2 },
          color: colour(o.stroke), thickness: o.strokeWidth,
        });
        break;

      case "ink": {
        if (o.points.length < 2) break;
        // drawSvgPath uses SVG conventions (y grows downward from the anchor), so
        // the anchor sits at the top-left of the page and the points are flipped.
        const { y: boxY, height } = page.getMediaBox();
        const d = o.points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)} ${(height + boxY - y).toFixed(2)}`).join(" ");
        page.drawSvgPath(d, {
          x: 0, y: height + boxY,
          borderColor: colour(o.stroke), borderWidth: o.strokeWidth,
          borderLineCap: 1,
        });
        break;
      }

      case "image": {
        const embed = o.kind === "png" ? await doc.embedPng(o.bytes) : await doc.embedJpg(o.bytes);
        page.drawImage(embed, {
          x: o.x, y: o.y, width: o.w, height: o.h,
          opacity: o.opacity ?? 1,
          rotate: degrees(spin),
        });
        break;
      }
    }
  }
}
