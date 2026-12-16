import { useQuery } from "@tanstack/react-query";
import {
  FolderClock,
  Play,
  Save,
  Square,
  SquareDashedText,
  TextCursorInput,
} from "lucide-react";
import * as React from "react";
import { useDefaultLayout } from "react-resizable-panels";
import { useTranslations } from "use-intl";
import { DatabasePicker } from "@/components/database-picker";
import { Button } from "@/components/ui/button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Skeleton } from "@/components/ui/skeleton";
import { useMediaQuery } from "@/hooks/use-media-query";
import type { EnvironmentKind } from "@/lib/actions/types";
import { dbClientOffersDatabase } from "@/lib/db-client/access";
import type { DatabaseType } from "@/lib/services";
import { ApiError } from "@/web/api/client";
import type { DatabaseEntry } from "@/web/api/databases";
import {
  cancelDbQuery,
  type DbRun,
  dbClientAccessQuery,
  dbObjectsQuery,
  runDbQuery,
} from "@/web/api/db-client";
import { AccessBadge, type DbClientAccessView } from "./access-badge";
import { DbClientAlert } from "./db-client-alert";
import { DbClientUnavailable } from "./db-client-unavailable";
import { SaveQueryDialog } from "./save-query-dialog";
import { SqlConfirmDialog } from "./sql-confirm-dialog";
import { SqlEditor, type SqlEditorHandle } from "./sql-editor";
import { SqlLibrary } from "./sql-library";
import { SqlResults } from "./sql-results";
import {
  catalogNamespace,
  changesSchema,
  confirmIndexes,
  statementAt,
  statementTexts,
} from "./sql-script";
import { failureOf, useDbClientErrorText } from "./use-db-client-error-text";

// The SQL tab of an environment's Databases page (DB client, spec Goal 5):
// the database picker, the caller's access (badge + reason), the editor
// (engine dialect, completion from the database's objects), Run all
// (Ctrl/Cmd+Enter) / Run selection / Run statement at cursor, Cancel while
// a run is under way, and the results per statement. The server decides
// everything that matters (the login, the typed confirm, the audit); the
// tab only words its answers. A refusal that needs the typed confirm opens
// the dialog and the run goes again with the database name.

type Outcome = { script: string; run: DbRun };

export function SqlTab({
  environmentId,
  environmentKind,
  databases,
  database,
  onDatabaseChange,
  settingsHref,
}: {
  environmentId: string;
  environmentKind: EnvironmentKind | null;
  databases: DatabaseEntry[];
  database: string;
  onDatabaseChange: (database: string) => void;
  // The environment's Database settings, for users who may change them;
  // null hides the link.
  settingsHref: string | null;
}) {
  const t = useTranslations("databases.sql");
  const access = useQuery(dbClientAccessQuery(environmentId));
  if (access.isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }
  if (access.isError) {
    return (
      <DbClientUnavailable
        title={t("unavailableTitle")}
        failure={failureOf(access.error)}
        settingsHref={settingsHref}
      />
    );
  }
  return (
    <SqlWorkspace
      environmentId={environmentId}
      environmentKind={environmentKind}
      databases={databases}
      database={database}
      onDatabaseChange={onDatabaseChange}
      access={access.data}
    />
  );
}

function SqlWorkspace({
  environmentId,
  environmentKind,
  databases,
  database,
  onDatabaseChange,
  access,
}: {
  environmentId: string;
  environmentKind: EnvironmentKind | null;
  databases: DatabaseEntry[];
  database: string;
  onDatabaseChange: (database: string) => void;
  access: DbClientAccessView;
}) {
  const t = useTranslations("databases.sql");
  // The `md` breakpoint: from there the editor and the results share the
  // height in a resizable split; below it they stack at fixed heights.
  const bounded = useMediaQuery("(min-width: 48rem)");
  const split = useDefaultLayout({
    id: "menara:sql-split",
    panelIds: ["editor", "results"],
  });
  const errorText = useDbClientErrorText();
  const engine = access.engine as DatabaseType;
  const target = React.useMemo(
    () => ({ environmentId, database }),
    [environmentId, database]
  );
  const editor = React.useRef<SqlEditorHandle>(null);
  const [script, setScript] = React.useState("");
  // The text last run, opened or saved: Open asks before replacing
  // anything else.
  const [baseline, setBaseline] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [canceling, setCanceling] = React.useState(false);
  const [outcome, setOutcome] = React.useState<Outcome | null>(null);
  const [refusal, setRefusal] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<{
    script: string;
    statements: { index: number; text: string }[];
  } | null>(null);
  const [libraryOpen, setLibraryOpen] = React.useState(false);
  const [saveOpen, setSaveOpen] = React.useState(false);

  // Completion only: a failure (dbClientBusy while a run holds the
  // session, which the object list shares) leaves the editor without
  // table names until the next try after a run.
  const objects = useQuery(dbObjectsQuery(target));
  const schema = React.useMemo(
    () => (objects.data ? catalogNamespace(objects.data) : undefined),
    [objects.data]
  );
  const refetchObjects = objects.refetch;
  const objectsFailed = objects.isError;

  // A different database: the last run's results belong to the old one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on the database only
  React.useEffect(() => {
    setOutcome(null);
    setRefusal(null);
  }, [database]);

  const execute = React.useCallback(
    async (text: string, confirmDatabase?: string) => {
      if (text.trim() === "" || running) return;
      editor.current?.dismiss();
      setRunning(true);
      setRefusal(null);
      let changedSchema = false;
      try {
        const run = await runDbQuery(target, text, confirmDatabase);
        setOutcome({ script: text, run });
        setBaseline(script);
        changedSchema = run.results.some(
          (result) =>
            !("error" in result) &&
            changesSchema(engine, text.slice(result.start, result.end))
        );
      } catch (error) {
        const failure = failureOf(error);
        if (
          error instanceof ApiError &&
          failure.code === "dbClientConfirmRequired"
        ) {
          setConfirm({
            script: text,
            statements: statementTexts(
              engine,
              text,
              confirmIndexes(failure.params?.statements)
            ),
          });
        } else {
          setRefusal(errorText(failure));
        }
      } finally {
        setRunning(false);
        setCanceling(false);
      }
      if (changedSchema || objectsFailed) void refetchObjects();
    },
    [running, target, engine, errorText, objectsFailed, refetchObjects, script]
  );

  const runAll = () => void execute(script);
  const runSelection = () => {
    const selected = editor.current?.selection() ?? "";
    if (selected.trim() === "") {
      setRefusal(t("selectFirst"));
      return;
    }
    void execute(selected);
  };
  const runStatement = () => {
    const statement = statementAt(
      engine,
      script,
      editor.current?.cursor() ?? 0
    );
    if (statement) void execute(statement.text);
  };

  async function cancel() {
    setCanceling(true);
    try {
      await cancelDbQuery(target);
    } catch (error) {
      setRefusal(errorText(failureOf(error)));
      setCanceling(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-64 shrink-0">
          <DatabasePicker
            id="db-client-database"
            // Never another environment's database on the same server.
            databases={databases.filter((entry) =>
              dbClientOffersDatabase(
                access.engine,
                entry.name,
                access.databaseScope
              )
            )}
            value={database}
            onChange={onDatabaseChange}
            disabled={running}
            defaultSuffix={t("defaultSuffix")}
            placeholder={t("pickDatabase")}
            searchPlaceholder={t("searchDatabases")}
            emptyText={t("noDatabaseMatch")}
          />
        </div>
        <AccessBadge access={access} environmentKind={environmentKind} />
        <div className="ms-auto flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={script.trim() === ""}
            onClick={() => setSaveOpen(true)}
          >
            <Save data-icon="inline-start" />
            {t("saveQuery")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={t("library")}
            title={t("library")}
            onClick={() => setLibraryOpen(true)}
          >
            <FolderClock />
          </Button>
        </div>
      </div>

      {bounded ? (
        <ResizablePanelGroup
          id="menara:sql-split"
          orientation="vertical"
          className="min-h-0 flex-1"
          defaultLayout={split.defaultLayout}
          onLayoutChanged={split.onLayoutChanged}
        >
          <ResizablePanel id="editor" defaultSize="30%" minSize="20%">
            <div className="h-full pb-3">
              <div
                className={
                  bounded
                    ? "h-full overflow-hidden rounded-lg border"
                    : "h-56 min-h-32 shrink-0 resize-y overflow-hidden rounded-lg border"
                }
              >
                <SqlEditor
                  ref={editor}
                  value={script}
                  onChange={setScript}
                  engine={engine}
                  database={database}
                  schema={schema}
                  onRunAll={runAll}
                />
              </div>
            </div>
          </ResizablePanel>
          <ResizableHandle aria-label={t("resizeEditor")} />
          <ResizablePanel id="results" defaultSize="70%" minSize="25%">
            <div className="flex h-full min-h-0 flex-col gap-3 pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={running || script.trim() === ""}
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  onClick={runAll}
                >
                  <Play data-icon="inline-start" />
                  {t("runAll")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={running || script.trim() === ""}
                  onClick={runSelection}
                >
                  <SquareDashedText data-icon="inline-start" />
                  {t("runSelection")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={running || script.trim() === ""}
                  onClick={runStatement}
                >
                  <TextCursorInput data-icon="inline-start" />
                  {t("runStatement")}
                </Button>
                {running ? (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={canceling}
                    onClick={() => void cancel()}
                  >
                    <Square data-icon="inline-start" />
                    {t("cancel")}
                  </Button>
                ) : null}
                <span className="ms-auto text-xs text-muted-foreground">
                  {running ? t("running") : t("shortcutHint")}
                </span>
              </div>

              {refusal ? (
                <DbClientAlert>
                  <p>{refusal}</p>
                </DbClientAlert>
              ) : null}

              {outcome?.run.inTransaction ? (
                <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
                  {t("transactionOpen")}
                </p>
              ) : null}

              {outcome ? (
                <SqlResults
                  key={outcome.run.runId}
                  target={target}
                  script={outcome.script}
                  run={outcome.run}
                  login={access.login}
                  engine={engine}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t("noResults")}
                </p>
              )}
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <>
          <div
            className={
              bounded
                ? "h-full overflow-hidden rounded-lg border"
                : "h-56 min-h-32 shrink-0 resize-y overflow-hidden rounded-lg border"
            }
          >
            <SqlEditor
              ref={editor}
              value={script}
              onChange={setScript}
              engine={engine}
              database={database}
              schema={schema}
              onRunAll={runAll}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={running || script.trim() === ""}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onClick={runAll}
            >
              <Play data-icon="inline-start" />
              {t("runAll")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={running || script.trim() === ""}
              onClick={runSelection}
            >
              <SquareDashedText data-icon="inline-start" />
              {t("runSelection")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={running || script.trim() === ""}
              onClick={runStatement}
            >
              <TextCursorInput data-icon="inline-start" />
              {t("runStatement")}
            </Button>
            {running ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={canceling}
                onClick={() => void cancel()}
              >
                <Square data-icon="inline-start" />
                {t("cancel")}
              </Button>
            ) : null}
            <span className="ms-auto text-xs text-muted-foreground">
              {running ? t("running") : t("shortcutHint")}
            </span>
          </div>

          {refusal ? (
            <DbClientAlert>
              <p>{refusal}</p>
            </DbClientAlert>
          ) : null}

          {outcome?.run.inTransaction ? (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
              {t("transactionOpen")}
            </p>
          ) : null}

          {outcome ? (
            <SqlResults
              key={outcome.run.runId}
              target={target}
              script={outcome.script}
              run={outcome.run}
              login={access.login}
              engine={engine}
            />
          ) : (
            <p className="text-sm text-muted-foreground">{t("noResults")}</p>
          )}
        </>
      )}

      <SqlConfirmDialog
        database={database}
        statements={confirm?.statements ?? null}
        onCancel={() => setConfirm(null)}
        returnFocusTo={() => editor.current?.element() ?? null}
        onConfirm={(typed) => {
          const pending = confirm;
          setConfirm(null);
          if (pending) void execute(pending.script, typed);
        }}
      />
      <SqlLibrary
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        target={target}
        editorText={script}
        editorDirty={script.trim() !== "" && script !== baseline}
        onInsert={(text) => {
          setLibraryOpen(false);
          editor.current?.insert(text);
        }}
        onOpen={(text) => {
          setLibraryOpen(false);
          setScript(text);
          setBaseline(text);
        }}
      />
      <SaveQueryDialog
        open={saveOpen}
        onOpenChange={setSaveOpen}
        environmentId={environmentId}
        database={database}
        text={script}
        onSaved={() => setBaseline(script)}
      />
    </div>
  );
}
