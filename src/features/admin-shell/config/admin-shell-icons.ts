import {
  BarChart3,
  FolderTree,
  LayoutDashboard,
  ContactRound,
  LifeBuoy,
  PackageSearch,
  ShieldCheck,
  Store,
  Truck,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { AdminShellDestinationId } from "../lib/admin-shell-model";

export const ADMIN_SHELL_ICONS = Object.freeze({
  overview: LayoutDashboard,
  analytics_and_reports: BarChart3,
  sellers: Store,
  seller_contact_review: ContactRound,
  customers: Users,
  products_and_moderation: PackageSearch,
  categories_and_attributes: FolderTree,
  orders_and_fulfillment: Truck,
  support: LifeBuoy,
  admins_teams_and_roles: ShieldCheck,
} satisfies Partial<Record<AdminShellDestinationId, LucideIcon>>);

export function getAdminShellIcon(capabilityId: AdminShellDestinationId): LucideIcon {
  return ADMIN_SHELL_ICONS[capabilityId as keyof typeof ADMIN_SHELL_ICONS] ?? LayoutDashboard;
}
