// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it } from "vitest";
import en from "@/messages/en.json";
import type { UploadedFile } from "@/web/api/assistant";
import { FileUrlProvider } from "@/web/components/assistant/file-url";
import { MadeFiles, SentFiles } from "@/web/components/assistant/message-files";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const image = {
  id: "f1",
  filename: "shot.png",
  mediaType: "image/png",
  size: 2048,
} as UploadedFile;
const pdf = {
  id: "f2",
  filename: "report.pdf",
  mediaType: "application/pdf",
  size: 4096,
} as UploadedFile;

let container: HTMLDivElement;
let root: Root;

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        {node}
      </IntlProvider>
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const view = () =>
  container.querySelector<HTMLButtonElement>(
    'button[aria-label="View shot.png"]'
  );

it("shows an image as a thumbnail that opens large with its download", async () => {
  await render(<SentFiles files={[image]} />);
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "/api/assistant/files/f1"
  );
  expect(container.querySelector("a[download]")).toBeNull();

  await act(async () => view()?.click());
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.querySelector("img")?.getAttribute("alt")).toBe("shot.png");
  expect(dialog?.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/api/assistant/files/f1"
  );
});

it("falls back to the file link when the image does not load", async () => {
  await render(<MadeFiles files={[image]} />);
  await act(async () => {
    container.querySelector("img")?.dispatchEvent(new Event("error"));
  });
  expect(view()).toBeNull();
  expect(container.querySelector("a[download]")?.textContent).toContain(
    "shot.png"
  );
});

it("keeps other files as links", async () => {
  await render(<SentFiles files={[pdf]} />);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("a[download]")?.textContent).toContain(
    "report.pdf"
  );
});

it("reads files where the host says they are, in the dialog too", async () => {
  await render(
    <FileUrlProvider urlOf={(id) => `/elsewhere/${id}`}>
      <SentFiles files={[image, pdf]} />
    </FileUrlProvider>
  );
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "/elsewhere/f1"
  );
  expect(container.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/elsewhere/f2"
  );
  await act(async () => view()?.click());
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
    "/elsewhere/f1"
  );
  expect(dialog?.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/elsewhere/f1"
  );
});
