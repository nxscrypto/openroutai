import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';

const NAV = [
  { href: '/settings', label: 'Settings' },
  { href: '/settings/billing', label: 'Billing' },
  { href: '/settings/api-keys', label: 'API Keys' },
];

export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUser();
  if (!user) {
    redirect('/login');
  }

  return (
    <div className="min-h-screen bg-bg">
      <header className="border-b border-border bg-surface/60 backdrop-blur sticky top-0 z-40">
        <div className="max-w-[1080px] mx-auto px-4 sm:px-6 py-3 sm:py-4 flex items-center justify-between gap-3">
          <Link href="/" className="flex items-center gap-2.5 flex-none">
            <div className="w-6 h-6 rounded-full bg-logo-sphere shadow-logo-sphere" />
            <span className="text-[14px] font-semibold text-text">Open Rout AI</span>
          </Link>

          {/* Desktop nav */}
          <nav className="hidden md:flex items-center gap-5">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href} className="text-[13px] text-text-3 hover:text-text">{n.label}</Link>
            ))}
            <span className="text-[12px] text-text-4 max-w-[220px] truncate">{user.email}</span>
            <form action="/api/auth/logout" method="POST">
              <button type="submit" className="text-[12px] text-text-4 hover:text-text border border-border rounded-full px-3 py-1.5">Log out</button>
            </form>
          </nav>

          {/* Mobile: just the logout button up top; links live in the row below */}
          <form action="/api/auth/logout" method="POST" className="md:hidden">
            <button type="submit" className="text-[12px] text-text-4 hover:text-text border border-border rounded-full px-3 py-1.5">Log out</button>
          </form>
        </div>

        <nav className="md:hidden border-t border-border overflow-x-auto">
          <div className="px-4 flex items-center gap-1 min-w-max">
            {NAV.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                className="text-[13px] text-text-3 hover:text-text px-3 py-2.5 whitespace-nowrap"
              >
                {n.label}
              </Link>
            ))}
          </div>
        </nav>
      </header>
      <main className="max-w-[1080px] mx-auto px-4 sm:px-6 py-6 sm:py-10">
        {children}
      </main>
    </div>
  );
}
