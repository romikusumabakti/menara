import { LayoutGrid, List } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";

export type IssueView = "table" | "board";

const VIEWS = [
  { view: "table", label: "viewTable", Icon: List },
  { view: "board", label: "viewBoard", Icon: LayoutGrid },
] as const;

/**
 * The issue list's Table / Board switch. The choice shows at once while the
 * other view loads, and pointing at (or focusing) a view preloads it, as an
 * in-app link does. A radiogroup, not two toggle buttons: the views are
 * mutually exclusive, so screen readers announce "1 of 2 selected".
 */
export function IssueViewToggle({
  view,
  onChange,
  onPreload,
}: {
  view: IssueView;
  /** Navigates to the view; resolves once it is on screen. */
  onChange: (view: IssueView) => Promise<void>;
  onPreload: (view: IssueView) => void;
}) {
  const t = useTranslations("issues");
  const [shown, setShown] = React.useOptimistic(view);
  return (
    <div
      role="radiogroup"
      aria-label={t("viewTable")}
      className="flex h-8 items-center rounded-md border p-0.5"
    >
      {VIEWS.map(({ view: option, label, Icon }) => {
        const selected = shown === option;
        const preload = selected ? undefined : () => onPreload(option);
        return (
          <Button
            key={option}
            type="button"
            role="radio"
            aria-checked={selected}
            variant={selected ? "secondary" : "ghost"}
            size="sm"
            className="h-7 px-2"
            onPointerEnter={preload}
            onFocus={preload}
            onClick={() =>
              React.startTransition(() => {
                setShown(option);
                return onChange(option);
              })
            }
            aria-label={t(label)}
          >
            <Icon className="size-4" />
          </Button>
        );
      })}
    </div>
  );
}
