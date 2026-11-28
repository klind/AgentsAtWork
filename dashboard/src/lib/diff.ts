/** A unified diff split per file, with each line's number on both sides. */

export interface DiffRow {
  kind: 'hunk' | 'add' | 'del' | 'same';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffFile {
  path: string;
  rows: DiffRow[];
}

const HEADER = ['--- ', 'index ', 'new file', 'deleted file', 'similarity', 'rename ', 'old mode', 'new mode'];

export function splitDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = / b\/(.*)$/.exec(line);
      file = { path: match ? match[1]! : line, rows: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (line.startsWith('+++ ')) {
      if (line !== '+++ /dev/null') file.path = line.replace(/^\+\+\+ b\//, '');
      continue;
    }
    if (line.startsWith('Binary files')) {
      file.rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: 'A binary file.' });
      continue;
    }
    if (HEADER.some((start) => line.startsWith(start))) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      file.rows.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
    } else if (line.startsWith('+')) {
      file.rows.push({ kind: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      file.rows.push({ kind: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      file.rows.push({ kind: 'same', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
    }
  }
  return files;
}
