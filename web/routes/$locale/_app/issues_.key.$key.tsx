import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { resolveIssueKey } from "@/web/api/issues";

// `issues_`: not nested under the Issues list route, so its loader never runs.
// An issue key written anywhere (a comment's "ACME-12", a Jira key like
// "BETA-7"): open the issue it names, or the not-found page when the key is
// unknown or its project is hidden from this user.
export const Route = createFileRoute("/$locale/_app/issues_/key/$key")({
  beforeLoad: async ({ params: { locale, key } }) => {
    const target = await resolveIssueKey(key);
    if (!target) throw notFound();
    throw redirect({
      href: `/${locale}/${target.projectKey}/issues/${target.number}`,
      replace: true,
    });
  },
});
