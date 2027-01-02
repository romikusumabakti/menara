import { authClient } from "@/lib/auth-client";
import { clearPanelState } from "@/web/components/assistant/assistant-panel-storage";
import { composerDrafts } from "@/web/components/assistant/composer-drafts";
import { forgetChatDrafts } from "@/web/components/chat/chat-drafts";
import { forgetClosed } from "@/web/components/chat/chat-live";
import { forgetUnsent } from "@/web/components/chat/use-send-message";
import { forgetDevicePush } from "@/web/push-device";
import { ME_QUERY_KEY, queryClient } from "@/web/query-client";

// How long sign-out waits for this browser's push subscription to be
// dropped; past that it signs out anyway (the session's deletion takes the
// server's row with it).
const FORGET_TIMEOUT_MS = 3000;

type CachedMe = {
  user?: { id?: string };
  session?: { impersonated?: boolean };
};

function cachedMe(): CachedMe | undefined {
  return queryClient.getQueryData<CachedMe>(ME_QUERY_KEY) ?? undefined;
}

/**
 * Signs this browser out, everywhere the app offers it. Pushes must not reach
 * a browser after its user signed out of it, so the browser's subscription is
 * dropped first, best effort: a failure or a slow push service never holds
 * the sign-out. Not in an impersonation session: the browser's subscription
 * is then the admin's own, not the user's. The Assistant chat this tab had
 * open beside the page, the questions and the chat messages not sent yet, and
 * what was being written there, are forgotten either way, and so is what that
 * user could not open.
 */
export async function signOut(): Promise<void> {
  // Not in an impersonation session, and not without knowing whose
  // subscription it is.
  const me = cachedMe();
  const userId = me?.user?.id;
  if (userId && me?.session?.impersonated !== true) {
    await Promise.race([
      forgetDevicePush(userId).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS)),
    ]);
  }
  await authClient.signOut();
  clearPanelState();
  composerDrafts.signedOut();
  forgetUnsent(queryClient);
  forgetChatDrafts();
  forgetClosed(queryClient);
}
