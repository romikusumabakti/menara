import { describe, expect, it } from "vitest";
import { MailpitError } from "@/lib/mailpit/client";
import { mailpitErrorResponse } from "@/lib/mailpit/download";

describe("mailpitErrorResponse", () => {
  it("passes 404 through", () => {
    expect(mailpitErrorResponse(new MailpitError("gone", 404)).status).toBe(
      404
    );
  });

  it("maps other Mailpit failures to 502", async () => {
    const res = mailpitErrorResponse(new MailpitError("ECONNREFUSED"));
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("ECONNREFUSED");
  });

  it("hides unexpected errors behind 500", async () => {
    const res = mailpitErrorResponse(new Error("db password is hunter2"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("hunter2");
  });
});
