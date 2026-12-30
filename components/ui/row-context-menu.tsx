import { Copy, ExternalLink } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

type RowMenuScope = {
  /** Announces items to show; the returned function withdraws them. */
  register: () => () => void;
  /** The link the open menu is about, as an absolute URL. */
  link: string | null;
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
  // Text selected before the press. Chrome on macOS selects the word under the
  // pointer before it sends `contextmenu`, which is not the user's selection.
  const selectedAtPress = React.useRef<boolean | null>(null);
  const [link, setLink] = React.useState<string | null>(null);
  const register = React.useCallback(() => {
    items.current += 1;
    return () => {
      items.current -= 1;
    };
  }, []);
  const scope = React.useMemo(() => ({ register, link }), [register, link]);

  return (
    <RowMenuContext value={scope}>
      <ContextMenu onOpenChangeComplete={onOpenChangeComplete}>
        <ContextMenuTrigger
          render={render}
          // Base UI turns this off for its long press, which is off here.
          style={{ WebkitTouchCallout: "default" }}
          onTouchStart={(event) => event.preventBaseUIHandler()}
          onPointerDown={(event) => {
            selectedAtPress.current = hasSelection(event.currentTarget);
          }}
          onClick={() => {
            selectedAtPress.current = null;
          }}
          onContextMenu={(event) => {
            const row = event.currentTarget;
            // Null when the keyboard's menu key opened it.
            const selected = selectedAtPress.current ?? hasSelection(row);
            selectedAtPress.current = null;
            const target = event.target as Element;
            // From a dialog or menu the row opened: React bubbles it here
            // through the portal, but it did not happen on the row.
            if (!row.contains(target)) {
              event.preventBaseUIHandler();
              return;
            }
            const touch =
              (event.nativeEvent as PointerEvent).pointerType === "touch";
            if (
              touch ||
              items.current === 0 ||
              target.closest(EDITABLE) ||
              selected
            ) {
              event.preventBaseUIHandler();
              // Base UI also cancels the browser's menu from a listener on
              // `document`, which this keeps the event from reaching.
              event.stopPropagation();
              return;
            }
            setLink(linkFor(row, target));
          }}
        >
          {children}
        </ContextMenuTrigger>
        {menu ? <RowContextMenuItems>{menu}</RowContextMenuItems> : null}
      </ContextMenu>
    </RowMenuContext>
  );
}

/**
 * The items of the enclosing row's context menu; nothing outside of one. A
 * context menu is built from the same Base UI menu parts as a dropdown, so
 * the `DropdownMenu*` items of the row's ⋯ menu work here unchanged.
 */
export function RowContextMenuItems({
  children,
  finalFocus,
}: {
  children: React.ReactNode;
  finalFocus?: React.ComponentProps<typeof ContextMenuContent>["finalFocus"];
}) {
  const scope = React.use(RowMenuContext);
  const register = scope?.register;
  React.useEffect(() => register?.(), [register]);
  if (!scope) return null;
  return (
    <ContextMenuContent finalFocus={finalFocus}>
      {scope.link ? <LinkItems href={scope.link} /> : null}
      {children}
    </ContextMenuContent>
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
      <ContextMenuItem
        render={<a href={href} target="_blank" rel="noreferrer" />}
      >
        <ExternalLink />
        {t("openInNewTab")}
      </ContextMenuItem>
      <ContextMenuItem onClick={() => void copy()}>
        <Copy />
        {t("copyLink")}
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  );
}
