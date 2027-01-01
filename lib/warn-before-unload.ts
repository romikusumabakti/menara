/**
 * Has the browser ask before the tab is closed, reloaded or left for another
 * site. Its words are its own. Returns what takes that back.
 */
export function warnBeforeUnload(): () => void {
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}
