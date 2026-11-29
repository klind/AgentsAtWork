import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { settingGroups } from '@/lib/settings';

/** A section's key as its heading: capitalized, underscores as spaces, as `Session env`. */
function heading(name: string | null): string {
  if (name === null) return 'General';
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A YAML file of settings as cards, for the Settings and TeamPack pages: the plain settings first,
 * then one card per section, a list or map of entries as a table.
 */
export function SettingCards({ settings }: { settings: Record<string, unknown> }) {
  return settingGroups(settings).map((group) => (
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
  ));
}
