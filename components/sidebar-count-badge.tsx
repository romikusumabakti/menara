import { SidebarMenuBadge } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";

/**
 * Count badge for one sidebar row.
 *
 * Renders nothing at zero — a permanent "0" teaches people to stop looking at
 * the badge, which defeats the point. Collapsed to icons there is no room for
 * a number, so it degrades to a dot in the icon's corner.
 *
 * The badge stays `pointer-events-none` so clicks and hover reach the row's
 * link; the row's tooltip (see `rowTooltip` in app-sidebar) explains the count.
 * The collapsed dot carries the label as its accessible name.
 *
 * Positioned with physical `right`/`left` under an `rtl:` variant rather than
 * logical `end-*`: the base badge already sets `right-1`, and mixing the two
 * lets `right` and `inset-inline-end` race by stylesheet order — the loser
 * resolving to `auto` drops the badge onto its static position, on top of the
 * row's icon.
 */
export function SidebarCountBadge({
  count,
  label,
  variant = "default",
}: {
  count: number;
  /** What the count means, e.g. "3 open issues assigned to you". */
  label: string;
  /** `active` marks work in flight (running jobs) rather than a backlog. */
  variant?: "default" | "active";
}) {
  if (count <= 0) return null;

  return (
    <>
      <SidebarMenuBadge
        className={cn(
          "right-1 rtl:right-auto rtl:left-1",
          variant === "active" && "text-primary"
        )}
      >
        <span aria-hidden="true">{count > 99 ? "99+" : count}</span>
        <span className="sr-only">{label}</span>
      </SidebarMenuBadge>
      <span
        role="img"
        aria-label={label}
        className={cn(
          "pointer-events-none absolute top-1 right-1 rtl:right-auto rtl:left-1 hidden size-2 rounded-full group-data-[collapsible=icon]:block",
          variant === "active" ? "bg-primary animate-pulse" : "bg-sidebar-ring"
        )}
      />
    </>
  );
}

/**
 * A dot for a row with something new but nothing to count. In the same place
 * as the number, and as its dot when the sidebar is collapsed to icons.
 */
export function SidebarUnreadDot({ label }: { label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className="pointer-events-none absolute top-3 right-2.5 rtl:right-auto rtl:left-2.5 size-2 rounded-full bg-sidebar-ring group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:right-1 rtl:group-data-[collapsible=icon]:right-auto rtl:group-data-[collapsible=icon]:left-1"
    />
  );
}
