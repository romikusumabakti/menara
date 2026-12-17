// @vitest-environment happy-dom
// The issue activity timeline: comment threads and change events merged by
// time, runs of one actor's events within 5 minutes grouped into one row, a
// Comments / All activity filter kept in localStorage, a description edit
// without values, and deleted values distinct from "none".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import messages from "../messages/en.json";
import {
  buildTimeline,
  type CommentThreadModel,
  type IssueEvent,
  IssueTimeline,
  TIMELINE_FILTER_KEY,
} from "../web/routes/$locale/_app/-components/project/issue-timeline";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const RAJA = { id: "u1", name: "Raja", image: null };
const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();

function event(
  id: string,
  minute: number,
  over: Partial<IssueEvent> = {}
): IssueEvent {
  return {
    id,
    field: "status",
    from: "open",
    to: "in_progress",
    fromMissing: false,
    toMissing: false,
    actor: RAJA,
    at: at(minute),
    source: "menara",
    ...over,
  };
}

function thread(id: string, minute: number): CommentThreadModel {
  return {
    root: { id, createdAt: at(minute) } as CommentThreadModel["root"],
    replies: [],
  };
}

describe("buildTimeline", () => {
  it("interleaves comments and events oldest first", () => {
    const entries = buildTimeline(
      [thread("c1", 10), thread("c2", 40)],
      [
        event("e1", 5),
        event("e2", 20, { actor: { name: "Bo" } }),
        event("e3", 50),
      ],
      "all"
    );
    expect(
      entries.map((e) =>
        e.kind === "thread" ? e.thread.root.id : e.events[0]?.id
      )
    ).toEqual(["e1", "c1", "e2", "c2", "e3"]);
  });

  it("groups 3 events by one actor within 2 minutes into one row", () => {
    const entries = buildTimeline(
      [],
      [
        event("e1", 0),
        event("e2", 1, { field: "priority", from: "low", to: "high" }),
        event("e3", 2, { field: "type", from: "task", to: "bug" }),
      ],
      "all"
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "events" });
    expect(entries[0]?.kind === "events" && entries[0].events).toHaveLength(3);
  });

  it("does not group across actors, a comment, or a gap over 5 minutes", () => {
    expect(
      buildTimeline(
        [thread("c1", 3)],
        [
          event("e1", 0),
          event("e2", 6, { actor: { name: "Bo" } }),
          event("e3", 12),
          event("e4", 20),
        ],
        "all"
      ).map((e) => e.kind)
    ).toEqual(["events", "thread", "events", "events", "events"]);
  });

  it("drops events under the comments filter", () => {
    const entries = buildTimeline(
      [thread("c1", 3)],
      [event("e1", 0)],
      "comments"
    );
    expect(entries.map((e) => e.kind)).toEqual(["thread"]);
  });
});

describe("IssueTimeline", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(events: IssueEvent[], threads = [thread("c1", 10)]) {
    act(() => {
      root.render(
        <IntlProvider locale="en" messages={messages}>
          <IssueTimeline
            threads={threads}
            events={events}
            empty={<p>nothing</p>}
            renderThread={(th) => (
              <li key={th.root.id} data-testid="thread">
                comment
              </li>
            )}
          />
        </IntlProvider>
      );
    });
  }
  const rows = () => [...container.querySelectorAll("[data-slot=issue-event]")];

  it("renders a grouped row with translated values and the actor", () => {
    render([
      event("e1", 0),
      event("e2", 1, { field: "priority", from: "low", to: "high" }),
      event("e3", 2, { field: "assignee", from: null, to: "Bo" }),
    ]);
    expect(rows()).toHaveLength(1);
    const text = rows()[0]?.textContent ?? "";
    expect(text).toContain("Raja");
    expect(text).toContain("changed status Open → In progress");
    expect(text).toContain("changed priority Low → High");
    expect(text).toContain("changed assignee None → Bo");
  });

  it("renders a description edit without values", () => {
    render([event("e1", 0, { field: "description", from: null, to: null })]);
    const text = rows()[0]?.textContent ?? "";
    expect(text).toContain("edited the description");
    expect(text).not.toContain("→");
  });

  it("shows a deleted value as (deleted), not as none", () => {
    render([
      event("e1", 0, {
        field: "assignee",
        from: null,
        fromMissing: true,
        to: null,
      }),
    ]);
    const text = rows()[0]?.textContent ?? "";
    expect(text).toContain("(deleted) → None");
  });

  it("shows Jira values as they are", () => {
    render([
      event("e1", 0, {
        source: "jira",
        from: "To Do",
        to: "Code Review",
        actor: { name: "Wella" },
      }),
    ]);
    const text = rows()[0]?.textContent ?? "";
    expect(text).toContain("Wella");
    expect(text).toContain("To Do → Code Review");
  });

  it("filters events out and remembers the choice", () => {
    render([event("e1", 0)]);
    expect(rows()).toHaveLength(1);
    const commentsTab = [...container.querySelectorAll("[role=tab]")].find(
      (b) => b.textContent === "Comments"
    ) as HTMLElement;
    act(() => commentsTab.click());
    expect(rows()).toHaveLength(0);
    expect(container.querySelectorAll("[data-testid=thread]")).toHaveLength(1);
    expect(localStorage.getItem(TIMELINE_FILTER_KEY)).toBe("comments");

    // A fresh mount restores it.
    act(() => root.unmount());
    root = createRoot(container);
    render([event("e1", 0)]);
    expect(rows()).toHaveLength(0);
  });
});
