import { Link, useRouterState } from '@tanstack/react-router';
import { cn } from '@/lib/utils';
import { hiddenSectionsFromEnv, visibleNavItems } from '@/lib/nav-sections';
import { extensionPath, webExtensions } from '@/extensions/registry';
import {
  LayoutDashboard,
  Users,
  ShoppingCart,
  FileText,
  Package,
  Warehouse,
  Truck,
  Receipt,
  Settings,
  Layers,
  Boxes,
  FolderTree,
  Inbox,
  Ship,
  Bot,
  MessagesSquare,
  Newspaper,
  Send,
  Sparkles,
  CreditCard,
  ClipboardList,
  Puzzle,
  Mail,
  BarChart3,
} from 'lucide-react';

interface NavItem {
  label: string;
  to: string;
  icon: React.ComponentType<{ className?: string }>;
}

/** Every section the admin has. A deployment hides the ones it does not use
 *  with VITE_HIDDEN_SECTIONS (see lib/nav-sections.ts); the key of each is its
 *  path without the slash, and `dashboard` for the first. */
const NAV_ITEMS: NavItem[] = [
  { label: 'Dashboard', to: '/', icon: LayoutDashboard },
  { label: 'Digest', to: '/digest', icon: Newspaper },
  { label: 'Messaging', to: '/messaging', icon: Mail },
  { label: 'Analytics', to: '/analytics', icon: BarChart3 },
  { label: 'Email outbox', to: '/outbox', icon: Send },
  { label: 'Approvals', to: '/approval', icon: Inbox },
  { label: 'Agents', to: '/agents', icon: Bot },
  { label: 'Assistant', to: '/chatbot', icon: MessagesSquare },
  { label: 'Subscriptions', to: '/subscriptions', icon: CreditCard },
  { label: 'Customers', to: '/customers', icon: Users },
  { label: 'Orders', to: '/orders', icon: ShoppingCart },
  { label: 'Invoices', to: '/invoices', icon: FileText },
  { label: 'Products', to: '/products', icon: Package },
  { label: 'Product groups', to: '/product-groups', icon: Boxes },
  { label: 'Categories', to: '/categories', icon: FolderTree },
  { label: 'Stock', to: '/stock', icon: Warehouse },
  { label: 'Inbound', to: '/inbound', icon: Ship },
  { label: 'Coming soon', to: '/prospective', icon: Sparkles },
  { label: 'Suppliers', to: '/suppliers', icon: Truck },
  { label: 'Supplier Orders', to: '/supplier-orders', icon: ClipboardList },
  { label: 'Purchase Orders', to: '/purchase-orders', icon: Receipt },
  { label: 'Supplier Invoices', to: '/supplier-invoices', icon: FileText },
  { label: 'Integrations', to: '/integrations', icon: Layers },
  { label: 'Settings', to: '/settings', icon: Settings },
];

/** Screens added by this deployment's extensions, after the core's own. */
const EXTENSION_NAV_ITEMS: NavItem[] = webExtensions().flatMap((ext) =>
  (ext.navItems ?? []).map((item) => ({
    label: item.label,
    to: extensionPath(ext.key, item.page),
    icon: item.icon ?? Puzzle,
  })),
);

const SHOWN_NAV_ITEMS = [...visibleNavItems(NAV_ITEMS, hiddenSectionsFromEnv()), ...EXTENSION_NAV_ITEMS];

interface SidebarProps {
  /** When true, always show (used inside mobile Sheet). */
  alwaysShow?: boolean;
}

export function Sidebar({ alwaysShow = false }: SidebarProps = {}) {
  const { location } = useRouterState();
  return (
    <aside
      aria-label="Main navigation"
      className={cn(
        'w-60 shrink-0 border-r border-[var(--color-border)] bg-[var(--color-card)]',
        alwaysShow ? 'block w-full border-r-0' : 'hidden md:block',
      )}
    >
      <div className="flex h-14 items-center border-b border-[var(--color-border)] px-4">
        <span className="text-base font-semibold">SMMTA-Next</span>
      </div>
      <nav className="flex flex-col gap-1 p-2">
        {SHOWN_NAV_ITEMS.map((item) => {
          const active = item.to === '/' ? location.pathname === '/' : location.pathname.startsWith(item.to);
          const Icon = item.icon;
          return (
            <Link
              key={item.to}
              to={item.to}
              className={cn(
                'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors',
                active
                  ? 'bg-[var(--color-accent)] text-[var(--color-accent-foreground)] font-medium'
                  : 'text-[var(--color-muted-foreground)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-foreground)]',
              )}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}
