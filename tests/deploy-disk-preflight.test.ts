import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GiB } from "@/lib/disk/status";
import { RemoteCommandError } from "@/lib/remote-command-error";

// A deploy checks the deploy dir (and, for compose, Docker's root dir) for
// 2 GiB free before touching the server; after a successful compose deploy
// unused images older than a week are pruned, best effort.

const TARGET_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789c3";
const DEPLOYMENT_ID = "0197f3a0-1b2c-7def-8000-0123456789c4";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c5";
const TAG = "origin-kestrel-development-abc1234";
const PRUNE_COMMAND = 'docker image prune -a -f --filter "until=168h"';

const composeTarget = {
  id: TARGET_ID,
  environmentId: ENV_ID,
  componentKey: "acme-accounting",
  serverId: SERVER_ID,
  sourceBranch: "kestrel/development",
  autoDeploy: true,
  kind: "compose" as const,
  deployDir: "/opt/acme-accounting",
  services: ["backend"],
  tagVariable: "IMAGE_TAG",
  preStartCommand: null,
  healthUrl: null,
  healthTimeoutSeconds: 180,
  backupBeforeDeploy: false,
  jarName: null,
  systemdUnit: null,
};
const jarTarget = {
  ...composeTarget,
  kind: "jar" as const,
  deployDir: "/opt/core",
  jarName: "core.jar",
  systemdUnit: "core",
  services: [],
};

const repo = vi.hoisted(() => ({
  getTarget: vi.fn(),
  getDeployment: vi.fn(),
  claimDeployment: vi.fn(),
  finishDeployment: vi.fn(),
  heartbeatDeployment: vi.fn(),
  markScriptStarted: vi.fn(),
  failStaleRunningDeployments: vi.fn(),
  listTagVariablesInDeployDir: vi.fn(),
  listServicesInDeployDir: vi.fn(),
  deployDirSharedWithOtherEnvironment: vi.fn(),
  getRunActor: vi.fn(),
}));
vi.mock("@/lib/deploy/repository", () => repo);

// The message in the project's chat has its own suite
// (chat-deploy-messages-scratch.test.ts).
vi.mock("@/lib/chat/deploy-messages", () => ({
  postDeployResult: async () => {},
}));

const apps = vi.hoisted(() => ({ getComponent: vi.fn() }));
vi.mock("@/lib/apps", () => apps);

const ssh = vi.hoisted(() => ({
  executeRemoteCommand: vi.fn(),
  uploadRemoteContent: vi.fn(),
  pipeToRemoteCommand: vi.fn(),
}));
vi.mock("@/lib/ssh", () => ssh);

const registry = vi.hoisted(() => ({ openArtifactLayer: vi.fn() }));
vi.mock("@/lib/registry/artifact", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/registry/artifact")>()),
  openArtifactLayer: registry.openArtifactLayer,
}));

const progress = vi.hoisted(() => ({
  createRun: vi.fn(),
  appendRunOutput: vi.fn(),
  completeRun: vi.fn(),
  failRun: vi.fn(),
}));
vi.mock("@/lib/run-progress", () => progress);

// The success path clears a stop marker; the health writes have their own suites.
const health = vi.hoisted(() => ({ updateEnvironmentHealth: vi.fn() }));
vi.mock("@/lib/health/repository", () => health);

const environments = vi.hoisted(() => ({ loadServerCredentials: vi.fn() }));
vi.mock("@/lib/environments", () => environments);

const diskRepo = vi.hoisted(() => ({ updateServerDisk: vi.fn() }));
vi.mock("@/lib/disk/monitor-repository", () => diskRepo);

vi.mock("@/lib/queue", () => ({ enqueue: vi.fn() }));
vi.mock("@/lib/jobs/processor", () => ({
  handleCreateDatabaseBackup: vi.fn(),
}));

const variables = vi.hoisted(() => ({
  loadManagedEnvFileVariables: vi.fn(),
}));
vi.mock("@/lib/variables/managed-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/variables/managed-env")>()),
  ...variables,
}));

const { handleDeploy } = await import("@/lib/jobs/deploy");

const payload = { deploymentId: DEPLOYMENT_ID, runId: RUN_ID };
const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";
const dfRow = (free: number, mount: string) =>
  `/dev/sda1 ${100 * GiB} ${100 * GiB - free} ${free} 50% ${mount}`;

type Replies = {
  free: number[];
  dockerRoot?: string;
  script?: () => string;
  prune?: () => string;
};
let replies: Replies;
let commands: string[];

const isScript = (c: string) =>
  !c.includes("__menara_df_") &&
  !c.startsWith("docker info") &&
  !c.startsWith("docker image prune");

function outputLines(): string[] {
  return progress.appendRunOutput.mock.calls.map((c) => c[1] as string);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("DEPLOY_REGISTRY", "192.0.2.113:5000");
  replies = { free: [50 * GiB, 50 * GiB], dockerRoot: "/var/lib/docker" };
  commands = [];
  repo.getTarget.mockResolvedValue(composeTarget);
  apps.getComponent.mockResolvedValue({
    componentKey: "acme-accounting",
    bundleImage: "acme-accounting-deploy",
    buildSpec: null,
  });
  repo.getDeployment.mockResolvedValue({
    id: DEPLOYMENT_ID,
    targetId: TARGET_ID,
    environmentId: ENV_ID,
    runId: RUN_ID,
    tag: TAG,
    trigger: "auto",
    status: "running",
  });
  repo.claimDeployment.mockResolvedValue("claimed");
  repo.finishDeployment.mockResolvedValue(true);
  repo.heartbeatDeployment.mockResolvedValue(true);
  repo.markScriptStarted.mockResolvedValue(undefined);
  repo.failStaleRunningDeployments.mockResolvedValue([]);
  repo.getRunActor.mockResolvedValue({ userId: null, triggeredBy: null });
  environments.loadServerCredentials.mockResolvedValue({
    serverId: null,
    host: "192.0.2.5",
    username: "ops",
    password: "pw",
    auth: "password",
  });
  variables.loadManagedEnvFileVariables.mockResolvedValue(null);
  registry.openArtifactLayer.mockResolvedValue({
    size: 1234,
    digest: `sha256:${"a".repeat(64)}`,
    stream: new ReadableStream<Uint8Array>(),
  });
  ssh.pipeToRemoteCommand.mockResolvedValue({ stdout: "", stderr: "" });
  ssh.executeRemoteCommand.mockImplementation(
    async (_creds: unknown, command: string) => {
      commands.push(command);
      if (command.includes("__menara_df_")) {
        const count = (command.match(/echo __menara_df_/g) ?? []).length;
        return Array.from(
          { length: count },
          (_, i) =>
            `__menara_df_${i}__\n${HEADER}\n${dfRow(replies.free[i] ?? 50 * GiB, `/m${i}`)}`
        ).join("\n");
      }
      if (command.startsWith("docker info")) {
        if (!replies.dockerRoot) throw new Error("docker: not found");
        return `${replies.dockerRoot}\n`;
      }
      if (command.startsWith("docker image prune")) {
        return replies.prune
          ? replies.prune()
          : "Total reclaimed space: 1.2GB\n";
      }
      return replies.script ? replies.script() : "HEALTHY\n";
    }
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("deploy preflight", () => {
  it("checks the deploy dir and Docker's root dir on a compose target", async () => {
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    const df = commands.find((c) => c.includes("__menara_df_")) ?? "";
    expect(df).toContain("p='\\''/opt/acme-accounting'\\''");
    expect(df).toContain("p='\\''/var/lib/docker'\\''");
    // The check runs before the deploy script.
    expect(commands.findIndex((c) => c.includes("__menara_df_"))).toBeLessThan(
      commands.findIndex(isScript)
    );
  });

  it("stores the measured mounts on the target server", async () => {
    environments.loadServerCredentials.mockResolvedValue({
      serverId: "s9",
      host: "192.0.2.5",
      username: "ops",
      password: "pw",
      auth: "password",
    });
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    expect(diskRepo.updateServerDisk).toHaveBeenCalledWith(
      "s9",
      expect.any(Function)
    );
  });

  it("refuses a compose deploy when Docker's root dir is short", async () => {
    replies.free = [50 * GiB, 1.5 * GiB];
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "failed",
    });
    expect(commands.some(isScript)).toBe(false);
    expect(repo.markScriptStarted).not.toHaveBeenCalled();
    expect(repo.finishDeployment).toHaveBeenCalledWith(DEPLOYMENT_ID, "failed");
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN_ID,
      expect.objectContaining({
        code: "diskFull",
        params: expect.objectContaining({
          path: "/var/lib/docker",
          freeBytes: 1.5 * GiB,
          neededBytes: 2 * GiB,
        }),
      })
    );
  });

  it("skips Docker's root dir with a log line when docker info fails", async () => {
    replies.dockerRoot = undefined;
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    const df = commands.find((c) => c.includes("__menara_df_")) ?? "";
    expect(df).toContain("p='\\''/opt/acme-accounting'\\''");
    expect(df).not.toContain("docker");
    expect(outputLines().some((l) => /Docker's root dir/.test(l))).toBe(true);
  });

  it("checks only the deploy dir on a jar target and never prunes", async () => {
    repo.getTarget.mockResolvedValue(jarTarget);
    replies.script = () => "Enabled core\nHEALTHY\n";
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    const df = commands.find((c) => c.includes("__menara_df_")) ?? "";
    expect(df).toContain("p='\\''/opt/core'\\''");
    expect((df.match(/echo __menara_df_/g) ?? []).length).toBe(1);
    expect(commands.some((c) => c.startsWith("docker info"))).toBe(false);
    expect(commands.some((c) => c.startsWith("docker image prune"))).toBe(
      false
    );
  });

  it("refuses a jar deploy before fetching the artifact when the deploy dir is short", async () => {
    repo.getTarget.mockResolvedValue(jarTarget);
    replies.free = [0.5 * GiB];
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "failed",
    });
    expect(registry.openArtifactLayer).not.toHaveBeenCalled();
    expect(ssh.pipeToRemoteCommand).not.toHaveBeenCalled();
  });
});

describe("unused image prune", () => {
  it("prunes after a successful compose deploy and logs the output", async () => {
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    const pruneAt = commands.findIndex((c) =>
      c.startsWith("docker image prune")
    );
    expect(commands[pruneAt]).toBe(PRUNE_COMMAND);
    expect(pruneAt).toBeGreaterThan(commands.findIndex(isScript));
    expect(outputLines()).toContain("Total reclaimed space: 1.2GB");
    // Only once the deployment is final (and the environment free again).
    const pruneCall = ssh.executeRemoteCommand.mock.calls.findIndex(
      (c) => c[1] === PRUNE_COMMAND
    );
    const pruneOrder =
      ssh.executeRemoteCommand.mock.invocationCallOrder[pruneCall];
    expect(repo.finishDeployment).toHaveBeenCalledWith(
      DEPLOYMENT_ID,
      "success"
    );
    expect(pruneOrder).toBeGreaterThan(
      repo.finishDeployment.mock.invocationCallOrder[0] as number
    );
  });

  it("a failing prune is logged and the deploy still succeeds", async () => {
    replies.prune = () => {
      throw new RemoteCommandError(1, "", "permission denied");
    };
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "success",
    });
    expect(
      outputLines().some((l) =>
        l.startsWith("⚠ Could not remove unused Docker images")
      )
    ).toBe(true);
    expect(repo.finishDeployment).toHaveBeenCalledWith(
      DEPLOYMENT_ID,
      "success"
    );
    expect(progress.failRun).not.toHaveBeenCalled();
  });

  it("does not prune after a failed deploy", async () => {
    replies.script = () => {
      throw new RemoteCommandError(1, "HEALTH TIMEOUT\n", "");
    };
    await expect(handleDeploy(payload)).resolves.toEqual({
      status: "failed",
    });
    expect(commands.some((c) => c.startsWith("docker image prune"))).toBe(
      false
    );
  });
});
