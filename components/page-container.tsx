import * as React from "react";
import { createPageWidth, PageWidthContext } from "@/hooks/use-container-width";

/**
 * The box around the app shell's `<main>`: the page's own width (the window's
 * minus the sidebar), which page layouts follow with `@…/page:` variants and
 * `useContainerMin`. It has no padding and does not scroll: a container
 * measures its content box, and `<main>` itself could not use its own.
 */
export function PageContainer({ children }: { children: React.ReactNode }) {
  const [width] = React.useState(createPageWidth);
  const ref = React.useRef<HTMLDivElement>(null);
  // The one observer of the page's width. A layout effect, so a page mounted
  // together with the shell is laid out for its real width before it paints.
  React.useLayoutEffect(() => {
    if (ref.current) return width.observe(ref.current);
  }, [width]);
  return (
    <PageWidthContext value={width}>
      <div
        ref={ref}
        data-page-container
        className="@container/page flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {children}
      </div>
    </PageWidthContext>
  );
}
