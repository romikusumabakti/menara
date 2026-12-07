import type { ActionDefinition } from "@/lib/actions/types";

// Where the actions live once defined: by id, and by every MCP tool name an
// action answers to (its mcpName, the name derived from its id, its
// aliases). A name or id two actions would share is a startup error, so a
// tool call always reaches exactly one action.

export type AnyActionDefinition = ActionDefinition;

/** `database.drop` → `drop_database`: verb first, then the area noun. */
export function defaultToolName(id: string): string {
  const [noun = "", verb = ""] = id.split(".");
  return `${snake(verb)}_${snake(noun)}`;
}

function snake(segment: string): string {
  return segment.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** Every tool name the action answers to, without repeats. */
export function toolNamesOf(def: AnyActionDefinition): string[] {
  return [
    ...new Set([
      ...(def.mcpName ? [def.mcpName] : []),
      defaultToolName(def.id),
      ...(def.aliases ?? []),
    ]),
  ];
}

export type ActionRegistry = {
  registerActions(defs: AnyActionDefinition[]): void;
  getAction(id: string): AnyActionDefinition | undefined;
  listActions(): AnyActionDefinition[];
  actionByToolName(name: string): AnyActionDefinition | undefined;
};

export function createActionRegistry(): ActionRegistry {
  const byId = new Map<string, AnyActionDefinition>();
  const byToolName = new Map<string, AnyActionDefinition>();

  return {
    // All or nothing: a batch with one clash registers none of its actions.
    registerActions(defs) {
      const ids = new Map(byId);
      const names = new Map(byToolName);
      for (const def of defs) {
        if (ids.has(def.id)) {
          throw new Error(`Duplicate action id "${def.id}"`);
        }
        ids.set(def.id, def);
        for (const name of toolNamesOf(def)) {
          const owner = names.get(name);
          if (owner) {
            throw new Error(
              `Duplicate tool name "${name}" (actions ${owner.id} and ${def.id})`
            );
          }
          names.set(name, def);
        }
      }
      for (const [id, def] of ids) byId.set(id, def);
      for (const [name, def] of names) byToolName.set(name, def);
    },
    getAction: (id) => byId.get(id),
    listActions: () => [...byId.values()],
    actionByToolName: (name) => byToolName.get(name),
  };
}

// The app's one registry. Area modules register into it at startup.
const registry = createActionRegistry();

export const registerActions = (defs: AnyActionDefinition[]): void =>
  registry.registerActions(defs);
export const getAction = (id: string): AnyActionDefinition | undefined =>
  registry.getAction(id);
export const listActions = (): AnyActionDefinition[] => registry.listActions();
export const actionByToolName = (
  name: string
): AnyActionDefinition | undefined => registry.actionByToolName(name);
