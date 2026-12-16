import {
  Eye,
  EyeOff,
  FileInput,
  FileText,
  KeyRound,
  ListPlus,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { useDialog } from "@/components/dialog-provider";
import { useProjectCan } from "@/components/project-role";
import { RelativeTime } from "@/components/relative-time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  type DataTableFacet,
} from "@/components/ui/data-table";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { RowActions } from "@/components/ui/row-actions";
import { Spinner } from "@/components/ui/spinner";
import { useMediaQuery } from "@/hooks/use-media-query";
import { facetFilterFn } from "@/lib/facet-filter";
import { canOrg } from "@/lib/permissions";
import { useMe } from "@/web/api/session";
import {
  applyVariableTemplate,
  deleteVariable,
  regenerateVariable,
  revealVariables,
  type VariableRow,
  type VariablesListing,
} from "@/web/api/variables";
import { EnvFilePreviewDialog } from "./env-file-preview-dialog";
import { ImportEnvDialog } from "./import-env-dialog";
import {
  type TemplateConflict,
  TemplateConflictsDialog,
} from "./template-conflicts-dialog";
import {
  useVariableErrorText,
  VariableFormDialog,
} from "./variable-form-dialog";

const MASK = "••••••••";

type FormState = { variable: VariableRow | null } | null;

export function VariablesClient({
  environmentId,
  listing,
}: {
  environmentId: string;
  listing: VariablesListing;
}) {
  const t = useTranslations("variables");
  const tCommon = useTranslations("common");
  const dialog = useDialog();
  // The `md` breakpoint: from there the settings column is bounded.
  const bounded = useMediaQuery("(min-width: 48rem)");
  const errorText = useVariableErrorText();
  const canWrite = useProjectCan({ variable: ["write"] });
  const canImport = useProjectCan({ variable: ["read", "write"] });
  const canPreview = useProjectCan({
    variable: ["read"],
    deploy: ["configure"],
  });
  const [previewing, setPreviewing] = React.useState(false);
  const [conflicts, setConflicts] = React.useState<TemplateConflict[] | null>(
    null
  );
  const canClearEscrow = canOrg(useMe()?.orgRole, {
    integration: ["manage"],
  });
  const [form, setForm] = React.useState<FormState>(null);
  // Open with the text pasted into the name field, if any.
  const [importing, setImporting] = React.useState<{
    initialText?: string;
  } | null>(null);
  // Decrypted values by name, only after an explicit reveal, only in memory.
  const [revealed, setRevealed] = React.useState<Map<string, string> | null>(
    null
  );
  const [busy, setBusy] = React.useState<string | null>(null);

  // Any change to the listing (a save, a regenerate, a refetch) drops the
  // revealed values: they may be stale, and a reveal is a deliberate act.
  // biome-ignore lint/correctness/useExhaustiveDependencies: listing is the trigger
  React.useEffect(() => {
    setRevealed(null);
  }, [listing]);

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    try {
      await action();
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(null);
    }
  }

  function onReveal() {
    if (revealed) {
      setRevealed(null);
      return;
    }
    void run("reveal", async () => {
      const result = await revealVariables(environmentId);
      setRevealed(
        new Map(result.variables.map((v) => [v.name, v.value ?? ""] as const))
      );
    });
  }

  // Fill from template; names the services define differently open the
  // conflict picker, whose choices fill them in a second call.
  function onApplyTemplate(choices?: Record<string, string>) {
    void run("template", async () => {
      const { added, missing, conflicts } = choices
        ? await applyVariableTemplate(environmentId, choices)
        : await applyVariableTemplate(environmentId);
      toast.success(t("templateApplied", { count: added.length }));
      // An unresolved conflict is reported by the picker, not as missing.
      const unresolved = new Set(conflicts.map((c) => c.name));
      const stillMissing = missing.filter((name) => !unresolved.has(name));
      if (stillMissing.length > 0) {
        toast.warning(t("templateMissing", { names: stillMissing.join(", ") }));
      }
      setConflicts(choices || conflicts.length === 0 ? null : conflicts);
      if (choices && conflicts.length > 0) {
        toast.warning(
          t("templateConflicts", {
            names: conflicts.map((c) => c.name).join(", "),
          })
        );
      }
    });
  }

  async function onRegenerate(variable: VariableRow) {
    const ok = await dialog.confirm({
      title: t("regenerateConfirmTitle", { name: variable.name }),
      description: t("regenerateConfirmDescription"),
      confirmText: t("regenerate"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    await run(variable.name, async () => {
      await regenerateVariable(environmentId, variable.name);
      toast.success(t("regenerated", { name: variable.name }));
    });
  }

  async function onDelete(variable: VariableRow) {
    const ok = await dialog.confirm({
      title: t("deleteConfirmTitle", { name: variable.name }),
      description: t("deleteConfirmDescription"),
      confirmText: tCommon("delete"),
      cancelText: tCommon("cancel"),
      destructive: true,
    });
    if (!ok) return;
    await run(variable.name, async () => {
      await deleteVariable(environmentId, variable.name);
      toast.success(t("deleted", { name: variable.name }));
    });
  }

  const variables = listing.variables;
  const hasEscrow = variables.some((v) => v.escrow);
  const hasMasked = variables.some((v) => v.kind !== "plain");

  const kindLabel = (kind: VariableRow["kind"]) => t(`kind.${kind}`);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row handlers and kindLabel are recreated each render but only read state listed here
  const columns = React.useMemo<DataTableColumnDef<VariableRow>[]>(
    () => [
      {
        accessorKey: "name",
        header: t("colName"),
        cell: ({ row }) => <VariableName variable={row.original} />,
        meta: { headClassName: "w-[30%]", cellClassName: "w-[30%]" },
      },
      {
        accessorKey: "kind",
        header: t("colKind"),
        filterFn: facetFilterFn,
        cell: ({ row }) => (
          <Badge
            variant={row.original.kind === "plain" ? "outline" : "secondary"}
          >
            {kindLabel(row.original.kind)}
          </Badge>
        ),
        meta: { headClassName: "w-28", cellClassName: "w-28" },
      },
      {
        id: "value",
        header: t("colValue"),
        enableSorting: false,
        cell: ({ row }) => (
          <VariableValue
            variable={row.original}
            revealedValue={revealed?.get(row.original.name) ?? null}
          />
        ),
      },
      {
        accessorKey: "updatedAt",
        header: t("colUpdated"),
        cell: ({ row }) => (
          <span className="flex min-w-0 flex-col text-muted-foreground">
            <span className="truncate">
              {row.original.updatedByName ?? t("updatedByUnknown")}
            </span>
            <RelativeTime date={row.original.updatedAt} />
          </span>
        ),
        meta: { headClassName: "w-40", cellClassName: "w-40" },
      },
      ...(canWrite
        ? [
            {
              id: "actions",
              header: () => (
                <span className="sr-only">{tCommon("actions")}</span>
              ),
              enableSorting: false,
              enableHiding: false,
              cell: ({ row }) => (
                <VariableActions
                  variable={row.original}
                  busy={busy !== null}
                  onEdit={() => setForm({ variable: row.original })}
                  onRegenerate={() => void onRegenerate(row.original)}
                  onDelete={() => void onDelete(row.original)}
                />
              ),
              // Pinned to the end (`columnPinning` below).
              meta: { headClassName: "w-14", cellClassName: "w-14" },
            } satisfies DataTableColumnDef<VariableRow>,
          ]
        : []),
    ],
    [t, tCommon, canWrite, revealed, busy]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: kindLabel only reads t
  const facets = React.useMemo<DataTableFacet[]>(
    () => [
      {
        columnId: "kind",
        title: t("colKind"),
        options: (["plain", "secret", "generated"] as const)
          .filter((kind) => variables.some((v) => v.kind === kind))
          .map((kind) => ({ value: kind, label: kindLabel(kind) })),
      },
    ],
    [t, variables]
  );
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-2 mb-4">
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        <div className="flex flex-wrap justify-end gap-2">
          {hasMasked && (
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={onReveal}
            >
              {busy === "reveal" ? (
                <Spinner data-icon="inline-start" aria-hidden />
              ) : revealed ? (
                <EyeOff data-icon="inline-start" />
              ) : (
                <Eye data-icon="inline-start" />
              )}
              {t(revealed ? "hideValues" : "revealValues")}
            </Button>
          )}
          {canWrite && (
            <Button
              variant="outline"
              disabled={busy !== null || !listing.hasServices}
              title={listing.hasServices ? undefined : t("noServicesHint")}
              onClick={() => onApplyTemplate()}
            >
              {busy === "template" ? (
                <Spinner data-icon="inline-start" aria-hidden />
              ) : (
                <ListPlus data-icon="inline-start" />
              )}
              {t("applyTemplate")}
            </Button>
          )}
          {canImport && (
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() => setImporting({})}
            >
              <FileInput data-icon="inline-start" />
              {t("import.button")}
            </Button>
          )}
          {canWrite && (
            <Button onClick={() => setForm({ variable: null })}>
              <Plus data-icon="inline-start" />
              {t("add")}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-4 md:min-h-0 md:flex-1">
        {!listing.envFileManaged && canPreview && (
          <Alert>
            <FileText />
            <AlertDescription>
              <p>{t("envPreview.unmanagedHint")}</p>
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={() => setPreviewing(true)}
              >
                {t("envPreview.link")}
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {hasEscrow && (
          <Alert>
            <Lock />
            <AlertDescription>{t("escrowWarning")}</AlertDescription>
          </Alert>
        )}

        {variables.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <KeyRound />
              </EmptyMedia>
              <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
              <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <DataTable
            countLabel={(count) => t("count", { count })}
            label={t("title")}
            columns={columns}
            data={variables}
            getRowId={(v) => v.name}
            filterColumn="name"
            filterPlaceholder={t("searchPlaceholder")}
            facets={facets}
            tableClassName="table-fixed min-w-[640px]"
            // Row actions never sit behind a horizontal scroll.
            columnPinning={{ end: ["actions"] }}
            // From md up the rows scroll inside the table; the header and
            // toolbar stay put. Below md the page scrolls.
            fillHeight={bounded}
          />
        )}
      </div>

      <VariableFormDialog
        open={form !== null}
        onOpenChange={(open) => {
          if (!open) setForm(null);
        }}
        environmentId={environmentId}
        variable={form?.variable ?? null}
        canClearEscrow={canClearEscrow}
        onPasteEnv={
          canImport
            ? (text) => {
                setForm(null);
                setImporting({ initialText: text });
              }
            : undefined
        }
      />

      {canPreview && (
        <EnvFilePreviewDialog
          open={previewing}
          onOpenChange={setPreviewing}
          environmentId={environmentId}
          mode="view"
        />
      )}

      {canImport && (
        <ImportEnvDialog
          open={importing !== null}
          onOpenChange={(open) => {
            if (!open) setImporting(null);
          }}
          environmentId={environmentId}
          initialText={importing?.initialText}
        />
      )}

      <TemplateConflictsDialog
        conflicts={conflicts}
        busy={busy === "template"}
        onFill={(choices) => onApplyTemplate(choices)}
        onOpenChange={(open) => {
          if (!open) setConflicts(null);
        }}
      />
    </>
  );
}

function VariableName({ variable }: { variable: VariableRow }) {
  const t = useTranslations("variables");
  return (
    <div className="flex min-w-0 items-center gap-2">
      <code className="truncate font-mono text-sm" title={variable.name}>
        {variable.name}
      </code>
      {variable.escrow && (
        <Badge variant="outline" className="shrink-0">
          <Lock data-icon="inline-start" />
          {t("escrow")}
        </Badge>
      )}
    </div>
  );
}

function VariableValue({
  variable,
  revealedValue,
}: {
  variable: VariableRow;
  revealedValue: string | null;
}) {
  const t = useTranslations("variables");
  const shown = variable.value ?? revealedValue;
  if (shown === null)
    return (
      <span className="font-mono text-sm text-muted-foreground">{MASK}</span>
    );
  return (
    <div className="flex min-w-0 items-center gap-1">
      <code className="truncate font-mono text-sm" title={shown}>
        {shown === "" ? (
          <span className="italic text-muted-foreground">
            {t("emptyValue")}
          </span>
        ) : (
          shown
        )}
      </code>
      {variable.value === null && shown !== "" && <CopyButton value={shown} />}
    </div>
  );
}

function VariableActions({
  variable,
  busy,
  onEdit,
  onRegenerate,
  onDelete,
}: {
  variable: VariableRow;
  busy: boolean;
  onEdit: () => void;
  onRegenerate: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations("variables");
  return (
    <RowActions
      label={t("rowActions", { name: variable.name })}
      disabled={busy}
      primary={{ label: t("edit"), icon: Pencil, onSelect: onEdit }}
      items={[
        ...(variable.kind === "generated"
          ? [
              {
                label: t("regenerate"),
                icon: RefreshCw,
                onSelect: onRegenerate,
                disabled: variable.escrow,
                disabledReason: variable.escrow ? t("escrowLocked") : undefined,
              },
            ]
          : []),
        {
          label: t("delete"),
          icon: Trash,
          onSelect: onDelete,
          destructive: true,
          disabled: variable.escrow,
          disabledReason: variable.escrow ? t("escrowLocked") : undefined,
        },
      ]}
    />
  );
}
