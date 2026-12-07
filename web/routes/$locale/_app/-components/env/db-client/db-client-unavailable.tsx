import { DatabaseZap } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Link } from "@/i18n/navigation";
import {
  type DbClientFailure,
  SETTINGS_FIXABLE,
  useDbClientErrorText,
} from "./use-db-client-error-text";

/**
 * Why the DB client can't open this environment's database (the SQL and
 * Data tabs), and where to fix it when the Database settings can.
 */
export function DbClientUnavailable({
  title,
  failure,
  settingsHref,
}: {
  title: string;
  failure: DbClientFailure;
  settingsHref: string | null;
}) {
  const t = useTranslations("databases.sql");
  const errorText = useDbClientErrorText();
  const fixable =
    failure.code !== undefined && SETTINGS_FIXABLE.has(failure.code);
  return (
    <Empty className="border border-dashed">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <DatabaseZap />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{errorText(failure)}</EmptyDescription>
      </EmptyHeader>
      {fixable && settingsHref ? (
        <EmptyContent>
          <Button
            render={<Link href={settingsHref} />}
            nativeButton={false}
            variant="outline"
          >
            {t("openSettings")}
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}
