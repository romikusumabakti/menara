import { closeCompletion } from "@codemirror/autocomplete";
import {
  MSSQL,
  MySQL,
  PostgreSQL,
  type SQLDialect,
  sql,
} from "@codemirror/lang-sql";
import { Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import * as React from "react";
import { CodeEditor } from "@/components/code-editor";
import type { DatabaseType } from "@/lib/services";
import { defaultSchemaOf, type SqlNamespace } from "./sql-script";

// The SQL tab's editor: the shared CodeEditor with the engine's dialect,
// completion from the database's objects, and Mod-Enter to run the script.
// The tab keeps the text; the handle gives it the selection and the cursor
// (run selection / statement at cursor) and inserts history entries at the
// cursor.

const DIALECTS: Record<DatabaseType, SQLDialect> = {
  postgres: PostgreSQL,
  mssql: MSSQL,
  // MariaDB speaks the same dialect for what completion needs.
  mysql: MySQL,
};

export type SqlEditorHandle = {
  /** The selected text, "" when nothing is selected. */
  selection: () => string;
  /** The cursor's offset in the text. */
  cursor: () => number;
  /** Replaces the selection (or inserts at the cursor) with `text`. */
  insert: (text: string) => void;
  focus: () => void;
  /** The element that takes the focus (CodeMirror's content). */
  element: () => HTMLElement | null;
  /** Closes the completion list (it floats above dialogs). */
  dismiss: () => void;
};

export function SqlEditor({
  value,
  onChange,
  engine,
  database,
  schema,
  onRunAll,
  ref,
}: {
  value: string;
  onChange: (value: string) => void;
  engine: DatabaseType;
  database: string;
  schema: SqlNamespace | undefined;
  onRunAll: () => void;
  ref?: React.Ref<SqlEditorHandle>;
}) {
  const view = React.useRef<EditorView | null>(null);
  const onRunAllRef = React.useRef(onRunAll);
  React.useEffect(() => {
    onRunAllRef.current = onRunAll;
  });

  React.useImperativeHandle(
    ref,
    () => ({
      selection: () => {
        const state = view.current?.state;
        if (!state) return "";
        const { from, to } = state.selection.main;
        return state.sliceDoc(from, to);
      },
      cursor: () => view.current?.state.selection.main.head ?? 0,
      insert: (text) => {
        const instance = view.current;
        if (!instance) return;
        instance.dispatch(instance.state.replaceSelection(text));
        instance.focus();
      },
      focus: () => view.current?.focus(),
      element: () => view.current?.contentDOM ?? null,
      dismiss: () => {
        if (view.current) closeCompletion(view.current);
      },
    }),
    []
  );

  const extensions = React.useMemo(
    () => [
      sql({
        dialect: DIALECTS[engine],
        schema,
        defaultSchema: defaultSchemaOf(engine, database),
      }),
      // Above basicSetup's Mod-Enter (insert blank line).
      Prec.highest(
        keymap.of([
          {
            key: "Mod-Enter",
            preventDefault: true,
            run: () => {
              onRunAllRef.current();
              return true;
            },
          },
        ])
      ),
    ],
    [engine, database, schema]
  );

  return (
    <CodeEditor
      value={value}
      onChange={onChange}
      extensions={extensions}
      viewRef={view}
    />
  );
}
