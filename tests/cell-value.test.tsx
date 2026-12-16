// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import enMessages from "../messages/en.json";
import {
  CellValue,
  ColumnHeaderLabel,
} from "../web/routes/$locale/_app/-components/env/db-client/cell-value";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={enMessages}>
        {node}
      </IntlProvider>
    );
  });
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("CellValue", () => {
  it("shows a plain value in tabular mono", async () => {
    await render(<CellValue cell="abc" />);
    const span = container.querySelector("span");
    expect(span?.textContent).toBe("abc");
    expect(span?.classList.contains("font-mono")).toBe(true);
    expect(span?.classList.contains("tabular-nums")).toBe(true);
    expect(span?.classList.contains("truncate")).toBe(true);
  });

  it("shows a number in tabular mono", async () => {
    await render(<CellValue cell={42} />);
    expect(container.querySelector("span")?.className).toContain("font-mono");
  });

  it("keeps NULL italic, muted and out of mono", async () => {
    await render(<CellValue cell={null} />);
    const span = container.querySelector("span");
    expect(span?.textContent).toBe("NULL");
    expect(span?.classList.contains("italic")).toBe(true);
    expect(span?.classList.contains("font-mono")).toBe(false);
  });

  it("keeps the new-row default italic and out of mono", async () => {
    await render(<CellValue cell="x" isNewDefault />);
    const span = container.querySelector("span");
    expect(span?.textContent).toBe("default");
    expect(span?.classList.contains("italic")).toBe(true);
    expect(span?.classList.contains("font-mono")).toBe(false);
  });
});

describe("ColumnHeaderLabel", () => {
  it("sets the column name in mono and the type apart", async () => {
    await render(
      <ColumnHeaderLabel name="created_at" type="timestamp">
        <span data-testid="icon" />
      </ColumnHeaderLabel>
    );
    const label = container.querySelector('[data-slot="data-column-header"]');
    expect(label?.classList.contains("font-mono")).toBe(true);
    expect(
      label?.querySelector(".sr-only")?.classList.contains("font-mono")
    ).toBe(false);
  });
});
