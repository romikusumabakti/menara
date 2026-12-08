// A minimal one-page PDF writer for the demo fixture report: a bold title and
// lines of Helvetica text, with a correct cross-reference table so any reader
// opens it. ASCII text only (the standard fonts' WinAnsi encoding).

const escapePdf = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);

export function textPdf(title: string, lines: readonly string[]): Uint8Array {
  const body = [
    "BT",
    "/F2 16 Tf",
    "56 780 Td",
    `(${escapePdf(title)}) Tj`,
    "/F1 11 Tf",
    "16 TL",
    "0 -12 Td",
    ...lines.map((line) => `T* (${escapePdf(line)}) Tj`),
    "ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  if (/[^\x20-\x7e\n]/.test(out)) throw new Error("PDF text must be ASCII");
  return new TextEncoder().encode(out);
}
