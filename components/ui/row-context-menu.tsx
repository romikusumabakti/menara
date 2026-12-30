import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { useRender } from "@base-ui/react/use-render";
import { Copy, ExternalLink } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";

type OpenedAt = {
  x: number;
  y: number;
  /** The link the menu is about, as an absolute URL. */
  link: string | null;
};

type RowMenuScope = {
  /** Announces items to show; the returned function withdraws them. */
  register: () => () => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Kept after closing, so the menu fades out where it was. */
  at: OpenedAt | null;
  onOpenChangeComplete?: (open: boolean) => void;
};

const RowMenuContext = React.createContext<RowMenuScope | null>(null);

/** Marks the link a row's menu offers when the pointer is on no other link. */
export const ROW_LINK = { "data-row-link": "" } as const;

const EDITABLE =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Whether some text inside `row` is selected: its right-click means "copy". */
function hasSelection(row: Element): boolean {
  const selection = window.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    selection.toString().trim() !== "" &&
    selection.getRangeAt(0).intersectsNode(row)
  );
}

function linkFor(row: Element, target: Element): string | null {
  const link =
    target.closest<HTMLAnchorElement>("a[href]") ??
    row.querySelector<HTMLAnchorElement>("a[data-row-link]");
  return link && /^https?:/.test(link.href) ? link.href : null;
}

/**
 * A row, card or list item (`render`) whose right-click opens the same actions
 * as its ⋯ menu. The items come from inside: `RowActions` adds its own, and
 * any other row passes `menu` or places a `RowContextMenuItems`.
 *
 * The browser's own menu stays where it is the useful one: over selected text
 * or a text field, and in a row with no actions. Touch keeps the ⋯ button
 * (always visible there); a long press would compete with scrolling, text
 * selection and dragging.
 *
 * It opens a plain `Menu` at the pointer instead of wrapping the row in Base
 * UI's `ContextMenu`: every menu inside a `ContextMenu` counts as part of it,
 * and the row's ⋯ menu would stop taking a press, drag and release.
 */
export function RowContextMenu({
  render,
  menu,
  children,
  onOpenChangeComplete,
}: {
  render: React.ReactElement;
  menu?: React.ReactNode;
  children?: React.ReactNode;
  onOpenChangeComplete?: (open: boolean) => void;
}) {
  const items = React.useRef(0);
  // The press before a right-click. What was selected counts from then: Chrome
  // on macOS selects the word under the pointer before it sends `contextmenu`,
  // which is not the user's selection.
  const press = React.useRef<{ touch: boolean; selected: boolean } | null>(
    null
  );
  const [open, setOpen] = React.useState(false);
  const [at, setAt] = React.useState<OpenedAt | null>(null);
  const register = React.useCallback(() => {
    items.current += 1;
    return () => {
      items.current -= 1;
      // Items that come back later must not come back open.
      if (items.current === 0) setOpen(false);
    };
  }, []);
  const scope = React.useMemo(
    () => ({ register, open, setOpen, at, onOpenChangeComplete }),
    [register, open, at, onOpenChangeComplete]
  );

  const row = useRender({
    render,
    props: {
      // Like a Base UI trigger, for the row's highlight.
      "data-popup-open": open ? "" : undefined,
      onPointerDown: (event: React.PointerEvent) => {
        press.current = {
          touch: event.pointerType === "touch",
          selected: hasSelection(event.currentTarget),
        };
      },
      onClick: () => {
        press.current = null;
      },
      onContextMenu: (event: React.MouseEvent) => {
        const el = event.currentTarget;
        const target = event.target as Element;
        // From a dialog or menu the row opened: React bubbles it here through
        // the portal, but it did not happen on the row.
        if (!el.contains(target)) return;
        // Null when the keyboard's menu key sent it.
        const pressed = press.current;
        press.current = null;
        if (
          pressed?.touch ||
          items.current === 0 ||
          target.closest(EDITABLE) ||
          (pressed?.selected ?? hasSelection(el))
        )
          return;
        event.preventDefault();
        setAt({
          x: event.clientX,
          y: event.clientY,
          link: linkFor(el, target),
        });
        setOpen(true);
      },
      children,
    },
  });

  return (
    <RowMenuContext value={scope}>
      {row}
      {menu ? <RowContextMenuItems>{menu}</RowContextMenuItems> : null}
    </RowMenuContext>
  );
}

/**
 * The items of the enclosing row's context menu; nothing outside of one. Made
 * of `DropdownMenu*` items, so a row's ⋯ menu can share its own.
 */
export function RowContextMenuItems({
  children,
  finalFocus,
}: {
  children: React.ReactNode;
  finalFocus?: React.ComponentProps<typeof DropdownMenuContent>["finalFocus"];
}) {
  const scope = React.use(RowMenuContext);
  const register = scope?.register;
  React.useEffect(() => register?.(), [register]);
  const at = scope?.at;
  const anchor = React.useMemo(
    () => ({
      getBoundingClientRect: () => DOMRect.fromRect({ x: at?.x, y: at?.y }),
    }),
    [at]
  );
  // Most rows never open theirs.
  if (!scope || !at) return null;
  return (
    <DropdownMenu
      open={scope.open}
      onOpenChange={scope.setOpen}
      onOpenChangeComplete={scope.onOpenChangeComplete}
    >
      <MenuPrimitive.Portal>
        {/* A right-click outside closes this menu, without the browser's. */}
        <MenuPrimitive.Backdrop
          className="fixed inset-0 z-50"
          onContextMenu={(event) => event.preventDefault()}
        />
      </MenuPrimitive.Portal>
      <DropdownMenuContent
        anchor={anchor}
        sideOffset={0}
        className="min-w-40"
        finalFocus={finalFocus}
        onContextMenu={(event) => event.preventDefault()}
      >
        {at.link ? <LinkItems href={at.link} /> : null}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the browser's own link menu, replaced here, is mostly used for. */
function LinkItems({ href }: { href: string }) {
  const t = useTranslations("common");
  async function copy() {
    try {
      await navigator.clipboard.writeText(href);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  }
  return (
    <>
      <DropdownMenuItem
        render={<a href={href} target="_blank" rel="noreferrer" />}
      >
        <ExternalLink />
        {t("openInNewTab")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => void copy()}>
        <Copy />
        {t("copyLink")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}
