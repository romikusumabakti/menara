import { Skeleton } from "@/components/ui/skeleton";

// Shared placeholder for the tabs area. Used both by the route-level
// loading.tsx (whole-page navigation) and the page's <Suspense> boundary
// (streaming the SSH-probed lists) so the two never flash different shapes.
export function DatabasesTabsSkeleton() {
  return (
    <div className="flex flex-1 min-h-0 flex-col gap-4">
      {/* TabsList (line variant): equal-width triggers, no pill background */}
      <div className="shrink-0 flex gap-1 p-[3px]">
        <Skeleton className="h-8 flex-1" />
        <Skeleton className="h-8 flex-1" />
        <Skeleton className="h-8 flex-1" />
      </div>
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-9 w-40 self-end" />
    </div>
  );
}
