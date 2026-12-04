import { getServerSession } from "@/lib/auth-session";
import { ALLOWED_EMAIL_DOMAIN } from "@/lib/branding";
import { MICROSOFT_AUTH_ENABLED } from "@/lib/env";
import { brandIcon, brandLogo, getBranding } from "@/lib/instance-branding";
import { normalizeOrgRole } from "@/lib/permissions";
import { APP_TIMEZONE, effectiveTimeZone } from "@/lib/timezone";
import { publicRouter } from "@/server/router";

/**
 * What the SPA needs before it can render anything, mounted at /api. Both are
 * public: the sign-in page renders while signed out, and `/api/me` is how the
 * client finds out that it is.
 */
export const sessionInfoRouter = publicRouter()
  // Instance identity: the branding an admin sets in Admin › Instance ›
  // Branding (name, company, accent, logo, favicon), read at runtime and
  // revalidated on every load so a save shows without a restart.
  // `microsoftSignIn` shows the Microsoft button on the sign-in page — true
  // only when all three MICROSOFT_* vars are set. `appTimeZone` is the server
  // clock's zone (APP_TIMEZONE): signed-out pages format dates in it, and the
  // shell shows it beside the user's own zone.
  .get("/bootstrap", async (c) => {
    const branding = await getBranding();
    c.header("Cache-Control", "no-cache");
    return c.json({
      appName: branding.name,
      companyName: branding.company,
      allowedEmailDomain: ALLOWED_EMAIL_DOMAIN,
      accent: branding.accent,
      logo: brandLogo(branding),
      icon: brandIcon(branding),
      microsoftSignIn: MICROSOFT_AUTH_ENABLED,
      appTimeZone: APP_TIMEZONE,
    });
  })
  // The signed-in user, or null (200, not 401): being signed out is an answer
  // here, not an error. Never cached — it changes on sign-in and sign-out.
  .get("/me", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const session = await getServerSession();
    if (!session) return c.json(null);
    return c.json({
      user: session.user,
      orgRole: normalizeOrgRole(session.user.role),
      timeZone: effectiveTimeZone(session.user),
      // For the weak-session banner: which session this is and how it was
      // established. The id is not the token.
      session: {
        id: session.session.id,
        signInMethod: session.session.signInMethod ?? null,
        // An admin acting as this user (better-auth admin plugin): the
        // browser must not subscribe to the user's pushes.
        impersonated: Boolean(session.session.impersonatedBy),
      },
    });
  });
