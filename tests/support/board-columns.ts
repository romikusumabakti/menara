import {
  type BoardColumns,
  type BoardIssue,
  STATUSES,
} from "@/components/issues-board";

/** Fully loaded board columns for a fixed set of cards. */
export function columnsOf(issues: BoardIssue[]): BoardColumns {
  return Object.fromEntries(
    STATUSES.map((status) => {
      const cards = issues.filter((i) => i.status === status);
      return [status, { issues: cards, total: cards.length }];
    })
  ) as BoardColumns;
}
