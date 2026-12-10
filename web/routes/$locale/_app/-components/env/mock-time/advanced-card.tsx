import { ChevronDown, ChevronRight } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Card } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

/** The mock-time page's "Advanced options" card, collapsed until opened. */
export function AdvancedCard({ children }: { children: React.ReactNode }) {
  const t = useTranslations("mockTime");
  const [open, setOpen] = React.useState(false);
  return (
    <Card className="gap-0 py-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-xl px-6 py-4 text-start text-base font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          {open ? (
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100" />
          )}
          {t("advancedOptions")}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-6 border-t p-6">
          {children}
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
