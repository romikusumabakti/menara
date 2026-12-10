// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AlertDialog, AlertDialogContent } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent } from "@/components/ui/dialog";

// No dialog may leave the screen: the registry content components cap their
// height to the viewport and scroll, so a short dialog is unchanged and a tall
// one never hides its footer.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
}

describe("dialog height backstop", () => {
  it("dialog content is capped to the viewport", async () => {
    await render(
      <Dialog open>
        <DialogContent>body</DialogContent>
      </Dialog>
    );
    const popup = document.querySelector('[data-slot="dialog-content"]');
    expect(popup?.classList.contains("max-h-[calc(100dvh-2rem)]")).toBe(true);
    expect(popup?.classList.contains("overflow-y-auto")).toBe(true);
  });

  it("alert dialog content is capped to the viewport", async () => {
    await render(
      <AlertDialog open>
        <AlertDialogContent>body</AlertDialogContent>
      </AlertDialog>
    );
    const popup = document.querySelector('[data-slot="alert-dialog-content"]');
    expect(popup?.classList.contains("max-h-[calc(100dvh-2rem)]")).toBe(true);
    expect(popup?.classList.contains("overflow-y-auto")).toBe(true);
  });
});
