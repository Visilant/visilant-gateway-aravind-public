import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { exportTelemetryWindow } from '../src/cli/support-telemetry';
import { TelemetryEventEntity } from '../src/infrastructure/database/entities';
import { TelemetryRepository } from '../src/infrastructure/database/repositories';
import { buildDataSourceOptions } from '../src/infrastructure/database/options';

let dir: string, dbPath: string, database: DataSource;
const out = () => path.join(dir, 'out.ndjson');
const lines = () =>
    readFileSync(out(), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l) as Record<string, unknown>);

function row(received: string, overrides: Partial<TelemetryEventEntity> = {}) {
    return Object.assign(new TelemetryEventEntity(), {
        event_id: uuidv7(),
        schema_version: 1,
        type: 'ai.assessed',
        occurred_at: received,
        received_at: received,
        site_id: 'ARAVIND',
        gateway_id: 'g',
        device_id: null,
        session_id: null,
        capture_id: 'cap-1',
        screening_id: 'scr-1',
        authenticated: null,
        payload: JSON.stringify({ assessment: { lens: { label: 'mature' } } }),
        sent_at: null,
        ...overrides,
    });
}

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'support-telemetry-'));
    dbPath = path.join(dir, 'gateway.db');
    database = new DataSource(buildDataSourceOptions(dbPath));
    await database.initialize();
    await database.runMigrations();
});
afterEach(async () => {
    if (database.isInitialized) await database.destroy();
    rmSync(dir, { recursive: true, force: true });
});

const FROM = '2026-12-05T00:00:00.000Z',
    TO = '2026-12-06T00:00:00.000Z';

test('writes every event in the window in full, in written order, with the gateway still open', async () => {
    const repo = new TelemetryRepository(database);
    const before = row('2026-12-04T23:59:59.999Z');
    const a = row('2026-12-05T10:00:00.000Z', {
        authenticated: true,
        sent_at: '2026-12-05T10:01:00.000Z',
    });
    // A crash reported at the next launch: occurred in the window, received after it.
    const late = row('2026-12-07T08:00:00.000Z', { occurred_at: '2026-12-05T11:00:00.000Z' });
    const b = row('2026-12-05T12:00:00.000Z');
    const after = row('2026-12-06T00:00:00.001Z');
    await repo.insert([before, a, late, b, after]);

    const result = exportTelemetryWindow({ database: dbPath, from: FROM, to: TO, out: out() });

    expect(result).toEqual({ events: 3, bytes: expect.any(Number), cut_before: null });
    const written = lines();
    expect(written.map(l => l.event_id)).toEqual([a.event_id, late.event_id, b.event_id]);
    expect(written[0]).toMatchObject({
        capture_id: 'cap-1',
        screening_id: 'scr-1',
        authenticated: true,
        payload: { assessment: { lens: { label: 'mature' } } },
    });
    expect(written[0]).not.toHaveProperty('seq');
    expect(written[0]).not.toHaveProperty('sent_at');
});

test('keeps the newest events when the window is over the cap', async () => {
    const rows = [1, 2, 3, 4].map(h => row(`2026-12-05T0${h}:00:00.000Z`));
    await new TelemetryRepository(database).insert(rows);
    // Every line here is the same length.
    const full = exportTelemetryWindow({ database: dbPath, from: FROM, to: TO, out: out() });
    const result = exportTelemetryWindow({
        database: dbPath,
        from: FROM,
        to: TO,
        out: out(),
        capBytes: (full.bytes / 4) * 2,
    });
    expect(lines().map(l => l.event_id)).toEqual(rows.slice(2).map(r => r.event_id));
    expect(result.cut_before).toBe('2026-12-05T03:00:00.000Z');
});

test('fails with a plain message when the database is missing or has no telemetry table', async () => {
    await database.destroy();
    expect(() =>
        exportTelemetryWindow({
            database: path.join(dir, 'none.db'),
            from: FROM,
            to: TO,
            out: out(),
        }),
    ).toThrow(/database/);
    const empty = path.join(dir, 'empty.db');
    new (require('better-sqlite3'))(empty).close();
    expect(() =>
        exportTelemetryWindow({ database: empty, from: FROM, to: TO, out: out() }),
    ).toThrow(/telemetry/);
});
