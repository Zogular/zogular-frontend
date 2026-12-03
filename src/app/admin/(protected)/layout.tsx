import { cookies } from "next/headers";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import AdminShell from "@/components/admin/AdminShell";
import { ADMIN_SESSION_COOKIE } from "@/services/admin/session-cookie";
import { validateAdminSessionToken } from "@/services/admin/backend-session";
import { getAdminLoginPath } from "@/services/admin/verification-recovery";
import { readContactReviewCapability } from "@/services/admin/seller-contact-review-server";
import {
  ADMIN_SIDEBAR_PREFERENCE_COOKIE,
  parseAdminSidebarMode,
} from "@/features/admin-shell/lib/admin-shell-preference";

export default async function ProtectedAdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const cookieStore = await cookies();
  const headerStore = await headers();
  const token = cookieStore.get(ADMIN_SESSION_COOKIE)?.value;
  const initialSidebarMode = parseAdminSidebarMode(
    cookieStore.get(ADMIN_SIDEBAR_PREFERENCE_COOKIE)?.value,
  );
  const identity = await validateAdminSessionToken(token);

  if (!identity) {
    redirect(getAdminLoginPath(headerStore.get("x-zogular-admin-next")));
  }

  const role = identity.claims.role;
  const canReviewSellerContacts = (role === "SUPER_ADMIN" || role === "TECH_ADMIN") &&
    (await readContactReviewCapability()).kind === "ready";

  return (
    <AdminShell identity={identity} canReviewSellerContacts={canReviewSellerContacts} initialSidebarMode={initialSidebarMode}>
      {children}
    </AdminShell>
  );
}
