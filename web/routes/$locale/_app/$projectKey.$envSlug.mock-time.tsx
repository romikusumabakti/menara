import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ServerCog } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import apiDocs from "@/docs/time-mocking-api.md?raw";
import { Link } from "@/i18n/navigation";
import { canProject } from "@/lib/permissions";
import { findService } from "@/lib/services";
import { getEnvironmentByIdQuery } from "@/web/api/environments";
import { loaderQuery } from "@/web/query-client";
import { ApiDocsSheet } from "./-components/env/mock-time/api-docs-sheet";
import { MockTime } from "./-components/env/mock-time/mock-time";
import { MockTimePending } from "./-components/env/skeletons";

export const Route = createFileRoute(
  "/$locale/_app/$projectKey/$envSlug/mock-time"
)({
  loader: async ({ context: { queryClient, environmentId } }) => {
    await loaderQuery(queryClient, getEnvironmentByIdQuery(environmentId));
  },
  pendingComponent: MockTimePending,
  component: MockTimePage,
});

function MockTimePage() {
  const { projectKey, envSlug } = Route.useParams();
  const { environmentId, role } = Route.useRouteContext();
  const t = useTranslations("mockTime");
  const tCommon = useTranslations("common");
  const environment = useSuspenseQuery(
    getEnvironmentByIdQuery(environmentId)
  ).data;

  if (!environment) {
    return <p>{tCommon("environmentNotFound")}</p>;
  }

  const header = (
    <PageHeader
      title={t("title")}
      subtitle={t("subtitle", {
        name: environment.name,
      })}
      action={<ApiDocsSheet content={apiDocs} />}
    />
  );

  // Mock time acts on the backend (its clock API or its server's clock); an
  // environment may have no backend service at all.
  const backend = findService(environment, "backend");
  if (!backend) {
    return (
      <Page>
        {header}
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerCog />
            </EmptyMedia>
            <EmptyTitle>{t("noBackend")}</EmptyTitle>
            <EmptyDescription>{t("noBackendDescription")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="empty:hidden">
            {canProject(role, { environment: ["update"] }) ? (
              <Button
                render={
                  <Link
                    href={`/${projectKey}/${envSlug}/settings?tab=source`}
                  />
                }
                nativeButton={false}
                variant="outline"
              >
                {t("openSettings")}
              </Button>
            ) : undefined}
          </EmptyContent>
        </Empty>
      </Page>
    );
  }

  return (
    <Page>
      {header}
      <MockTime environment={environment} />
    </Page>
  );
}

// One column for the header and the content, so the header's action lines up
// with the cards' right edge.
function Page({ children }: { children: ReactNode }) {
  return (
    <div
      data-slot="mock-time-page"
      className="flex w-full max-w-4xl flex-col gap-6"
    >
      {children}
    </div>
  );
}
