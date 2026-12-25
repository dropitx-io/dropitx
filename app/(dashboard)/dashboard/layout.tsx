import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/firebase/server";
import { loginRedirectHref, requestPathOf } from "@/lib/login-redirect";
import { AccountSetupState } from "@/components/account-setup-state";
import { AccountFence } from "@/components/account-fence";
import { AccountKeyProvider } from "@/components/account-key-provider";
import { DashboardShell } from "@/components/dashboard-shell";
import { loadShellProps } from "@/components/app-shell/load-shell-props";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const cookieStore = await cookies();
  const session = await getSessionUser(cookieStore);

  if (!session) redirect(loginRedirectHref(requestPathOf(await headers())));

  const { needsSetup, ...shell } = await loadShellProps(session);

  return (
    <AccountKeyProvider>
      <AccountFence account={session.uid}>
        <DashboardShell {...shell}>{needsSetup ? <AccountSetupState /> : children}</DashboardShell>
      </AccountFence>
    </AccountKeyProvider>
  );
}
