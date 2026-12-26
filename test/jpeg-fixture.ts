// Synthetic gray blocks. Each Huffman table has one single-bit code for zero.
export function grayJpeg(width = 16, height = 8, progressive = false) {
  const segment = (marker: number, data: number[]) => [255, marker, 0, data.length + 2, ...data];
  const table = (id: number) => [id, 1, ...Array(16).fill(0)];
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  function scan(first: number, last: number) {
    const bits = blocks * (progressive ? 1 : 2);
    const entropy = Buffer.alloc(Math.ceil(bits / 8));
    entropy[entropy.length - 1] = (1 << (entropy.length * 8 - bits)) - 1;
    return [...segment(218, [1, 1, 0, first, last, 0]), ...entropy];
  }
  return Buffer.from([
    255, 216, ...segment(254, [...Buffer.from("Synthetic metadata")]),
    ...segment(219, [0, ...Array(64).fill(1)]),
    ...segment(progressive ? 194 : 192, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 17, 0]),
    ...segment(196, [...table(0), ...table(16)]),
    ...(progressive ? [...scan(0, 0), ...scan(1, 63)] : scan(0, 63)), 255, 217,
  ]);
}
