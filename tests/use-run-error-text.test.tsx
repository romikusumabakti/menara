// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { describe, expect, it } from "vitest";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import enMessages from "../messages/en.json";
import idMessages from "../messages/id.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ run, onText }: { run: Run; onText: (v: string) => void }) {
  onText(useRunErrorText()(run));
  return null;
}

type Run = Parameters<ReturnType<typeof useRunErrorText>>[0];

async function textFor(run: Run, locale: "en" | "id" = "en") {
  let text = "";
  const el = document.createElement("div");
  await act(async () => {
    createRoot(el).render(
      <IntlProvider
        locale={locale}
        messages={locale === "en" ? enMessages : idMessages}
        timeZone="UTC"
      >
        <Probe run={run} onText={(v) => (text = v)} />
      </IntlProvider>
    );
  });
  return text;
}

const GiB = 1024 ** 3;

describe("useRunErrorText", () => {
  it("renders the localized sentence with free and needed space", async () => {
    const run = {
      errorMessage: "The disk on Dev 2 (x) is full.",
      errorCode: "diskFull",
      errorParams: {
        server: "Dev 2 server",
        host: "192.0.2.15",
        path: "/var/lib/docker",
        freeBytes: 0.8 * GiB,
        neededBytes: 2 * GiB,
      },
    };
    expect(await textFor(run)).toBe(
      "The disk on Dev 2 server (192.0.2.15) is full: 819.2 MB left in /var/lib/docker; this needs about 2 GB. Free space on the server (ask infra) or delete old backups."
    );
    expect(await textFor(run, "id")).toContain("Disk di Dev 2 server");
  });

  it("renders the short sentence without path or sizes", async () => {
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "diskFull",
        errorParams: { server: "ACME", host: "192.0.2.1" },
      })
    ).toBe(
      "The disk on ACME (192.0.2.1) is full. Free space on the server (ask infra) or delete old backups."
    );
  });

  it("falls back to the stored message for an unknown or missing code", async () => {
    expect(
      await textFor({
        errorMessage: "boom",
        errorCode: "somethingNew",
        errorParams: null,
      })
    ).toBe("boom");
    expect(
      await textFor({
        errorMessage: "boom",
        errorCode: null,
        errorParams: null,
      })
    ).toBe("boom");
    expect(
      await textFor({ errorMessage: null, errorCode: null, errorParams: null })
    ).toBe("");
  });
});
