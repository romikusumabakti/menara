import { useQuery } from "@tanstack/react-query";
import {
  DatabaseZap,
  FolderClock,
  Play,
  Save,
  Square,
  TextCursorInput,
  TextSelect,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { DatabasePicker } from "@/components/database-picker";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "@/i18n/navigation";
import type { EnvironmentKind } from "@/lib/mcp/environment-rule";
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
import {
  type DbClientFailure,
  failureOf,
  SETTINGS_FIXABLE,
  useDbClientErrorText,
} from "./use-db-client-error-text";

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

/** Why the DB client can't open this environment's database, and where to fix it. */
function DbClientUnavailable({
  failure,
  settingsHref,
}: {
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
        <EmptyTitle>{t("unavailableTitle")}</EmptyTitle>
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
  const [cancelling, setCancelling] = React.useState(false);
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
        setCancelling(false);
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
    setCancelling(true);
    try {
      await cancelDbQuery(target);
    } catch (error) {
      setRefusal(errorText(failureOf(error)));
      setCancelling(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-64 shrink-0">
          <DatabasePicker
            id="db-client-database"
            databases={databases}
            value={database}
            onChange={onDatabaseChange}
            disabled={running}
            defaultSuffix={t("defaultSuffix")}
            placeholder={t("pickDatabase")}
            searchPlaceholder={t("searchDatabases")}
            emptyText={t("noDatabaseMatch")}
          />
        </div>
        <div className="min-w-0 flex-1">
          <AccessBadge access={access} environmentKind={environmentKind} />
        </div>
        <div className="flex items-center gap-2">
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

      <div className="h-56 min-h-32 shrink-0 resize-y overflow-hidden rounded-lg border">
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
          <TextSelect data-icon="inline-start" />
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
            disabled={cancelling}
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
