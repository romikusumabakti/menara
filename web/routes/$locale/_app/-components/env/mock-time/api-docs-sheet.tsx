import { BookOpen } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";

export function ApiDocsSheet({ content }: { content: string }) {
  const t = useTranslations("mockTime.docs");
  // Base UI focuses the first tabbable element on open: a "Copy code" button
  // far down the docs, which scrolled them. Focus the docs region at its top
  // instead (WAI-ARIA APG: a static element with tabindex -1), so the
  // keyboard scrolls it straight away.
  const bodyRef = React.useRef<HTMLElement>(null);
  // The sheet's header already shows the title; drop the doc's own H1.
  const docs = content.replace(/^# .*\n+/, "");

  return (
    <Sheet>
      <SheetTrigger render={<Button variant="outline" size="sm" />}>
        <BookOpen className="size-4" />
        {t("button")}
      </SheetTrigger>
      <SheetContent
        className="w-full gap-0 sm:max-w-2xl"
        initialFocus={bodyRef}
      >
        {/* pr-12 leaves room for the registry's close button. */}
        <SheetHeader className="border-b pr-12">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        {/* Only the docs scroll; the header and Close stay in view. */}
        <section
          ref={bodyRef}
          data-slot="sheet-body"
          aria-label={t("title")}
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          <Markdown mode="static" className="text-sm" content={docs} />
        </section>
      </SheetContent>
    </Sheet>
  );
}
