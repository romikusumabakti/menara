// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PersonPicker } from "@/components/person-picker";
import { SearchSelect } from "@/components/search-select";
import { FacetedFilter } from "@/components/ui/faceted-filter";
import { Input } from "@/components/ui/input";
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select";
import messages from "../messages/en.json";

// Filters and form fields sit next to each other, so every default control is
// 36px (h-9). Pickers once were 32px beside a 36px Input and Select.
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const none = () => {};
const controls: Record<string, { slot: string; node: ReactNode }> = {
  Input: { slot: "input", node: <Input /> },
  Select: {
    slot: "select-trigger",
    node: (
      <Select>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
      </Select>
    ),
  },
  SearchSelect: {
    slot: "combobox-trigger",
    node: (
      <SearchSelect value={null} onChange={none} options={[]} placeholder="x" />
    ),
  },
  PersonPicker: {
    slot: "combobox-trigger",
    node: <PersonPicker value={null} onChange={none} people={[]} />,
  },
  FacetedFilter: {
    slot: "combobox-trigger",
    node: (
      <FacetedFilter title="x" options={[]} selected={[]} onChange={none} />
    ),
  },
};

describe("default controls share one height", () => {
  it.each(Object.entries(controls))("%s is 36px", (_name, { slot, node }) => {
    act(() =>
      root.render(
        <IntlProvider locale="en" messages={messages}>
          {node}
        </IntlProvider>
      )
    );
    const heights = container
      .querySelector(`[data-slot="${slot}"]`)
      ?.className.split(/\s+/)
      .filter((c) => /^(data-\[size=default\]:)?h-\d/.test(c));
    expect(heights?.map((c) => c.replace(/^.*:/, ""))).toEqual(["h-9"]);
  });
});
