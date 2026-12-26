import assert from "node:assert/strict";
import { encodeRgbPng } from "../../server/png.ts";

function buildFixturePdf() {
  const objects = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>" },
    { id: 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>" },
    { id: 4, body: "<< /Length 48 >>\nstream\nBT /F1 20 Tf 72 700 Td (Client E2E PDF Page 1) Tj ET\nendstream" },
    { id: 5, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>" },
    { id: 6, body: "<< /Length 48 >>\nstream\nBT /F1 20 Tf 72 700 Td (Client E2E PDF Page 2) Tj ET\nendstream" },
    { id: 7, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets[obj.id] = Buffer.byteLength(pdf);
    pdf += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objects.length; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1").toString("base64");
}

const samplePdfBase64 = buildFixturePdf();

// Keep the submitter credential out of all client processes.
for (const sensitive of [false, true]) {
  const response = await fetch(`http://127.0.0.1:${process.env.PASEO_NOTIFY_TEST_HTTP_PORT}/v1/notifications`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.PASEO_NOTIFY_FIXTURE_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: sensitive ? "Private report" : "Build completed",
      body: sensitive ? "Synthetic detail only" : "Synthetic summary",
      silent: true,
      sensitive,
      ...(!sensitive ? {
        clickBehavior: "conversation",
        attachments: [{
          name: "build-report.pdf",
          mime: "application/pdf",
          base64: samplePdfBase64,
        }, {
          name: "chart.png",
          mime: "image/png",
          base64: encodeRgbPng(Buffer.alloc(16 * 9 * 4, 255), 16, 9).toString("base64"),
        }],
      } : {}),
    }),
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).status, "accepted");
}
