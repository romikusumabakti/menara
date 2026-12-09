// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import enMessages from "../messages/en.json";
import { PipelineLog } from "../web/routes/$locale/_app/-components/env/deploys/pipeline-log";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = container = undefined;
});

function render(node: React.ReactNode): HTMLDivElement {
  const el = document.createElement("div");
  document.body.append(el);
  container = el;
  const r = createRoot(el);
  root = r;
  act(() =>
    r.render(
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        {node}
      </IntlProvider>
    )
  );
  return el;
}

const URL = "https://ci.example.test/repos/41/pipeline/11";
const logLines = (el: HTMLElement) =>
  el.querySelectorAll('[data-slot="pipeline-log-line"]');

describe("PipelineLog", () => {
  it("pipeline log renders lines and a truncated notice", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const el = render(<PipelineLog lines={lines} truncated url={URL} />);
    expect(logLines(el)).toHaveLength(5000);
    expect(logLines(el)[4999]?.textContent).toBe("line 5000");
    const notice = el.querySelector('[data-slot="pipeline-log-truncated"]');
    expect(notice?.textContent).toContain("Showing the last 5,000 lines");
    const link = notice?.querySelector("a");
    expect(link?.textContent).toContain("Open in Woodpecker");
    expect(link?.getAttribute("href")).toBe(URL);
    expect(link?.getAttribute("target")).toBe("_blank");
  });

  it("drops the link without a Woodpecker URL, and the notice when whole", () => {
    let el = render(<PipelineLog lines={["a", "b"]} truncated url={null} />);
    expect(
      el.querySelector('[data-slot="pipeline-log-truncated"]')?.textContent
    ).toContain("Showing the last 2 lines");
    expect(el.querySelector("a")).toBeNull();
    act(() => root?.unmount());
    el.remove();
    root = undefined;

    el = render(<PipelineLog lines={["a", "b"]} truncated={false} url={URL} />);
    expect(el.querySelector('[data-slot="pipeline-log-truncated"]')).toBeNull();
    expect(logLines(el)).toHaveLength(2);
  });

  it("says when a step has no output", () => {
    const el = render(<PipelineLog lines={[]} truncated={false} />);
    expect(logLines(el)).toHaveLength(0);
    expect(el.textContent).toContain("No output");
  });

  it("keeps ANSI colors and marks error lines", () => {
    const el = render(
      <PipelineLog
        lines={["\u001b[31mred\u001b[0m text", "ERROR: build failed"]}
        truncated={false}
      />
    );
    const [first, second] = logLines(el);
    expect(first?.textContent).toBe("red text");
    expect(first?.querySelector("span[style]")).not.toBeNull();
    expect(second?.getAttribute("data-level")).toBe("error");
  });
});
