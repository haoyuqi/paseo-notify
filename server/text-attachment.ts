import { isUtf8 } from "node:buffer";
import { parseStrictJson } from "./strict-json.ts";
import type { AttachmentSubtype } from "../shared/attachments.ts";

function invalid(): never {
  throw new Error("Invalid text attachment");
}

// Single pass, no materialized rows. Quoted cells may span lines or contain doubled quotes.
function validateTable(text: string, separator: string) {
  let width = 0;
  let rows = 0;
  let i = 0;
  while (i < text.length) {
    if (++rows > 100_000) invalid();
    let columns = 0;
    for (;;) {
      if (++columns > 1024) invalid();
      const start = i;
      if (text[i] === '"') {
        i++;
        for (;;) {
          if (i >= text.length) invalid();
          if (text[i++] !== '"') continue;
          if (text[i] !== '"') break;
          i++;
        }
      } else {
        while (i < text.length && text[i] !== separator && text[i] !== "\r" && text[i] !== "\n") {
          if (text[i++] === '"') invalid();
        }
      }
      if (i - start > 65_536) invalid();
      if (text[i] !== separator) break;
      i++;
    }
    if (width && columns !== width) invalid();
    width = columns;
    if (i === text.length) break;
    if (text[i] === "\r") {
      i++;
      if (text[i] === "\n") i++;
    } else if (text[i] === "\n") i++;
    else invalid();
  }
}

export function validateText(subtype: AttachmentSubtype, bytes: Buffer) {
  if (!isUtf8(bytes)) invalid();
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) invalid();
  // Even an entirely ASCII PDF must never be treated as a text preview.
  if (text.slice(0, 1024).includes("%PDF-")) invalid();
  switch (subtype) {
    case "json": parseStrictJson(text); return;
    case "csv": return validateTable(text, ",");
    case "tsv": return validateTable(text, "\t");
    case "txt":
    case "log":
    case "markdown": return;
    default: invalid();
  }
}

// Back up to the start of a split character so even the final page is nonempty.
// Each read includes up to three preceding bytes and one byte past the page.
export function decodeTextPage(bytes: Buffer, start: number, pageBytes: number): string {
  function boundary(i: number) {
    while (i > 0 && i < bytes.length && (bytes[i] & 0xc0) === 0x80) i--;
    return i;
  }
  const page = bytes.subarray(boundary(start), boundary(start + pageBytes));
  if (!isUtf8(page)) invalid();
  return page.toString("utf8");
}
