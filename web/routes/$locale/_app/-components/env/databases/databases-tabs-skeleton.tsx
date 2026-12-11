import { Skeleton } from "@/components/ui/skeleton";

// Placeholder tab widths, in tab order (Backups, Data, SQL, Manage).
const TAB_WIDTHS = ["w-24", "w-16", "w-14", "w-20"];

// Shared placeholder for the tabs area. Used both by the route-level
// loading.tsx (whole-page navigation) and the page's <Suspense> boundary
// (streaming the SSH-probed lists) so the two never flash different shapes.
// `tabs` is how many tabs the role sees; the route-level placeholder runs
// before the role is known and draws the full set.
export function DatabasesTabsSkeleton({ tabs = 4 }: { tabs?: number }) {
  return (
    <div className="flex flex-1 min-h-0 flex-col gap-4">
      {/* TabsList (line variant): as wide as its tabs, at the start */}
      <div className="shrink-0 flex w-fit gap-1 p-[3px]">
        {TAB_WIDTHS.slice(0, tabs).map((width) => (
          <Skeleton key={width} className={`h-8 ${width}`} />
        ))}
      </div>
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-9 w-40 self-end" />
    </div>
  );
}
