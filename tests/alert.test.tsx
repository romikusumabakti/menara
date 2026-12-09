// @vitest-environment happy-dom
import { TriangleAlert } from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("alert-action renders in its slot", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <Alert>
        <TriangleAlert />
        <AlertTitle>T</AlertTitle>
        <AlertDescription>D</AlertDescription>
        <AlertAction>
          <button type="button">Go</button>
        </AlertAction>
      </Alert>
    )
  );
  const slot = container.querySelector("[data-slot=alert-action]");
  expect(slot?.querySelector("button")?.textContent).toBe("Go");
  const alert = container.querySelector("[data-slot=alert]")?.className ?? "";
  expect(alert).toContain("has-data-[slot=alert-action]:grid-cols-[1fr_auto]");
  expect(alert).toContain(
    "has-[>svg]:has-data-[slot=alert-action]:grid-cols-[auto_1fr_auto]"
  );
  expect(alert).toContain("has-data-[slot=alert-action]:gap-x-2.5");
  expect(alert).not.toContain("pr-18");
  const action = slot?.className ?? "";
  expect(action).toContain("row-span-2");
  expect(action).toContain("self-start");
  expect(action).not.toContain("absolute");
  await act(async () => root.unmount());
  container.remove();
});
