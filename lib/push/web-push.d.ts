// web-push 4 ships ESM without type declarations (@types/web-push covers the
// CommonJS 3.x line). Only what lib/push/send.ts uses.
declare module "web-push" {
  export function generateVAPIDKeys(): {
    publicKey: string;
    privateKey: string;
  };

  export function generateRequestDetails(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string | Buffer,
    options: {
      vapidDetails: { subject: string; publicKey: string; privateKey: string };
      TTL: number;
      urgency: "very-low" | "low" | "normal" | "high";
      topic?: string;
      contentEncoding: "aes128gcm";
    }
  ): {
    method: "POST";
    endpoint: string;
    headers: Record<string, string | number>;
    body: Buffer | null;
  };
}
