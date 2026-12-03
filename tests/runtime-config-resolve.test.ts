import { beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  listServiceTemplates: vi.fn(),
  getEnvironmentContext: vi.fn(),
}));
const managed = vi.hoisted(() => ({ loadEnvFileVariables: vi.fn() }));
vi.mock("@/lib/variables/repository", () => repo);
vi.mock("@/lib/variables/managed-env", () => managed);

import {
  RuntimeConfigError,
  resolveRuntimeConfig,
} from "@/lib/runtime-config/resolve";

const env = {
  id: "env-1",
  name: "UAT",
  slug: "uat",
  createdSlug: "acme-uat",
  url: "https://uat.example.com",
  envFileManaged: true,
};

function tpl(
  name: string,
  over: Partial<{
    kind: string;
    required: boolean;
    defaultValue: string | null;
  }> = {}
) {
  return {
    componentKey: "web",
    name,
    kind: "plain",
    required: false,
    defaultValue: null,
    ...over,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  repo.getEnvironmentContext.mockResolvedValue(env);
  managed.loadEnvFileVariables.mockResolvedValue([]);
});

describe("resolveRuntimeConfig", () => {
  it("prefers the stored value over the default", async () => {
    repo.listServiceTemplates.mockResolvedValue([
      tpl("API_URL", { defaultValue: "{url}/api" }),
    ]);
    managed.loadEnvFileVariables.mockResolvedValue([
      { name: "API_URL", kind: "plain", value: "https://x.example.com" },
    ]);
    expect(await resolveRuntimeConfig("env-1", "web")).toEqual({
      values: { API_URL: "https://x.example.com" },
      missing: [],
    });
    expect(repo.listServiceTemplates).toHaveBeenCalledWith(["web"]);
  });

  it("resolves placeholders in a plain default", async () => {
    repo.listServiceTemplates.mockResolvedValue([
      tpl("API_URL", { defaultValue: "{url}/api" }),
      tpl("SLUG", { defaultValue: "{envSlug}" }),
    ]);
    const r = await resolveRuntimeConfig("env-1", "web");
    expect(r.values).toEqual({
      API_URL: "https://uat.example.com/api",
      SLUG: "acme-uat",
    });
  });

  it("treats a default whose placeholder cannot resolve as unset", async () => {
    repo.getEnvironmentContext.mockResolvedValue({ ...env, url: null });
    repo.listServiceTemplates.mockResolvedValue([
      tpl("API_URL", { defaultValue: "{url}/api", required: true }),
      tpl("OPT", { defaultValue: "{url}" }),
    ]);
    expect(await resolveRuntimeConfig("env-1", "web")).toEqual({
      values: {},
      missing: ["API_URL"],
    });
  });

  it("reports required templates with no value and no default, sorted", async () => {
    repo.listServiceTemplates.mockResolvedValue([
      tpl("ZED", { required: true }),
      tpl("ALPHA", { required: true }),
      tpl("OPTIONAL"),
      tpl("SECRET_KEY", { kind: "secret", required: true, defaultValue: "d" }),
    ]);
    const r = await resolveRuntimeConfig("env-1", "web");
    expect(r.values).toEqual({});
    expect(r.missing).toEqual(["ALPHA", "SECRET_KEY", "ZED"]);
  });

  it("ignores stored variables that are not templates", async () => {
    repo.listServiceTemplates.mockResolvedValue([
      tpl("A", { defaultValue: "1" }),
    ]);
    managed.loadEnvFileVariables.mockResolvedValue([
      { name: "OTHER", kind: "plain", value: "x" },
    ]);
    expect((await resolveRuntimeConfig("env-1", "web")).values).toEqual({
      A: "1",
    });
  });

  it("throws RuntimeConfigError for an unknown environment", async () => {
    repo.getEnvironmentContext.mockResolvedValue(undefined);
    await expect(resolveRuntimeConfig("nope", "web")).rejects.toThrow(
      new RuntimeConfigError("Environment not found")
    );
    await expect(resolveRuntimeConfig("nope", "web")).rejects.toBeInstanceOf(
      RuntimeConfigError
    );
  });
});
