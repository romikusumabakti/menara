import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getComponent: vi.fn(),
  setBuildSpec: vi.fn(),
}));

vi.mock("@/lib/apps", () => ({
  getComponent: mocks.getComponent,
  setBuildSpec: mocks.setBuildSpec,
}));

import {
  BuildSpecUpdateError,
  updateBuildSpec,
} from "@/lib/ci/update-build-spec";

const SPEC = {
  branches: [],
  artifact: { kind: "static", path: "dist", configFile: "config.js" },
  checks: [
    {
      name: "build-it",
      image: "alpine:3",
      dir: ".",
      commands: ["true"],
    },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getComponent.mockResolvedValue({ pipelineMode: "generated" });
  mocks.setBuildSpec.mockResolvedValue(true);
});

describe("updateBuildSpec", () => {
  it("refuses an unknown component", async () => {
    mocks.getComponent.mockResolvedValue(undefined);
    await expect(updateBuildSpec("acme-web", SPEC)).rejects.toThrow(
      new BuildSpecUpdateError("Component acme-web does not exist")
    );
    expect(mocks.setBuildSpec).not.toHaveBeenCalled();
  });

  it("refuses a custom pipeline", async () => {
    mocks.getComponent.mockResolvedValue({ pipelineMode: "custom" });
    await expect(updateBuildSpec("acme-web", SPEC)).rejects.toBeInstanceOf(
      BuildSpecUpdateError
    );
    expect(mocks.setBuildSpec).not.toHaveBeenCalled();
  });

  it("names the first zod issue of an invalid spec", async () => {
    const bad = {
      ...SPEC,
      artifact: { kind: "jar", path: "app.jar", configFile: "config.js" },
    };
    await expect(updateBuildSpec("acme-web", bad)).rejects.toThrow(
      /artifact\.configFile: Only a static artifact can have a config file/
    );
    expect(mocks.setBuildSpec).not.toHaveBeenCalled();
  });

  it("stores the parsed spec with defaults applied", async () => {
    const stored = await updateBuildSpec("acme-web", SPEC);
    expect(stored.tagShaLength).toBe(7);
    expect(stored.timeoutMinutes).toBe(60);
    expect(mocks.setBuildSpec).toHaveBeenCalledWith("acme-web", stored);
    expect(stored.artifact?.configFile).toBe("config.js");
  });

  it("reports a component that vanished before the write", async () => {
    mocks.setBuildSpec.mockResolvedValue(false);
    await expect(updateBuildSpec("acme-web", SPEC)).rejects.toBeInstanceOf(
      BuildSpecUpdateError
    );
  });
});
