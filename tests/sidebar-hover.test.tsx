// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import {
  SidebarMenuButton,
  SidebarMenuSubButton,
  SidebarProvider,
} from "@/components/ui/sidebar";

const css = readFileSync(
  join(import.meta.dirname, "../web/styles.css"),
  "utf8"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function classesOf(ui: React.ReactNode): string[] {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => {
    createRoot(host).render(<SidebarProvider>{ui}</SidebarProvider>);
  });
  return (host.querySelector("button")?.className ?? "").split(/\s+/);
}

describe("sidebar hover", () => {
  it("menu button hovers neutral and keeps the accent for the active item", () => {
    const classes = classesOf(<SidebarMenuButton>Plain</SidebarMenuButton>);
    expect(classes).toContain("hover:bg-sidebar-hover");
    expect(classes).toContain("hover:text-sidebar-foreground");
    expect(classes).not.toContain("hover:bg-sidebar-accent");
    expect(classes).toContain("data-active:bg-sidebar-accent");
    expect(classes).toContain("data-active:hover:bg-sidebar-accent");
    expect(classes).toContain("focus-visible:ring-2");
  });

  it("sub button hovers neutral", () => {
    const classes = classesOf(
      <SidebarMenuSubButton render={<button type="button" />}>
        Sub
      </SidebarMenuSubButton>
    );
    expect(classes).toContain("hover:bg-sidebar-hover");
    expect(classes).not.toContain("hover:bg-sidebar-accent");
    expect(classes).toContain("data-active:bg-sidebar-accent");
  });

  it("defines --sidebar-hover neutrally and never in an accent block", () => {
    const defs = [...css.matchAll(/--sidebar-hover:\s*([^;]+);/g)];
    expect(defs).toHaveLength(2);
    // Translucent, so the motif shows through: a share of the neutral
    // foreground, never a tint.
    for (const [, value] of defs)
      expect(value).toMatch(
        /^color-mix\(\s*in oklab,\s*var\(--sidebar-foreground\) [\d.]+%,\s*transparent\s*\)$/
      );
  });
});
