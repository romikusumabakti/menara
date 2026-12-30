// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, expect, it, vi } from "vitest";
import type { MessageSubject } from "@/web/api/assistant";
import { SubjectLabel } from "@/web/components/assistant/subject-chip";
import messages from "../messages/en.json";

vi.mock("@/i18n/navigation", () => ({ Link: () => null }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;

afterEach(() => act(() => root.unmount()));

// This build can be what an update rolls back to, with chats a later version
// wrote: a kind it does not know must not take the chat down.
it.each([
  ["1.4.0", "1.4.0"],
  ["", ""],
])(
  "a subject of an unknown kind shows its label (%j)",
  async (label, shown) => {
    const subject = {
      kind: "release",
      label,
      runKind: null,
      href: null,
      deleted: false,
    } as unknown as MessageSubject;
    root = createRoot(container);
    await act(async () =>
      root.render(
        <IntlProvider locale="en" messages={messages}>
          <SubjectLabel subject={subject} />
        </IntlProvider>
      )
    );
    expect(container.textContent).toBe(shown);
  }
);
