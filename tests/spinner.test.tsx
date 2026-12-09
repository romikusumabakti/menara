// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { Spinner } from "@/components/ui/spinner";
import idMessages from "../messages/id.json";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(ui: React.ReactNode, locale = "id", messages = idMessages) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <IntlProvider locale={locale} messages={messages}>
        {ui}
      </IntlProvider>
    );
  });
  return container.querySelector("svg") as SVGElement;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("Spinner", () => {
  it("is a status with the translated loading label", () => {
    const svg = render(<Spinner />);
    expect(svg.getAttribute("data-slot")).toBe("spinner");
    expect(svg.getAttribute("role")).toBe("status");
    expect(svg.getAttribute("aria-label")).toBe(idMessages.common.loading);
    expect(svg.getAttribute("class")).toContain("animate-spin");
  });

  it("lets a caller override the label and merge classes", () => {
    const svg = render(<Spinner aria-label="Saving" className="size-6" />);
    expect(svg.getAttribute("aria-label")).toBe("Saving");
    expect(svg.getAttribute("class")).toContain("size-6");
    expect(svg.getAttribute("class")).not.toContain("size-4");
  });

  it("is purely decorative with aria-hidden: no role, no label", () => {
    const svg = render(<Spinner aria-hidden />);
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.hasAttribute("role")).toBe(false);
    expect(svg.hasAttribute("aria-label")).toBe(false);
  });

  it("keeps role=status and is not hidden when standalone", () => {
    const svg = render(<Spinner />);
    expect(svg.getAttribute("role")).toBe("status");
    expect(svg.hasAttribute("aria-hidden")).toBe(false);
  });
});
