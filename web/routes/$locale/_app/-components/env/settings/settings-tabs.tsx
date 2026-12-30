import { useEffect, useState } from "react";
import { FormProvider } from "react-hook-form";
import { useTranslations } from "use-intl";
import { useProjectCan } from "@/components/project-role";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useRouter } from "@/i18n/navigation";
import { domainUrl } from "@/lib/domains/validation";
import { cn } from "@/lib/utils";
import type { DeployTargetState } from "@/web/api/deploys";
import type { EnvironmentDomain } from "@/web/api/environment-domains";
import type { MailpitSettings } from "@/web/api/mailpit-settings";
import { DeleteEnvironmentCard } from "../delete-environment-card";
import { DatabaseTab } from "./database-tab";
import { DomainTab } from "./domain-tab";
import { GeneralTab } from "./general-tab";
import { MailMockTimeTab } from "./mail-mock-time-tab";
import {
  type ServerOption,
  type SettingsEnvironment,
  type SettingsProject,
  serverOptions,
  useSettingsForm,
} from "./settings-form";
import { SourceDeployTab } from "./source-deploy-tab";
import { StorageTab } from "./storage-tab";
import { VariablesTab } from "./variables-tab";

export const SETTINGS_TABS = [
  "general",
  "variables",
  "source",
  "database",
  "storage",
  "domain",
  "mail",
] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number];

/**
 * The Settings page's search params: the open tab, and `add=target` to open
 * the add-target dialog (the Deploys page's empty state links there).
 */
export type SettingsSearch = {
  tab?: SettingsTabId;
  add?: "target";
  // The danger zone sits at the end of General (it used to be a tab):
  // `?tab=danger` links land there with the card scrolled into view.
  focus?: "danger";
};

export function settingsSearch(
  search: Record<string, unknown>
): SettingsSearch {
  if (search.tab === "danger" || search.focus === "danger") {
    return { tab: "general", focus: "danger" };
  }
  return {
    ...(SETTINGS_TABS.includes(search.tab as SettingsTabId) && {
      tab: search.tab as SettingsTabId,
    }),
    ...(search.add === "target" && { add: "target" as const }),
  };
}

const TAB_LABELS = {
  general: "tabGeneral",
  variables: "tabVariables",
  source: "tabSourceDeploy",
  database: "tabDatabase",
  storage: "tabStorage",
  domain: "tabDomain",
  mail: "tabMailMockTime",
} as const satisfies Record<SettingsTabId, string>;

/**
 * The environment's Settings: seven tabs over one form state. Each tab saves on
 * its own (Domain and Mailpit through their own APIs).
 */
export function EnvironmentSettingsTabs({
  environment,
  targets,
  domain,
  mailpit,
  servers,
  projects,
  projectKey,
  canManageServers,
  canDuplicate,
  tab: controlledTab,
  onTabChange,
  addingTarget,
  onAddingTargetChange,
  focusDanger = false,
}: {
  environment: SettingsEnvironment;
  targets: DeployTargetState[];
  domain: EnvironmentDomain;
  mailpit: MailpitSettings | null;
  // The servers the caller may bind: all of them with org server:manage,
  // else the ones placement admits (setup options).
  servers: ServerOption[];
  projects: SettingsProject[];
  projectKey: string;
  canManageServers: boolean;
  canDuplicate: boolean;
  tab?: SettingsTabId;
  onTabChange?: (tab: SettingsTabId) => void;
  // The add-target dialog of Source & Deploy, when the caller controls it.
  addingTarget?: boolean;
  onAddingTargetChange?: (open: boolean) => void;
  // Scroll the danger zone into view once (an old `?tab=danger` link).
  focusDanger?: boolean;
}) {
  const t = useTranslations("environmentSettings");
  const [ownTab, setOwnTab] = useState<SettingsTabId>("general");
  // Variables include secret values: the tab and its request need
  // variable:read, like the API. Without it a requested Variables tab
  // falls back to General.
  const canReadVariables = useProjectCan({ variable: ["read"] });
  const requestedTab = controlledTab ?? ownTab;
  const tab =
    requestedTab === "variables" && !canReadVariables
      ? "general"
      : requestedTab;
  const { form, saveTab } = useSettingsForm(environment, targets, {
    canManageServers,
    hasDomain: domain.domain !== null,
  });
  const options = serverOptions(environment, servers);
  const router = useRouter();

  useEffect(() => {
    if (focusDanger) {
      document
        .getElementById("danger-zone")
        ?.scrollIntoView({ block: "start" });
    }
  }, [focusDanger]);

  // A new URL name or project moves the page: open Settings at the new
  // address in place of the old one (which keeps redirecting there), with
  // the same search and hash (the open tab).
  async function saveGeneral() {
    const before = { projectId: environment.projectId, slug: environment.slug };
    const saved = await saveTab("general");
    if (
      !saved ||
      (saved.projectId === before.projectId && saved.slug === before.slug)
    ) {
      return;
    }
    const key =
      projects.find((p) => p.id === saved.projectId)?.key ?? projectKey;
    const { search, hash } = window.location;
    await router.replace(`/${key}/${saved.slug}/settings${search}${hash}`);
  }
  // Mirrors the server's rebinding rule: any deployment row of the
  // environment (every one belongs to a target) freezes it for engineers.
  const deployed = targets.some(
    (target) => target.recentDeployments.length > 0
  );

  return (
    <FormProvider {...form}>
      <Tabs
        value={tab}
        onValueChange={(value: SettingsTabId) => {
          setOwnTab(value);
          onTabChange?.(value);
        }}
        // Except on phones the Variables tab is bounded (only its table
        // scrolls); the form tabs keep normal page scroll.
        className={cn(
          "w-full max-w-4xl",
          tab === "variables" &&
            "md:@lg/page:flex md:@lg/page:min-h-0 md:@lg/page:flex-1 md:@lg/page:flex-col"
        )}
      >
        <TabsList variant="line" className="h-auto flex-wrap">
          {SETTINGS_TABS.filter(
            (id) => id !== "variables" || canReadVariables
          ).map((id) => (
            <TabsTrigger key={id} value={id}>
              {t(TAB_LABELS[id])}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="general">
          <GeneralTab
            environment={environment}
            domainUrl={domain.domain ? domainUrl(domain.domain.hostname) : null}
            projects={projects}
            projectKey={projectKey}
            canDuplicate={canDuplicate}
            onSave={saveGeneral}
            dangerZone={
              <Card
                id="danger-zone"
                className="scroll-mt-6 ring-destructive/50"
              >
                <CardHeader>
                  <CardTitle className="text-destructive">
                    {t("dangerZoneTitle")}
                  </CardTitle>
                  <CardDescription>
                    {t("dangerZoneDescription")}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <DeleteEnvironmentCard
                    environment={environment}
                    projectKey={projectKey}
                  />
                </CardContent>
              </Card>
            }
          />
        </TabsContent>

        {canReadVariables && (
          <TabsContent
            value="variables"
            className="md:@lg/page:flex md:@lg/page:min-h-0 md:@lg/page:flex-1 md:@lg/page:flex-col"
          >
            <VariablesTab environmentId={environment.id} />
          </TabsContent>
        )}

        <TabsContent value="source">
          <SourceDeployTab
            environment={environment}
            servers={options}
            canManageServers={canManageServers}
            deployed={deployed}
            adding={addingTarget}
            onAddingChange={onAddingTargetChange}
            onSave={async () => {
              await saveTab("source");
            }}
          />
        </TabsContent>

        <TabsContent value="database">
          <DatabaseTab
            environment={environment}
            servers={options}
            projectKey={projectKey}
            canManageServers={canManageServers}
            onSave={async () => {
              await saveTab("database");
            }}
          />
        </TabsContent>

        <TabsContent value="storage">
          <StorageTab environmentId={environment.id} />
        </TabsContent>

        <TabsContent value="domain">
          <DomainTab environmentId={environment.id} domain={domain} />
        </TabsContent>

        <TabsContent value="mail">
          <MailMockTimeTab
            environment={environment}
            mailpit={mailpit}
            canManageServers={canManageServers}
            onSave={async () => {
              await saveTab("mail");
            }}
          />
        </TabsContent>
      </Tabs>
    </FormProvider>
  );
}
