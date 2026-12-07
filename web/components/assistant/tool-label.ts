import type { useTranslations } from "use-intl";
import { toolLabelKey } from "./message-sources";

/**
 * A tool's label (`assistant.toolLabels.<tool>`); an action found with
 * find_actions that has none yet shows its tool name.
 */
export function toolLabel(
  t: ReturnType<typeof useTranslations<"assistant">>,
  tool: string
): string {
  const key = toolLabelKey(tool);
  return t.has(key as never) ? t(key as never) : tool;
}
