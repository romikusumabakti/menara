import { loadEnvFileVariables } from "@/lib/variables/managed-env";
import {
  getEnvironmentContext,
  listServiceTemplates,
} from "@/lib/variables/repository";
import { resolvePlaceholders } from "@/lib/variables/validation";

export class RuntimeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeConfigError";
  }
}

/**
 * The runtime config values of one component in one environment, one per
 * variable template of the component: the stored value, else the template's
 * default (plain templates only, placeholders resolved), else absent. A
 * required template that ends up absent is listed in `missing`, sorted.
 * Server-side only: values are decrypted and no permission check is made.
 */
export async function resolveRuntimeConfig(
  environmentId: string,
  componentKey: string
): Promise<{ values: Record<string, string>; missing: string[] }> {
  const env = await getEnvironmentContext(environmentId);
  if (!env) throw new RuntimeConfigError("Environment not found");

  const [templates, stored] = await Promise.all([
    listServiceTemplates([componentKey]),
    loadEnvFileVariables(environmentId),
  ]);
  const storedByName = new Map(stored.map((v) => [v.name, v.value]));

  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const template of templates) {
    let value = storedByName.get(template.name);
    if (
      value === undefined &&
      template.kind === "plain" &&
      template.defaultValue !== null
    ) {
      try {
        value = resolvePlaceholders(template.defaultValue, {
          url: env.url,
          envSlug: env.createdSlug ?? env.slug,
        });
      } catch {
        value = undefined;
      }
    }
    if (value !== undefined) values[template.name] = value;
    else if (template.required) missing.push(template.name);
  }
  missing.sort();
  return { values, missing };
}
