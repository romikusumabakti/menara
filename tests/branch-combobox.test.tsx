// @vitest-environment happy-dom
import {
  QueryClient,
  QueryClientProvider,
  queryOptions,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BranchCombobox,
  BranchMultiCombobox,
} from "@/components/branch-combobox";
import { repoBranchesQuery } from "@/web/api/ci-connections";
import { ApiError } from "@/web/api/client";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const branchesFn = vi.fn<() => Promise<{ branches: string[] }>>();

vi.mock("@/web/api/ci-connections", () => ({
  repoBranchesQuery: (
    ref: { connectionId: string; repoFullName: string } | null,
    enabled: boolean
  ) =>
    queryOptions({
      queryKey: ["branches", ref?.connectionId, ref?.repoFullName],
      queryFn: () => branchesFn(),
      enabled: enabled && ref !== null,
      retry: false,
    }),
}));

const SOURCE = { connectionId: "c1", repoFullName: "acme/web" };

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

const trigger = () =>
  container.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
const searchInput = () =>
  document.querySelector<HTMLInputElement>('[data-slot="input-group-control"]');
const chipsInput = () =>
  document.querySelector<HTMLInputElement>('[data-slot="combobox-chip-input"]');
const itemEls = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
];

async function typeInto(el: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(el, text);
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text,
      })
    );
  });
  await settle();
}

async function click(el: HTMLElement | null | undefined) {
  await act(async () => el?.click());
  await settle();
}

// Base UI opens the chips input's popup on mousedown, not click.
async function pressChipsInput() {
  const el = chipsInput();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    el?.click();
  });
  await settle();
}

async function mount(node: ReactNode, client = new QueryClient()) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await settle();
}

beforeEach(() => {
  branchesFn.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("BranchCombobox", () => {
  it("does not fetch until opened", async () => {
    branchesFn.mockResolvedValue({ branches: ["main"] });
    await mount(<BranchCombobox source={SOURCE} value="" onChange={vi.fn()} />);
    expect(branchesFn).not.toHaveBeenCalled();
    await click(trigger());
    expect(branchesFn).toHaveBeenCalledTimes(1);
  });

  it("lists and picks a branch", async () => {
    branchesFn.mockResolvedValue({ branches: ["main", "development"] });
    const onChange = vi.fn();
    await mount(
      <BranchCombobox source={SOURCE} value="" onChange={onChange} />
    );
    await click(trigger());
    await typeInto(searchInput() as HTMLInputElement, "dev");
    const items = itemEls();
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain("development");
    await click(items[0]);
    expect(onChange).toHaveBeenLastCalledWith("development");
  });

  it("shows the empty text when no branch matches", async () => {
    branchesFn.mockResolvedValue({ branches: ["main"] });
    await mount(<BranchCombobox source={SOURCE} value="" onChange={vi.fn()} />);
    await click(trigger());
    await typeInto(searchInput() as HTMLInputElement, "zzz");
    expect(itemEls()).toHaveLength(0);
    expect(document.body.textContent).toContain(
      messages.branchCombobox.noMatch
    );
  });

  it("keeps a saved value missing from the list", async () => {
    branchesFn.mockResolvedValue({ branches: ["main"] });
    const onChange = vi.fn();
    await mount(
      <BranchCombobox source={SOURCE} value="old/feature" onChange={onChange} />
    );
    await click(trigger());
    expect(trigger()?.textContent).toContain("old/feature");
    expect(document.body.textContent).toContain("Not found in the repository");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("falls back to a text input when the list fails", async () => {
    branchesFn.mockRejectedValue(
      new ApiError(409, "x", "branchListUnavailable")
    );
    const onChange = vi.fn();
    await mount(
      <BranchCombobox source={SOURCE} value="main" onChange={onChange} />
    );
    await click(trigger());
    const input = container.querySelector<HTMLInputElement>("input.font-mono");
    expect(input?.value).toBe("main");
    expect(container.textContent).toContain(
      messages.branchCombobox.unavailable
    );
    await typeInto(input as HTMLInputElement, " hotfix ");
    expect(onChange).toHaveBeenLastCalledWith("hotfix");
  });

  it("falls back to a text input without a repository but with a value", async () => {
    await mount(
      <BranchCombobox source={null} value="main" onChange={vi.fn()} />
    );
    const input = container.querySelector<HTMLInputElement>("input.font-mono");
    expect(input?.value).toBe("main");
    expect(container.textContent).toContain(
      messages.branchCombobox.unavailable
    );
  });

  it("is disabled without a repository", async () => {
    await mount(<BranchCombobox source={null} value="" onChange={vi.fn()} />);
    expect(trigger()?.hasAttribute("disabled")).toBe(true);
    expect(container.textContent).toContain("Pick a repository first");
  });
});

describe("BranchCombobox focus", () => {
  const failing = () =>
    branchesFn.mockRejectedValue(
      new ApiError(409, "x", "branchListUnavailable")
    );

  it("starts the fetch when the trigger gets focus", async () => {
    branchesFn.mockResolvedValue({ branches: ["main"] });
    await mount(<BranchCombobox source={SOURCE} value="" onChange={vi.fn()} />);
    expect(branchesFn).not.toHaveBeenCalled();
    await act(async () => trigger()?.focus());
    await settle();
    expect(branchesFn).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the fallback of the field that asked", async () => {
    failing();
    await mount(
      <BranchCombobox source={SOURCE} value="main" onChange={vi.fn()} />
    );
    await click(trigger());
    const input = container.querySelector<HTMLInputElement>("input.font-mono");
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("leaves focus alone in another field sharing the failed list", async () => {
    failing();
    await mount(
      <>
        <BranchCombobox
          id="first"
          source={SOURCE}
          value="main"
          onChange={vi.fn()}
        />
        <BranchCombobox
          id="second"
          source={SOURCE}
          value="release"
          onChange={vi.fn()}
        />
      </>
    );
    await click(trigger());
    expect(container.querySelectorAll("input.font-mono")).toHaveLength(2);
    expect(document.activeElement?.id).toBe("first");
  });

  it("does not take focus when mounted with a cached failure", async () => {
    failing();
    const client = new QueryClient();
    await client
      .fetchQuery(repoBranchesQuery(SOURCE, true))
      .catch(() => undefined);
    await mount(
      <BranchCombobox source={SOURCE} value="main" onChange={vi.fn()} />,
      client
    );
    const input = container.querySelector<HTMLInputElement>("input.font-mono");
    expect(input).not.toBeNull();
    expect(document.activeElement).not.toBe(input);
  });
});

describe("BranchMultiCombobox", () => {
  it("multi: picks and removes chips", async () => {
    branchesFn.mockResolvedValue({ branches: ["main", "development"] });
    const onChange = vi.fn();
    await mount(
      <BranchMultiCombobox
        source={SOURCE}
        value={["main"]}
        onChange={onChange}
      />
    );
    await pressChipsInput();
    expect(branchesFn).toHaveBeenCalledTimes(1);
    const dev = itemEls().find((el) => el.textContent?.includes("development"));
    await click(dev);
    expect(onChange).toHaveBeenLastCalledWith(["main", "development"]);

    onChange.mockClear();
    const remove = container.querySelector<HTMLElement>(
      '[data-slot="combobox-chip-remove"]'
    );
    await click(remove);
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it("multi: falls back to a comma text input when the list fails", async () => {
    branchesFn.mockRejectedValue(new ApiError(403, "x"));
    const onChange = vi.fn();
    await mount(
      <BranchMultiCombobox
        source={SOURCE}
        value={["main", "release"]}
        onChange={onChange}
      />
    );
    await pressChipsInput();
    const input = container.querySelector<HTMLInputElement>("input.font-mono");
    expect(input?.value).toBe("main, release");
    expect(container.textContent).toContain(
      messages.branchCombobox.unavailable
    );
    await typeInto(input as HTMLInputElement, " main, ,dev , main");
    expect(onChange).toHaveBeenLastCalledWith(["main", "dev"]);
  });
});
