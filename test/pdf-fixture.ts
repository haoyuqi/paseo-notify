export function buildSyntheticPdf(
  pageTexts: readonly string[],
  pageSize: { width: number; height: number } = { width: 612, height: 792 },
): Buffer {
  const objects: Array<{ id: number; body: string }> = [];
  const pageIds: number[] = [];
  const fontObjId = 3 + pageTexts.length * 2;
  for (let i = 0; i < pageTexts.length; i += 1) {
    const pageObjId = 3 + i * 2;
    const contentObjId = 4 + i * 2;
    pageIds.push(pageObjId);
    const escaped = pageTexts[i]!.replace(/[()\\]/g, "\\$&");
    const stream = `BT /F1 20 Tf 72 ${Math.max(72, pageSize.height - 96)} Td (${escaped}) Tj ET`;
    objects.push({
      id: pageObjId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageSize.width} ${pageSize.height}] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    });
    objects.push({
      id: contentObjId,
      body: `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    });
  }
  const all = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageTexts.length} >>` },
    ...objects,
    { id: fontObjId, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of all) {
    offsets[obj.id] = Buffer.byteLength(pdf);
    pdf += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${all.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= all.length; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${all.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
