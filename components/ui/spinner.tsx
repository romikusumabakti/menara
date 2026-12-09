import { Loader2Icon } from "lucide-react";
import { useTranslations } from "use-intl";

import { cn } from "@/lib/utils";

// base-vega Spinner with one local change: the default accessible name comes
// from the common.loading message instead of a hard-coded "Loading". A caller
// inside a control whose busy state is already conveyed (disabled, aria-busy or
// a changed label) passes `aria-hidden`, which also drops role="status".
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  const t = useTranslations("common");
  const decorative =
    props["aria-hidden"] === true || props["aria-hidden"] === "true";
  return (
    <Loader2Icon
      data-slot="spinner"
      {...(decorative
        ? {}
        : { role: "status", "aria-label": props["aria-label"] ?? t("loading") })}
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
