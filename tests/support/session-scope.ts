import { vi } from "vitest";
import type * as AccessScopeModule from "@/lib/access-scope";

// The session routes call scope-taking cores with accessScopeFromSession()
// (batch 12b). A test that fakes the session guards of lib/authz
// (requireSession, getProjectAccess, requireProjectPermission) mocks
// lib/access-scope with this, so the scope and its project checks answer
// from those same fakes:
//
//   vi.mock("@/lib/access-scope", (importOriginal) =>
//     sessionScopeMock(importOriginal)
//   );
//
// The fakes are imported when called: lib/authz imports this module.

type AccessScope = AccessScopeModule.AccessScope;

/** A mocked module's export, or undefined when the mock has none. */
function exportOf<T>(
  module: Record<string, unknown>,
  name: string
): T | undefined {
  try {
    return module[name] as T | undefined;
  } catch {
    // vitest throws on an export a factory mock does not define.
    return undefined;
  }
}

export async function sessionScopeMock(
  importOriginal: <T>() => Promise<T>
): Promise<typeof AccessScopeModule> {
  const real = await importOriginal<typeof AccessScopeModule>();
  return {
    ...real,
    accessScopeFromSession: async (): Promise<AccessScope> => {
      const { requireSession } = await import("@/lib/auth-session");
      const { isStrongSignIn } = await import("@/lib/sign-in-method");
      const { normalizeOrgRole } = await import("@/lib/permissions");
      const authz = (await import("@/lib/authz")) as Record<string, unknown>;
      const session = await requireSession();
      const getAccess = exportOf<
        () => Promise<{ roles?: Record<string, string> }>
      >(authz, "getProjectAccess");
      // Only a faked getProjectAccess: a test that keeps the real one has no
      // database for it (its project checks are the requireProjectPermission
      // fake, below).
      const access =
        getAccess && vi.isMockFunction(getAccess)
          ? await getAccess()
          : undefined;
      return {
        userId: session.user.id,
        orgRole: normalizeOrgRole(session.user.role),
        projectRoles: (access?.roles ?? {}) as AccessScope["projectRoles"],
        seesAllProjects: false,
        strongSignIn: isStrongSignIn(
          (session as { session?: { signInMethod?: string | null } }).session
            ?.signInMethod
        ),
      };
    },
    requireProjectPermissionIn: async (_scope, target, perms) => {
      const authz = await import("@/lib/authz");
      const { role, projectId } = await authz.requireProjectPermission(
        target,
        perms
      );
      return { role, projectId };
    },
  };
}
