type Uint8ArrayWithBase64 = Uint8ArrayConstructor & {
  fromBase64?: (base64: string) => Uint8Array;
};

export function createPdfPreviewUrl(base64: string): string {
  const ctor = Uint8Array as Uint8ArrayWithBase64;
  let bytes: Uint8Array;
  if (typeof ctor.fromBase64 === "function") {
    bytes = ctor.fromBase64(base64);
  } else {
    const binary = globalThis.atob(base64);
    const length = binary.length;
    bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
  }
  // The host's web Blob accepts binary parts. React Native's Blob types omit them.
  const BrowserBlob = globalThis.Blob as unknown as new (
    parts: Uint8Array[], options: { type: string },
  ) => Blob;
  return URL.createObjectURL(new BrowserBlob([bytes], { type: "application/pdf" }));
}
