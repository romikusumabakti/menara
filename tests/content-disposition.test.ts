import { describe, expect, it } from "vitest";
import { attachmentDisposition } from "@/lib/content-disposition";

describe("attachmentDisposition", () => {
  it("is always an attachment with an RFC 5987 filename", () => {
    expect(attachmentDisposition("invoice.pdf")).toBe(
      "attachment; filename*=UTF-8''invoice.pdf"
    );
  });

  it("encodes non-ASCII and header-breaking characters", () => {
    expect(attachmentDisposition('fac"tura\r\nñ.pdf')).toBe(
      "attachment; filename*=UTF-8''fac%22tura%0D%0A%C3%B1.pdf"
    );
  });

  it("encodes what the header's grammar does not take, and half a surrogate pair", () => {
    expect(attachmentDisposition("it's (1)*\ud83d.pdf")).toBe(
      "attachment; filename*=UTF-8''it%27s%20%281%29%2A%EF%BF%BD.pdf"
    );
  });
});
