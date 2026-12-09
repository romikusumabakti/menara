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
  expect(container.querySelector("[data-slot=alert]")?.className).toContain(
    "has-data-[slot=alert-action]:pr-18"
  );
  await act(async () => root.unmount());
  container.remove();
});
