import { CopyButton } from "@/components/copy-button";

/** A certificate fingerprint in a monospace, copyable block. */
export function FingerprintBlock({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2">
        <code className="flex-1 break-all font-mono text-xs">{value}</code>
        <CopyButton value={value} />
      </div>
    </div>
  );
}
