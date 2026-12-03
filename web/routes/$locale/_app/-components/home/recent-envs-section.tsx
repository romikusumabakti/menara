import { ChevronRight, ServerCog } from "lucide-react";
import { useTranslations } from "use-intl";
import { Link } from "@/i18n/navigation";
import { qualifiedEnvName, stripProjectPrefix } from "@/lib/nav-path";
import type { RecentEnvironment } from "@/web/api/home";
import { CompactSection, HomeSection } from "./home-section";
import { SectionError } from "./section-error";

export function RecentEnvsSection({
  environments,
}: {
  environments: RecentEnvironment[] | null;
}) {
  const t = useTranslations("homePage");
  if (environments && environments.length === 0) {
    return (
      <CompactSection
        icon={ServerCog}
        title={t("recent.title")}
        text={t("recent.empty")}
      />
    );
  }
  return (
    <HomeSection icon={ServerCog} title={t("recent.title")}>
      {environments === null ? (
        <SectionError />
      ) : (
        <ul className="flex flex-col divide-y">
          {environments.map((env) => (
            <li
              key={env.id}
              className="group relative flex items-center gap-1 pe-2 transition-colors hover:bg-muted/40"
            >
              <Link
                href={env.path}
                title={qualifiedEnvName(env.name, env.projectName)}
                className="flex min-w-0 flex-1 flex-col px-3 py-2 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
              >
                <span className="truncate text-sm">
                  {stripProjectPrefix(env.name, env.projectName)}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {env.projectName}
                </span>
              </Link>
              <ChevronRight className="pointer-events-none size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </li>
          ))}
        </ul>
      )}
    </HomeSection>
  );
}
