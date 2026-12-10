export function createPdfPreviewUrl(base64: string): string {
  const binary = globalThis.atob(base64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  // The host's web Blob accepts binary parts. React Native's Blob types omit them.
  const BrowserBlob = globalThis.Blob as unknown as new (
    parts: Uint8Array[], options: { type: string },
  ) => Blob;
  return URL.createObjectURL(new BrowserBlob([bytes], { type: "application/pdf" }));
}
