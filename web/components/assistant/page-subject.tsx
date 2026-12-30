import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import type { QuestionContextInput } from "@/lib/assistant/context";
import type { QuestionSubjectInput, RunKind } from "@/lib/assistant/subject";
import { listEnvironmentsQuery } from "@/web/api/environments";

/** The project and environment something belongs to; null where it has none. */
export type PagePlace = {
  projectId: string | null;
  environmentId: string | null;
};

/** An object on screen, as the assistant's question box names it. */
export type PageSubject = PagePlace & {
  subject: QuestionSubjectInput;
  /** Its bare name, as the server stores it (StoredSubject); may be empty. */
  label: string;
  runKind?: RunKind;
};

/** Shows something until the returned function takes it back. */
type Announce<T> = (value: T) => () => void;

/**
 * How a page tells the assistant beside it what it shows. Apart from the
 * assistant's own state, so that a page does not render again with it.
 */
export const PageAnnounceContext = React.createContext<{
  announceSubject: Announce<PageSubject>;
  announcePlace: Announce<PagePlace>;
}>({ announceSubject: () => () => {}, announcePlace: () => () => {} });

/** Announces `value` by content: pages build it anew on every render. */
function useAnnounce<T>(announce: Announce<T>, value: T | null) {
  const content = value && JSON.stringify(value);
  // A layout effect: undone too while the page is suspended, when it shows
  // its skeleton instead of the object.
  React.useLayoutEffect(
    () => (content ? announce(JSON.parse(content) as T) : undefined),
    [announce, content]
  );
}

/**
 * Tells the assistant which one object this page shows, so "this" means it;
 * null while there is none: still loading, failed to load, or one the server
 * would refuse this user. Taken back when the page goes.
 */
export function usePageSubject(subject: PageSubject | null): void {
  useAnnounce(React.useContext(PageAnnounceContext).announceSubject, subject);
}

/**
 * Tells the assistant which project or environment this page belongs to: its
 * chip follows it where no object on screen says better.
 */
export function usePagePlace(place: PagePlace | null): void {
  useAnnounce(React.useContext(PageAnnounceContext).announcePlace, place);
}

/** An environment and its project, from the list the app shell has loaded. */
export function useEnvironmentPlace(environmentId: string): PagePlace {
  const environments = useQuery(listEnvironmentsQuery()).data;
  const found = environments?.find((e) => e.id === environmentId);
  return { projectId: found?.projectId ?? null, environmentId };
}

/** The question context of a place: its environment, else its project. */
export function contextOfPlace(
  place: PagePlace | null
): QuestionContextInput | null {
  if (place?.environmentId) {
    return { kind: "environment", environmentId: place.environmentId };
  }
  return place?.projectId
    ? { kind: "project", projectId: place.projectId }
    : null;
}
