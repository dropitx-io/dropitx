import { formatStorageLine } from "@/lib/format-storage";
import type { AccountUsage } from "@/lib/dashboard-data";

/**
 * The one storage line above the share list: `12 MB of 1 GB used · Free plan`.
 * Rendered only when `GET /api/account` answered; any failure of that one call
 * omits the line and leaves the page untouched.
 */
export function AccountStorageLine({ usage }: { usage: AccountUsage | null }) {
  if (!usage) return null;
  return (
    <p className="mb-4 text-sm text-muted-foreground" data-testid="account-storage-line">
      {formatStorageLine(usage.storage_used_bytes, usage.storage_limit_bytes)} · {usage.plan_name} plan
    </p>
  );
}
