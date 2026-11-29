import { Bot, ListTodo, MessagesSquare, Package, Settings, Users, Workflow } from 'lucide-react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { ThemeToggle } from '@/components/theme';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from '@/components/ui/sidebar';

const PAGES = [
  { to: '/', label: 'Jobs', icon: ListTodo, end: false },
  // Second, after Jobs (DESIGN.md section 14, item 122, decision (h)).
  { to: '/interviews', label: 'Interviews', icon: MessagesSquare, end: false },
  { to: '/people', label: 'People', icon: Users, end: true },
  { to: '/settings', label: 'Settings', icon: Settings, end: true },
  { to: '/teampack', label: 'TeamPack', icon: Package, end: true },
  { to: '/architecture', label: 'Architecture', icon: Workflow, end: true },
];

/** The frame of every page: the sidebar, and the page in an inset panel with its title bar. */
export function AppShell() {
  const location = useLocation();
  // Jobs is the page for every address the other pages do not own, a job's page among them.
  const own = PAGES.find((page) => page.to !== '/' && location.pathname.startsWith(page.to));
  return (
    <SidebarProvider>
      <Sidebar variant="inset" collapsible="icon">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild size="lg">
                <Link to="/">
                  <span className="flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
                    <Bot className="size-4" />
                  </span>
                  <span className="font-semibold">AgentsAtWork</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {PAGES.map((page) => {
                  const active = page.to === '/' ? own === undefined : own === page;
                  return (
                    <SidebarMenuItem key={page.to}>
                      <SidebarMenuButton asChild isActive={active} tooltip={page.label}>
                        <NavLink to={page.to} end={page.end}>
                          <page.icon />
                          <span>{page.label}</span>
                        </NavLink>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
      </Sidebar>
      <SidebarInset className="min-w-0">
        <Outlet />
      </SidebarInset>
    </SidebarProvider>
  );
}

/** A page's title bar: the sidebar toggle, where the page is, and the theme toggle. */
export function PageHeader({ children }: { children: React.ReactNode }) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 px-4">
      <SidebarTrigger className="-ml-1" />
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">{children}</div>
      <ThemeToggle />
    </header>
  );
}
