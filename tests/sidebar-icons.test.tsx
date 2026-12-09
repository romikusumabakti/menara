import { Layers, LayoutDashboard } from "lucide-react";
import { describe, expect, it } from "vitest";
import { environmentItems, PROJECT_ICONS } from "@/components/app-sidebar";

describe("sidebar icons", () => {
  it("project and environment nav icons are distinct", () => {
    expect(PROJECT_ICONS.environments).toBe(Layers);
    const dashboard = environmentItems.find((i) => i.key === "dashboard");
    expect(dashboard?.icon).toBe(LayoutDashboard);

    for (const icons of [
      Object.values(PROJECT_ICONS),
      environmentItems.map((i) => i.icon),
    ]) {
      expect(new Set(icons).size).toBe(icons.length);
    }
    // Environments (project nav) and Dashboard (environment nav) must differ.
    expect(PROJECT_ICONS.environments).not.toBe(dashboard?.icon);
  });
});
