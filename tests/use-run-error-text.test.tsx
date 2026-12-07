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

  it("says what a failed restore swap left behind", async () => {
    const swap = (state: string) => ({
      errorMessage: "Swapping the restored database in failed",
      errorCode: "restoreSwapFailed",
      errorParams: { state },
    });
    expect(await textFor(swap("restored"))).toContain(
      "the original database is live again"
    );
    expect(await textFor(swap("unchanged"))).toContain(
      "the original database is unchanged"
    );
    expect(await textFor(swap("unknown"))).toContain(
      "Check the server's databases"
    );
    expect(await textFor(swap("restored"), "id")).toContain(
      "database asli aktif kembali"
    );
  });

  it("names the database blocking a restore", async () => {
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreNameReserved",
        errorParams: { name: "acme__previous" },
      })
    ).toBe(
      "A database named acme__previous already exists and is not a previous copy Menara recorded, so the restore did not start. Rename or remove it first."
    );
  });

  it("words a stopped or redelivered database run, and an unsafe backup folder", async () => {
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreNeedsReview",
        errorParams: { database: "", artifacts: [], reason: "interrupted" },
      })
    ).toContain("Menara's worker stopped while this run was in progress");
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreNeedsReview",
        errorParams: { database: "acme", artifacts: [], reason: "rerun" },
      })
    ).toContain("it was not repeated");
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreNeedsReview",
        errorParams: {
          database: "acme",
          artifacts: ["acme_previous_20261205101500.sql.gz"],
          reason: "unfinished",
        },
      })
    ).toBe(
      "The previous version acme_previous_20261205101500.sql.gz of acme was saved by a restore that did not finish, so acme may be half restored. Restoring again would replace that saved version. Use Undo restore to go back to it, or delete the previous version first if you no longer need it."
    );
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "unsafeBackupFolder",
        errorParams: {},
      })
    ).toContain("backup folder is not a safe place");
  });

  it("renders the other restore refusals", async () => {
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreNeedsReview",
        errorParams: {
          database: "acme",
          artifacts: ["acme__previous", "acme__retiring"],
        },
      })
    ).toBe(
      "acme does not exist, but acme__previous, acme__retiring still do. The restore did not start, so they are not buried under a new acme. Restore the previous version or remove them first."
    );
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreLocationBusy",
        errorParams: { database: "acme" },
      })
    ).toBe(
      "Another restore, undo or delete of acme is running. Try again when it has finished."
    );
    expect(
      await textFor(
        {
          errorMessage: "x",
          errorCode: "restoreDumpUnsupported",
          errorParams: { statement: "CREATE DATABASE" },
        },
        "id"
      )
    ).toContain("Dump berisi CREATE DATABASE");
  });

  it("renders a busy swap and a lost lock", async () => {
    expect(
      await textFor({
        errorMessage: "x",
        errorCode: "restoreSwapBusy",
        errorParams: { database: "acme", attempts: 5 },
      })
    ).toBe(
      "acme stayed busy: sessions kept reconnecting through 5 attempts to swap the restored database in, so acme is unchanged. Stop the application or try again."
    );
    expect(
      await textFor(
        {
          errorMessage: "x",
          errorCode: "restoreLocationLockLost",
          errorParams: { database: "acme" },
        },
        "id"
      )
    ).toContain("Kunci pada acme hilang");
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

describe("useRunErrorText: previous copy hint", () => {
  it("adds the way to make room when a previous copy is known", async () => {
    const run = {
      errorMessage: "x",
      errorCode: "diskFull",
      errorParams: {
        server: "ACME",
        host: "192.0.2.1",
        previousCopyBytes: 3 * GiB,
      },
    };
    expect(await textFor(run)).toBe(
      "The disk on ACME (192.0.2.1) is full. Free space on the server (ask infra) or delete old backups. Delete the previous copy (3 GB) to make room."
    );
    expect(await textFor(run, "id")).toContain("3 GB");
  });
});
