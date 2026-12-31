import * as React from "react";

// Where a list of messages is scrolled to. The rule is one: what is being
// read stays where it is, whatever changes above or below it; a reader at the
// end stays at the end. The shared message scroller does not fit here: it
// stops following the end at a wheel turn that scrolls nothing, and after
// older messages come it holds the row, not the text in it, which moves when
// the row loses its author line.

/** Within this many pixels of the end counts as being there. */
const END_PX = 8;
/** How much of what is above stays visible over the place opened at. */
const PEEK_PX = 48;

/** Marks the part of a row that must not move: its text. */
const TEXT = "[data-chat-text]";
/** What a text is made of: any of these may be what is being read. */
const BLOCKS = "p, li, pre, tr, h1, h2, h3, h4, h5, h6";

/** What is on screen, told after every scroll, resize and change. */
export type MessageView = {
  /** At the newest message. */
  atEnd: boolean;
  /** Less than a screen away from the first or the last loaded message. */
  nearStart: boolean;
  nearEnd: boolean;
  /** The newest message on screen to its end; null for none. */
  newestId: string | null;
};

type Place = { element: Element; top: number; text: string };

const placeOf = (element: Element, top: number): Place => ({
  element,
  top,
  text: element.textContent ?? "",
});

/**
 * How far what was recorded has moved. An edit renders new text into the
 * elements that are there, so the same text in the same message counts first;
 * only without any such text, the element that holds another one now.
 */
function movedBy(
  places: readonly Place[],
  topOf: (element: Element) => number
): number | null {
  const present = places.filter(({ element }) => element.isConnected);
  for (const { element, top, text } of present) {
    const isSame = (e: Element) => e.textContent === text;
    const same = isSame(element)
      ? element
      : [...(element.closest(TEXT)?.querySelectorAll(BLOCKS) ?? [])].find(
          isSame
        );
    if (same) return topOf(same) - top;
  }
  const [first] = present;
  return first ? topOf(first.element) - first.top : null;
}

export function useMessageScroll({
  atNewest,
  open,
  onView,
}: {
  /** The newest message is loaded: the end of the list is the end. */
  atNewest: boolean;
  /** Goes to the first place, once the list is on screen. */
  open: () => void;
  onView: (view: MessageView) => void;
}) {
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const contentRef = React.useRef<HTMLOListElement>(null);
  const latest = React.useRef({ atNewest, open, onView });
  const state = React.useRef({
    /** Opened at its first place; nothing is told before. */
    placed: false,
    following: false,
    /** As it was at the last change. */
    atNewest,
    /** The end is not followed for now (see `hold`). */
    held: false,
    /** What starts on screen, block by block, and its distance from its top. */
    places: [] as Place[],
    /** The last position, and the last one set here. */
    top: 0,
    own: -1,
  });

  const [actions] = React.useState(() => {
    const parts = () => {
      const viewport = viewportRef.current;
      const content = contentRef.current;
      // Without a height it is not on screen, on a narrow page behind another
      // pane: the place is kept for when it is back.
      if (!(viewport?.clientHeight && content)) return null;
      return { viewport, content };
    };
    const topIn = (viewport: Element, element: Element) =>
      element.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top;

    const setTop = (viewport: Element, top: number) => {
      viewport.scrollTop = top;
      state.current.top = viewport.scrollTop;
      state.current.own = viewport.scrollTop;
    };

    const record = (viewport: Element, content: Element) => {
      const { top, bottom } = viewport.getBoundingClientRect();
      const places: Place[] = [];
      // The innermost one across the top edge, for when nothing starts below.
      let across: Place | undefined;
      for (const text of content.querySelectorAll(TEXT)) {
        const box = text.getBoundingClientRect();
        if (box.top >= bottom) break;
        if (box.bottom <= top) continue;
        const blocks = [...text.querySelectorAll(BLOCKS)];
        for (const element of blocks.length > 0 ? blocks : [text]) {
          const block = element.getBoundingClientRect();
          if (block.top >= bottom) break;
          if (block.bottom <= top) continue;
          const place = placeOf(element, block.top - top);
          // Not one that starts above: it may still grow above the edge.
          if (block.top >= top) places.push(place);
          else across = place;
        }
      }
      if (places.length === 0 && across) places.push(across);
      state.current.places = places;
    };

    const isAtEnd = (viewport: Element) =>
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <=
      END_PX;

    const tell = () => {
      const found = parts();
      if (!(found && state.current.placed)) return;
      const { viewport, content } = found;
      const { top, bottom } = viewport.getBoundingClientRect();
      const newest = [
        ...content.querySelectorAll<HTMLElement>("[data-message-id]"),
      ].findLast((row) => {
        const box = row.getBoundingClientRect();
        // Not one above the screen: the user's own unsent text may fill it.
        if (box.bottom <= top) return false;
        // One taller than the screen counts from where it fills it.
        return box.bottom <= bottom + END_PX || box.top <= top;
      });
      const { scrollTop, clientHeight, scrollHeight } = viewport;
      latest.current.onView({
        atEnd: latest.current.atNewest && isAtEnd(viewport),
        nearStart: scrollTop < clientHeight,
        nearEnd: scrollHeight - scrollTop - clientHeight < clientHeight,
        newestId: newest?.dataset.messageId ?? null,
      });
    };

    /** After a change of the content or its size. */
    const keep = () => {
      const found = parts();
      if (!found) return;
      if (!state.current.placed) return latest.current.open();
      const { viewport, content } = found;
      const { atNewest } = latest.current;
      // More was missed than is loaded: that is read from here on, not run
      // past. The last of it loaded at the very end, this is the end again.
      if (!atNewest) state.current.following = false;
      else if (!state.current.atNewest && isAtEnd(viewport)) {
        state.current.following = true;
      }
      const missed = !atNewest && state.current.atNewest;
      state.current.atNewest = atNewest;
      const { following, held, places } = state.current;
      if (following && !held) {
        setTop(viewport, viewport.scrollHeight);
        record(viewport, content);
      } else {
        const by = movedBy(places, (element) => topIn(viewport, element));
        // Less is rounding, and would add up.
        if (by !== null && Math.abs(by) >= 1) {
          setTop(viewport, viewport.scrollTop + by);
        }
        if (by === null) record(viewport, content);
      }
      // The list may still go to the first missed one. Its new height tells.
      if (!missed) tell();
    };

    const onScroll = () => {
      const found = parts();
      if (!found) return;
      const { viewport, content } = found;
      const now = state.current;
      const top = viewport.scrollTop;
      if (Math.abs(top - now.own) >= 1) {
        now.own = -1;
        // Still following when the content just grew: only going up leaves.
        now.following =
          latest.current.atNewest &&
          (isAtEnd(viewport) || (now.following && top >= now.top));
        record(viewport, content);
      }
      now.top = top;
      tell();
    };

    const settle = (following: boolean, places: Place[] | null) => {
      const found = parts();
      if (!found) return;
      Object.assign(state.current, { placed: true, following, held: false });
      if (places) state.current.places = places;
      else record(found.viewport, found.content);
      tell();
    };

    return {
      keep,
      tell,
      onScroll,
      /** To the newest message, and stays there. */
      toEnd() {
        const found = parts();
        if (!found) return;
        setTop(found.viewport, found.viewport.scrollHeight);
        settle(latest.current.atNewest, null);
      },
      /**
       * Brings a message to the top with a little of what is above it, or to
       * the middle. It is held there until the reader scrolls.
       */
      toMessage(element: Element, align: "start" | "center"): boolean {
        const found = parts();
        if (!found) return false;
        const { viewport } = found;
        const height = element.getBoundingClientRect().height;
        const space = (viewport.clientHeight - height) / 2;
        const above = align === "center" ? Math.max(space, PEEK_PX) : PEEK_PX;
        const top = topIn(viewport, element) + viewport.scrollTop - above;
        const last = viewport.scrollHeight - viewport.clientHeight;
        setTop(viewport, top);
        // All that follows fits: that is the end.
        settle(latest.current.atNewest && top >= last - END_PX, [
          placeOf(element, topIn(viewport, element)),
        ]);
        return true;
      },
      /** Whether new messages leave the end where it is, instead of following. */
      hold(held: boolean) {
        state.current.held = held;
      },
    };
  });

  React.useLayoutEffect(() => {
    latest.current = { atNewest, open, onView };
    actions.keep();
  });

  React.useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!(viewport && content)) return;
    viewport.addEventListener("scroll", actions.onScroll, { passive: true });
    // Code is highlighted and pictures load after the first layout.
    const observer = new ResizeObserver(() => actions.keep());
    observer.observe(viewport);
    observer.observe(content);
    return () => {
      viewport.removeEventListener("scroll", actions.onScroll);
      observer.disconnect();
    };
  }, [actions]);

  const { toEnd, toMessage, hold, tell } = actions;
  return { viewportRef, contentRef, toEnd, toMessage, hold, tell };
}
