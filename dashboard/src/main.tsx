import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { AppShell } from '@/components/app-shell';
import { TooltipProvider } from '@/components/ui/tooltip';
import { JobPage } from '@/pages/job-page';
import { JobsPage } from '@/pages/jobs-page';
import { PeoplePage } from '@/pages/people-page';
import { SettingsPage } from '@/pages/settings-page';
import { TeampackPage } from '@/pages/teampack-page';
import { ArchitecturePage } from '@/pages/architecture-page';
import './index.css';

/**
 * The dashboard: the job list, a job's page, the People page, the Settings page, and the TeamPack
 * page, at the addresses the runtime links to from notifications and issues (/dashboard,
 * /dashboard/jobs/:id, /dashboard/people), /dashboard/settings, and /dashboard/teampack.
 */
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
      <BrowserRouter basename="/dashboard">
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<JobsPage />} />
            <Route path="jobs/:id" element={<JobPage />} />
            <Route path="people" element={<PeoplePage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="teampack" element={<TeampackPage />} />
            <Route path="architecture" element={<ArchitecturePage />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </TooltipProvider>
  </StrictMode>,
);
