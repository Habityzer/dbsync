import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dbsync.js');
const DUMP = '-- fake dump\nSELECT 1;\n';

let root;
let binDir;
let workDir;

function fakePgDump(body) {
  writeFileSync(join(binDir, 'pg_dump'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(binDir, 'pg_dump'), 0o755);
}

function runExport(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'export', ...args], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        DATABASE_URL: 'postgres://u:p@localhost:5432/appdb',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dbsync-export-'));
  binDir = join(root, 'bin');
  workDir = join(root, 'work');
  mkdirSync(binDir);
  mkdirSync(workDir);
  writeFileSync(join(workDir, '.env'), 'DATABASE_URL=postgres://u:p@localhost:5432/appdb\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('export publishes only complete dumps', () => {
  it('leaves no final file and no temp file when pg_dump fails', async () => {
    fakePgDump('printf "partial"; echo boom >&2; exit 3');
    const out = join(workDir, 'out', 'dump.sql.gz');
    const r = await runExport(['-o', out]);
    expect(r.code).not.toBe(0);
    expect(readdirSync(join(workDir, 'out'))).toEqual([]);
  });

  it('publishes the file and prints its path as the last stdout line', async () => {
    fakePgDump(`printf '%s' '${DUMP}'`);
    const out = join(workDir, 'out', 'dump.sql.gz');
    const r = await runExport(['-o', out]);
    expect(r.code).toBe(0);
    expect(gunzipSync(readFileSync(out)).toString()).toBe(DUMP);
    expect(readdirSync(join(workDir, 'out'))).toEqual(['dump.sql.gz']);
    const lines = r.stdout.trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe(out);
  });

  it('lets one of two concurrent exports win and errors the other without truncating', async () => {
    fakePgDump(`sleep 1; printf '%s' '${DUMP}'`);
    const out = join(workDir, 'out', 'dump.sql.gz');
    const [a, b] = await Promise.all([runExport(['-o', out]), runExport(['-o', out])]);
    const codes = [a.code, b.code].sort();
    expect(codes[0]).toBe(0);
    expect(codes[1]).not.toBe(0);
    const loser = a.code === 0 ? b : a;
    expect(loser.stderr + loser.stdout).toMatch(/exists/i);
    expect(gunzipSync(readFileSync(out)).toString()).toBe(DUMP);
    expect(readdirSync(join(workDir, 'out'))).toEqual(['dump.sql.gz']);
  });
});
