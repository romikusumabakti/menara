import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { useTranslations } from "use-intl";
import { SearchSelect } from "@/components/search-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  type RegistrableRepoRow,
  registrableReposQuery,
} from "@/web/api/ci-connections";
import { ApiError } from "@/web/api/client";
import { importRepository } from "@/web/api/deploys";

export type ImportedRepository = Awaited<ReturnType<typeof importRepository>>;

const ERROR_CODES = [
  "componentKeyTaken",
  "pipelineFileExists",
  "repoLinked",
  "registrationRace",
  "componentChoiceRequired",
  "noRegistrationConnection",
  "repoNotFound",
  "importSourceFailed",
  "repoNotBuildable",
  "repoUnreadable",
  "ciUnavailable",
] as const;
type ErrorCode = (typeof ERROR_CODES)[number];
const isErrorCode = (code: string | undefined): code is ErrorCode =>
  (ERROR_CODES as readonly string[]).includes(code ?? "");

/**
 * Import repository: pick a repository of a CI connection and get a service
 * to target. A repository that builds several services asks which one. The
 * parent continues to the target form with the result.
 */
export function ImportRepositoryStep({
  environmentId,
  connections,
  targetedKeys,
  onImported,
}: {
  environmentId: string;
  connections: { id: string; name: string }[];
  // The services that already have a target in this environment.
  targetedKeys: readonly string[];
  onImported: (imported: ImportedRepository, repo: string) => Promise<void>;
}) {
  const t = useTranslations("deploys.import");
  const [picked, setPicked] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [choice, setChoice] = React.useState<{
    repo: RegistrableRepoRow;
    keys: string[];
  } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const only = connections.length === 1 ? (connections[0]?.id ?? null) : null;
  const connection = picked ?? only;
  const repos = useQuery(registrableReposQuery(connection));
  const taken = new Set(targetedKeys);
  const needle = search.trim().toLowerCase();
  const shown = (repos.data ?? []).filter((r) =>
    r.fullName.toLowerCase().includes(needle)
  );

  async function run(repo: RegistrableRepoRow, componentKey?: string) {
    if (connection === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const imported = await importRepository({
        environmentId,
        ciConnectionId: connection,
        forgeRemoteId: repo.forgeRemoteId,
        ...(componentKey && { componentKey }),
      });
      setChoice(null);
      // A service the environment already deploys has no free slot in the form.
      if (taken.has(imported.componentKey)) {
        setError(t("alreadyDeployed"));
        return;
      }
      await onImported(imported, repo.fullName);
    } catch (e) {
      if (e instanceof ApiError && e.code === "componentChoiceRequired") {
        const keys = String(e.params?.componentKeys ?? "")
          .split(",")
          .filter(Boolean);
        if (keys.length > 0) {
          setChoice({ repo, keys });
          return;
        }
      }
      if (e instanceof ApiError && isErrorCode(e.code)) {
        const key = e.params?.componentKey;
        setError(
          t(`errors.${e.code}`, key === undefined ? {} : { key: String(key) })
        );
      } else {
        setError(t("errors.generic"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {connections.length > 1 && (
        <Field>
          <FieldLabel htmlFor="import-connection">{t("connection")}</FieldLabel>
          <SearchSelect
            id="import-connection"
            value={picked}
            onChange={(value) => {
              setPicked(value);
              setChoice(null);
              setError(null);
            }}
            options={connections.map((c) => ({ value: c.id, label: c.name }))}
            placeholder={t("connectionPlaceholder")}
          />
        </Field>
      )}
      {connection !== null && (
        <Field>
          <FieldLabel htmlFor="import-search">{t("search")}</FieldLabel>
          <Input
            id="import-search"
            autoComplete="off"
            spellCheck={false}
            value={search}
            placeholder={t("searchPlaceholder")}
            onChange={(event) => setSearch(event.target.value)}
          />
        </Field>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {choice && (
        <div className="flex flex-col gap-2">
          <p className="text-sm">{t("chooseService")}</p>
          <div className="flex flex-wrap gap-2">
            {choice.keys.map((key) => (
              <Button
                key={key}
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || taken.has(key)}
                onClick={() => run(choice.repo, key)}
              >
                {key}
              </Button>
            ))}
          </div>
        </div>
      )}
      {repos.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-destructive">
            {t("loadFailed")}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void repos.refetch()}
          >
            {t("retry")}
          </Button>
        </div>
      ) : repos.data && shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          {shown.map((repo) => (
            <li key={repo.forgeRemoteId}>
              <button
                type="button"
                disabled={
                  busy ||
                  (repo.linkedComponentKey !== null &&
                    taken.has(repo.linkedComponentKey))
                }
                onClick={() => run(repo)}
                className="flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm hover:bg-accent disabled:opacity-50"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{repo.fullName}</span>
                  <span className="text-xs text-muted-foreground">
                    {t("defaultBranch", {
                      branch: repo.defaultBranch ?? "main",
                    })}
                  </span>
                </span>
                <Badge
                  variant={repo.linkedComponentKey ? "secondary" : "outline"}
                >
                  {repo.linkedComponentKey
                    ? taken.has(repo.linkedComponentKey)
                      ? t("alreadyDeployed")
                      : t("registered", { key: repo.linkedComponentKey })
                    : t("notRegistered")}
                </Badge>
              </button>
            </li>
          ))}
        </ul>
      )}
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("importing")}
        </p>
      )}
    </div>
  );
}
