import { useEffect } from 'react';
import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import type { SettingsView } from '@/lib/api';
import { settingGroups } from '@/lib/settings';

/** A section's key as its heading: capitalized, underscores as spaces, as `Session env`. */
function heading(name: string | null): string {
  if (name === null) return 'General';
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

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
            {settingGroups(data.settings).map((group) => (
              <Card key={group.name ?? ''} className="gap-2">
                <CardHeader>
                  <CardTitle className="text-primary">{heading(group.name)}</CardTitle>
                  {group.name === null && <CardDescription>The settings at the top of the file</CardDescription>}
                </CardHeader>
                <CardContent>
                  {group.table ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          {group.table.columns.map((column) => (
                            <TableHead key={column} className="font-mono text-xs">
                              {column}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {group.table.rows.map((cells, index) => (
                          <TableRow key={index}>
                            {cells.map((cell, column) => (
                              <TableCell key={column} className="font-mono text-xs">
                                {cell}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : (
                  <Table>
                    <TableBody>
                      {group.rows.map((row) => (
                        <TableRow key={row.key}>
                          <TableCell className="w-1/3 align-top font-mono text-xs text-muted-foreground">{row.key}</TableCell>
                          <TableCell className="font-mono text-xs break-all whitespace-normal">{row.value}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  )}
                </CardContent>
              </Card>
            ))}
          </>
        )}
      </div>
    </>
  );
}
