// @vitest-environment happy-dom
import GithubSlugger from "github-slugger";
import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    href,
    children,
    ...rest
  }: { href: string; children?: React.ReactNode } & Record<
    string,
    unknown
  >) => (
    <a href={href} data-app-link="" {...rest}>
      {children}
    </a>
  ),
}));

import { IssueKeyPrefixesContext } from "@/components/issue-key-prefixes";
import { Markdown } from "@/components/markdown";

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
// The project keys (Menara and mirrored Jira) the viewer can see.
const PREFIXES = new Set(["ACME", "BETA2"]);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(props: React.ComponentProps<typeof Markdown>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueKeyPrefixesContext value={PREFIXES}>
          <Markdown {...props} />
        </IssueKeyPrefixesContext>
      </IntlProvider>
    );
  });
  return container;
}

describe("Markdown", () => {
  it("renders a language-less fence as a block", async () => {
    const el = await render({
      content: "```\nGET /a\nGET /b\n```",
      mode: "static",
    });
    const pres = el.querySelectorAll("pre");
    expect(pres).toHaveLength(1);
    const code = el.querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code?.className).not.toContain("bg-muted");
    expect(code?.className).not.toContain("px-1.5");
    expect(el.textContent).toContain("GET /b");
  });

  it("styles inline code", async () => {
    const el = await render({ content: "run `bun test` now", mode: "static" });
    expect(el.querySelector("pre")).toBeNull();
    expect(el.querySelector("code")?.className).toContain("bg-muted");
  });

  it("lists render outside markers", async () => {
    const el = await render({ content: "- a\n- b", mode: "static" });
    const ul = el.querySelector("ul");
    expect(ul?.className).toContain("list-outside");
    expect(ul?.className).not.toContain("list-inside");
    const ol = (
      await rerender({ content: "1. a\n2. b", mode: "static" })
    ).querySelector("ol");
    expect(ol?.className).toContain("list-outside");
    expect(ol?.className).not.toContain("list-inside");
  });

  it("task lists drop the marker", async () => {
    const el = await render({
      content: "- [x] done\n- [ ] open",
      mode: "static",
    });
    expect(el.querySelector("ul")?.className).toContain("list-none");
    expect(el.querySelectorAll("input[type=checkbox]")).toHaveLength(2);
  });

  it("paragraphs are spaced", async () => {
    const content =
      "para one.\n\npara two.\n\n**Label:** text\n\n**Heading** (x):\n- item\n- item";
    for (const mode of ["static", "streaming"] as const) {
      const el = await rerender({ content, mode });
      const ps = [...el.querySelectorAll("p")];
      expect(ps.map((p) => p.textContent)).toEqual([
        "para one.",
        "para two.",
        "Label: text",
        "Heading (x):",
      ]);
      for (const p of ps) {
        expect(p.className).toContain("my-3");
        // Streaming wraps every block in its own `display: contents` div, so
        // a `first:`/`last:` margin reset would hit every paragraph.
        expect(p.className).not.toMatch(/(^|\s)(first|last):/);
      }
      const rootClass = el.querySelector("[data-markdown]")?.className ?? "";
      expect(rootClass).toContain("[&>:first-child>:first-child]:mt-0");
      expect(rootClass).not.toContain("space-y-4");
      expect(el.querySelector("strong")?.textContent).toBe("Label:");
      expect(el.querySelectorAll("li")).toHaveLength(2);
    }
  });

  it("blocks non-web links for every mode", async () => {
    for (const mode of ["static", "streaming"] as const) {
      const el = await rerender({
        content: "[x](javascript:alert(1))",
        mode,
      });
      expect(el.querySelector("a")).toBeNull();
      expect(el.textContent).toContain("x");
    }
  });

  it("renders people links without fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const el = await render({
      content: `Ask [Ana Example](/people/${ID}).`,
      mode: "static",
    });
    const a = el.querySelector("a");
    expect(a?.getAttribute("href")).toMatch(new RegExp(`/people/${ID}$`));
    expect(a?.textContent).toBe("Ana Example");
    expect(a?.getAttribute("target")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders a mention link as an accent chip without the underline", async () => {
    const el = await render({
      content: `Thanks [@Ana Example](/people/${ID}) for this.`,
      mode: "static",
    });
    const a = el.querySelector("a");
    expect(a?.getAttribute("href")).toMatch(new RegExp(`/people/${ID}$`));
    expect(a?.textContent).toBe("@Ana Example");
    expect(a?.className).toContain("font-medium");
    expect(a?.className).toContain("text-primary");
    expect(a?.className).not.toContain("underline-offset-4");
  });

  it("issue key links carry the issue hover card and fetch it on hover", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          key: "ACME-12",
          title: "Iuran report empty",
          status: "open",
          type: "bug",
          priority: "high",
          projectName: "Acme Membership",
          assignee: null,
        }),
        { headers: { "content-type": "application/json" } }
      )
    );
    const el = await render({ content: "See ACME-12.", mode: "static" });
    const a = el.querySelector("a[href='/issues/key/ACME-12']");
    expect(a?.getAttribute("data-slot")).toBe("preview-card-trigger");
    expect(fetchSpy).not.toHaveBeenCalled();
    await act(async () => {
      (a as HTMLElement | null)?.focus();
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/issues/get-issue-card?key=ACME-12"
    );
  });

  it("a key the model linked to a person is never a person card, even before any prefixes load", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <IssueKeyPrefixesContext value={new Set()}>
            <Markdown
              content={`See [BETA-15 "Task"](/people/${ID}).`}
              mode="static"
            />
          </IssueKeyPrefixesContext>
        </IntlProvider>
      );
    });
    expect(container.querySelector(`a[href$="/people/${ID}"]`)).toBeNull();
    expect(container.textContent).toContain('BETA-15 "Task"');
  });

  it("app links stay in the tab", async () => {
    const el = await render({
      content: "[ACME](/ACME) and [site](https://example.com)",
      mode: "static",
    });
    const links = [...el.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    const [app, ext] = links as [HTMLAnchorElement, HTMLAnchorElement];
    expect(app.getAttribute("href")).toBe("/ACME");
    expect(app.hasAttribute("data-app-link")).toBe(true);
    expect(app.getAttribute("target")).toBeNull();
    expect(ext.getAttribute("href")).toBe("https://example.com/");
    expect(ext.getAttribute("target")).toBe("_blank");
    expect(ext.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("images only with allowImages", async () => {
    const content = "![screenshot](/api/knowledge/asset/1)";
    let el = await render({ content, mode: "static" });
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("screenshot");
    el = await rerender({ content, mode: "static", allowImages: true });
    const img = el.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("src")).toContain("/api/knowledge/asset/1");
  });

  it("renders a Jira attachment link as a download chip", async () => {
    const href =
      "/api/issues/jira-attachments/10001/content?issue=0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const el = await render({
      content: `see [📎 report.xlsx](${href})`,
      mode: "static",
    });
    const chip = el.querySelector("a[data-attachment-chip]");
    expect(chip?.getAttribute("href")).toBe(href);
    expect(chip?.hasAttribute("download")).toBe(true);
    expect(chip?.getAttribute("target")).toBeNull();
    expect(chip?.textContent).toBe("report.xlsx");
    expect(chip?.querySelector("svg")).not.toBeNull();
  });

  it("shows Jira attachment images even without allowImages", async () => {
    const el = await render({
      content:
        "![shot.png](/api/issues/jira-attachments/10002/content?issue=0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b&inline=1)",
      mode: "static",
    });
    const img = el.querySelector("img");
    expect(img?.getAttribute("src")).toContain(
      "/api/issues/jira-attachments/10002/content"
    );
    expect(img?.getAttribute("alt")).toBe("shot.png");
    // Anywhere else, still only the alt text.
    const other = await rerender({
      content: "![x](https://example.com/x.png)",
      mode: "static",
    });
    expect(other.querySelector("img")).toBeNull();
  });

  it("line breaks only when asked", async () => {
    let el = await render({ content: "a\nb", mode: "static" });
    expect(el.querySelectorAll("br")).toHaveLength(0);
    el = await rerender({ content: "a\nb", mode: "static", lineBreaks: true });
    expect(el.querySelectorAll("br")).toHaveLength(1);
  });

  it("heading ids match github-slugger", async () => {
    const el = await render({
      content: "# Setup\n\n# Setup\n\n## Instalasi Ünïcode",
      mode: "static",
      headingIds: true,
    });
    const slugger = new GithubSlugger();
    const expected = ["Setup", "Setup", "Instalasi Ünïcode"].map((t) =>
      slugger.slug(t)
    );
    expect(
      [...el.querySelectorAll("h1, h2")].map((h) => h.getAttribute("id"))
    ).toEqual(expected);
    const plain = await rerender({ content: "# Setup", mode: "static" });
    expect(plain.querySelector("h1")?.hasAttribute("id")).toBe(false);
  });

  it("in-page anchors reach the heading ids", async () => {
    const el = await render({
      content: "[see](#setup)\n\n# Setup",
      mode: "static",
      headingIds: true,
    });
    const a = el.querySelector("a");
    expect(a?.getAttribute("href")).toBe("#setup");
    expect(a?.hasAttribute("data-app-link")).toBe(false);
    expect(a?.getAttribute("target")).toBeNull();
    expect(el.querySelector("h1")?.id).toBe("setup");
  });

  it("raw HTML is dropped", async () => {
    const el = await render({
      content: "<b>x</b><script>y</script>",
      mode: "static",
    });
    expect(el.querySelector("b")).toBeNull();
    expect(el.querySelector("script")).toBeNull();
  });

  it("answer paragraphs from stored shape are spaced", async () => {
    // Shape of a stored assistant answer: blank lines between paragraphs,
    // a bold-label paragraph right above a list, no hard breaks.
    const content =
      'In the code, the existing ACME transfer goes to source 6 (Pooled Fund), not 4. So if BETA matches ACME, the result is 6.\n\nI found no code change for BETA, so nothing was changed.\n\n**Assumption:** "ms" means money source, project ACME (`core-backend`, head branch).\n\n**Meaning of source IDs** (`core-backend/src/sql/source.sql:8`):\n- 4 is `ser` (Employer Fund Transfer), constant `FUND_TRANSFER_EMPLOYER` in `SourceModel.java:30`.\n- 6 is `pooled-fund`, constant `TYPE_POOLED_FUND` in `SourceModel.java:41`.';
    for (const mode of ["static", "streaming"] as const) {
      const el = await rerender({ content, mode });
      const ps = [...el.querySelectorAll("p")];
      expect(ps).toHaveLength(4);
      for (const p of ps) {
        expect(p.className).toContain("my-3");
        expect(p.querySelector("br")).toBeNull();
      }
      const ul = el.querySelector("ul");
      expect(ul?.className).toContain("my-3");
      expect(ul?.querySelectorAll("li")).toHaveLength(2);
    }
  });

  it("gives each block its own direction", async () => {
    await render({ content: "", mode: "static" });
    for (const mode of ["static", "streaming"] as const) {
      const el = await rerender({ content: "hello\n\nمرحبا", mode });
      expect(el.querySelector("[data-markdown]")).not.toBeNull();
      // dir="auto": each block takes the direction of its own text.
      expect(el.querySelector('[dir="ltr"]')?.textContent).toBe("hello");
      expect(el.querySelector('[dir="rtl"]')?.textContent).toBe("مرحبا");
    }
  });
});

/** Re-render into a fresh container (each call unmounts the previous one). */
async function rerender(props: React.ComponentProps<typeof Markdown>) {
  act(() => root.unmount());
  container.remove();
  return render(props);
}

describe("issue keys in markdown", () => {
  const keyLinks = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLAnchorElement>("a")].filter((a) =>
      a.getAttribute("href")?.startsWith("/issues/key/")
    );

  it("links a bare key", async () => {
    const el = await render({ content: "see ACME-12 now", mode: "static" });
    const links = keyLinks(el);
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/issues/key/ACME-12",
    ]);
    expect(links[0]?.textContent).toBe("ACME-12");
    expect(el.textContent).toBe("see ACME-12 now");
  });

  it("links several keys in one line", async () => {
    const el = await render({
      content: "ACME-12, BETA2-7 and ACME-3.",
      mode: "static",
    });
    expect(keyLinks(el).map((a) => a.textContent)).toEqual([
      "ACME-12",
      "BETA2-7",
      "ACME-3",
    ]);
  });

  it("leaves keys in inline code, code blocks and links alone", async () => {
    const el = await render({
      content: [
        "`ACME-12` inline",
        "```\nACME-12 in a block\n```",
        "[a link](https://example.com/x) with ACME-12 after it",
        "[ACME-13](https://example.com/browse/ACME-13)",
        "https://example.com/browse/ACME-14",
      ].join("\n\n"),
      mode: "static",
    });
    expect(keyLinks(el).map((a) => a.textContent)).toEqual(["ACME-12"]);
    expect(el.querySelector("code")?.textContent).toBe("ACME-12");
  });

  it("leaves tokens whose prefix is no known project alone", async () => {
    const el = await render({
      content: "UTF-8, SHA-256 and ISO-8601 next to ACME-12",
      mode: "static",
    });
    expect(keyLinks(el).map((a) => a.textContent)).toEqual(["ACME-12"]);
  });

  it("links keys once the project keys load after the first render", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const ui = (prefixes: ReadonlySet<string>) => (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueKeyPrefixesContext value={prefixes}>
          <Markdown content="see ACME-12" mode="static" />
        </IssueKeyPrefixesContext>
      </IntlProvider>
    );
    await act(async () => root.render(ui(new Set())));
    expect(keyLinks(container)).toHaveLength(0);
    await act(async () => root.render(ui(PREFIXES)));
    expect(keyLinks(container).map((a) => a.textContent)).toEqual(["ACME-12"]);
  });

  it("links nothing when no project keys are known", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <Markdown content="see ACME-12" mode="static" />
        </IntlProvider>
      );
    });
    expect(keyLinks(container)).toHaveLength(0);
  });

  it("needs two characters and a non-zero number", async () => {
    const el = await render({
      content: "A-1, ACME-0, acme-12 and XACME-12Y",
      mode: "static",
    });
    expect(keyLinks(el)).toHaveLength(0);
  });
});

describe("a text that cannot be rendered", () => {
  it.each([
    ["static", `${"- ".repeat(2_000)}deep\n  **end**`],
    ["streaming", `${"> ".repeat(2_000)}deep`],
  ] as const)("is shown as it was written, %s", async (mode, content) => {
    await render({ content, mode, className: "text-sm" });
    expect(container.querySelector("li, blockquote, strong")).toBeNull();
    expect(container.textContent).toBe(content);
    expect(container.firstElementChild?.className).toContain("text-sm");
  });
});
