// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DocumentTocRail } from "@/components/document-toc";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.IntersectionObserver ??= class {
    observe() {}
    disconnect() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
});

let container: HTMLDivElement;
let body: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function setBody(...titles: string[]) {
  body.innerHTML = titles
    .map((title) => `<h2 id="${title.toLowerCase()}">${title}</h2>`)
    .join("");
}

async function render(docKey: string) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <DocumentTocRail docKey={docKey} />
      </IntlProvider>
    );
  });
}

function setup() {
  body = document.createElement("div");
  body.id = "doc-body";
  container = document.createElement("div");
  document.body.append(body, container);
  root = createRoot(container);
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  body.remove();
});

describe("DocumentTocRail", () => {
  it("re-reads headings when the document changes", async () => {
    setup();
    setBody("Alpha", "Beta");
    await render("doc-1:t1");
    expect(container.textContent).toContain("Alpha");

    setBody("Gamma", "Delta");
    await render("doc-2:t1");
    expect(container.textContent).toContain("Gamma");
    expect(container.textContent).toContain("Delta");
    expect(container.textContent).not.toContain("Alpha");
  });

  it("keeps the rail to its content height so the TOC stays sticky", async () => {
    setup();
    setBody("Alpha", "Beta");
    await render("doc-1:t1");
    const aside = container.querySelector("aside");
    expect(aside?.className).toContain("self-start");
    expect(aside?.querySelector(".sticky")).not.toBeNull();
  });
});
