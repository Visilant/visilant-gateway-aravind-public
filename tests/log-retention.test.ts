import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pruneLogFolder } from '../src/infrastructure/logger/retention';

const DAY = 86_400_000;
let dir: string;
const now = Date.parse('2026-12-08T12:00:00.000Z');
function file(name: string, daysAgo: number) {
    const p = path.join(dir, name);
    writeFileSync(p, 'x');
    const t = new Date(now - daysAgo * DAY);
    utimesSync(p, t, t);
}

beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'log-retention-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('deletes files older than 90 days and keeps newer ones', async () => {
    file('install-20260101.log', 91);
    file('gateway1.log', 120);
    file('install-setup-20261201-101010.txt', 7);
    expect(await pruneLogFolder(dir, 90, now)).toEqual({ deleted: 2, failed: 0 });
    expect(readdirSync(dir)).toEqual(['install-setup-20261201-101010.txt']);
});

// A quiet process may still hold its log open.
test('never deletes the live gateway.log or launcher.log', async () => {
    file('gateway.log', 200);
    file('launcher.log', 200);
    expect((await pruneLogFolder(dir, 90, now)).deleted).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['gateway.log', 'launcher.log']);
});

test('leaves folders alone and survives a missing folder', async () => {
    mkdirSync(path.join(dir, 'old'));
    const t = new Date(now - 200 * DAY);
    utimesSync(path.join(dir, 'old'), t, t);
    expect(await pruneLogFolder(dir, 90, now)).toEqual({ deleted: 0, failed: 0 });
    expect(await pruneLogFolder(path.join(dir, 'missing'), 90, now)).toEqual({
        deleted: 0,
        failed: 0,
    });
});
