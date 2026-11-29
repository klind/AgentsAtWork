import { useEffect } from 'react';
import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { SettingCards } from '@/components/setting-cards';
import { usePoll } from '@/hooks/use-poll';
import type { SettingsView } from '@/lib/api';

/**
 * The Settings page (asked for by Kristian, 2026-11-29): every setting in the runtime config file,
 * read only. The plain settings come first, then one card per section of the file.
 */
export function SettingsPage() {
  const { data, error } = usePoll<SettingsView>('/settings', 30000);

  useEffect(() => {
    document.title = 'Settings · AgentsAtWork';
  }, []);

  return (
    <>
      <PageHeader>
        <span className="font-medium">Settings</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the settings: {error}</Notice>}
        {!data && !error && <p className="text-sm text-muted-foreground">Loading.</p>}
        {data && (
          <>
            <div>
              <h1 className="text-xl font-semibold">Settings</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                As written in <span className="font-mono text-foreground">{data.file}</span>. The runtime reads the file when it starts, so a change takes effect after a restart. Secrets live in the env file it names and are not shown.
              </p>
            </div>
            <SettingCards settings={data.settings} />
          </>
        )}
      </div>
    </>
  );
}
