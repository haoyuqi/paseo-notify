// The same registry drives wire validation, authorization and preview routing.
export const attachmentFormats = [
  { category: "image", subtype: "png", mime: "image/png", extensions: [".png"] },
  { category: "image", subtype: "jpeg", mime: "image/jpeg", extensions: [".jpg", ".jpeg", ".jpe", ".jfif"] },
  { category: "pdf", subtype: "pdf", mime: "application/pdf", extensions: [".pdf"] },
  { category: "text", subtype: "txt", mime: "text/plain", extensions: [".txt"] },
  { category: "text", subtype: "log", mime: "text/plain", extensions: [".log"] },
  { category: "text", subtype: "json", mime: "application/json", extensions: [".json"] },
  { category: "text", subtype: "csv", mime: "text/csv", extensions: [".csv"] },
  { category: "text", subtype: "tsv", mime: "text/tab-separated-values", extensions: [".tsv"] },
  { category: "text", subtype: "markdown", mime: "text/markdown", extensions: [".md", ".markdown"] },
] as const;

export type AttachmentFormat = (typeof attachmentFormats)[number];
export type AttachmentSubtype = AttachmentFormat["subtype"];
export const attachmentMimes = [...new Set(attachmentFormats.map((format) => format.mime))];

export function attachmentFormat(file: { name: string; mime: string }, legacy = false) {
  const name = file.name.toLowerCase();
  return attachmentFormats.find((format) =>
    format.mime === file.mime && (
      (legacy && format.category !== "text") ||
      format.extensions.some((extension) => name.endsWith(extension))
    ),
  );
}
