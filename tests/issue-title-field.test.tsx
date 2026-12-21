// @vitest-environment happy-dom
// The shared issue title field: a one-row, content-sized textarea that never
// stores a newline and keeps a TAB in its value (render-only tab-size).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueTitleField } from "@/components/issue-title-field";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function setup(value: string) {
  const onChange = vi.fn();
  const onEnter = vi.fn();
  act(() =>
    root.render(
      <IssueTitleField
        value={value}
        onChange={onChange}
        onEnter={onEnter}
        placeholder="Title"
        aria-label="Title"
      />
    )
  );
  const field = host.querySelector("textarea") as HTMLTextAreaElement;
  return { onChange, onEnter, field };
}

describe("IssueTitleField", () => {
  it("renders a one-row textarea that keeps a TAB in its value", () => {
    const { field } = setup("Alpha -\tBeta");
    expect(field.getAttribute("rows")).toBe("1");
    expect(field.value).toBe("Alpha -\tBeta");
  });

  it("Enter calls onEnter and inserts no newline", () => {
    const { field, onEnter } = setup("x");
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      field.dispatchEvent(event);
    });
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("Enter while composing does nothing", () => {
    const { field, onEnter } = setup("x");
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      field.dispatchEvent(event);
    });
    expect(onEnter).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("a pasted newline becomes a space", () => {
    const { field, onChange } = setup("");
    act(() => {
      const set = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      set?.call(field, "a\r\nb\nc");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("a b c");
  });
});
