import { closeSync, openSync, writeSync } from 'fs';
import BetterSqlite3 from 'better-sqlite3';
import { toEnvelope } from '../application/services/telemetryEnvelope';
import type { TelemetryEventEntity } from '../infrastructure/database/entities';

// The telemetry part of "Collect support files" (windows/support-files.ps1): every event
// the gateway received or a producer timestamped in [from, to], in full, as NDJSON in the
// order written. Reads gateway.db read-only, so it works with the gateway running or
// stopped, and never runs migrations.
//
//   node build/src/cli/support-telemetry.js --database <gateway.db> --from <ISO UTC> --to <ISO UTC> --out <file>
//
// stdout: one JSON line { events, bytes, cut_before }. Exit 2: bad arguments; 3: the
// database could not be read. Messages never include row content.

export const DEFAULT_CAP_BYTES = 100 * 1024 * 1024;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export interface ExportResult {
    events: number;
    bytes: number;
    // Over the cap the newest events are kept: the received_at of the first one kept.
    cut_before: string | null;
}

class NoTelemetryTable extends Error {
    constructor() {
        super('the gateway database has no telemetry table');
    }
}

type Row = Omit<TelemetryEventEntity, 'authenticated'> & { authenticated: number | null };

export function exportTelemetryWindow(options: {
    database: string;
    from: string;
    to: string;
    out: string;
    capBytes?: number;
}): ExportResult {
    const cap = options.capBytes ?? DEFAULT_CAP_BYTES;
    let db: BetterSqlite3.Database;
    try {
        db = new BetterSqlite3(options.database, { readonly: true, fileMustExist: true });
        db.pragma('busy_timeout = 5000');
    } catch {
        throw new Error('the gateway database could not be opened');
    }
    try {
        const table = db
            .prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_event'",
            )
            .get();
        if (!table) throw new NoTelemetryTable();
        const inWindow =
            '("received_at" BETWEEN @from AND @to OR "occurred_at" BETWEEN @from AND @to)';
        const params = { from: options.from, to: options.to };
        const line = (row: Row) => {
            const envelope = toEnvelope({
                ...row,
                authenticated: row.authenticated === null ? null : row.authenticated === 1,
            } as TelemetryEventEntity);
            return (
                JSON.stringify(
                    row.quarantine_reason
                        ? { ...envelope, quarantine_reason: row.quarantine_reason }
                        : envelope,
                ) + '\n'
            );
        };
        // Newest first, to find where to start when the window is over the cap.
        let firstSeq = 0,
            total = 0,
            cut = false;
        for (const row of db
            .prepare(`SELECT * FROM "telemetry_event" WHERE ${inWindow} ORDER BY "seq" DESC`)
            .iterate(params) as IterableIterator<Row>) {
            const bytes = Buffer.byteLength(line(row));
            if (total + bytes > cap) {
                cut = true;
                break;
            }
            total += bytes;
            firstSeq = row.seq;
        }
        const fd = openSync(options.out, 'w');
        let events = 0,
            written = 0,
            firstKept: string | null = null;
        try {
            if (total > 0) {
                for (const row of db
                    .prepare(
                        `SELECT * FROM "telemetry_event" WHERE ${inWindow} AND "seq" >= @first ORDER BY "seq" ASC`,
                    )
                    .iterate({ ...params, first: firstSeq }) as IterableIterator<Row>) {
                    const text = line(row);
                    writeSync(fd, text);
                    written += Buffer.byteLength(text);
                    events++;
                    firstKept ??= row.received_at;
                }
            }
        } finally {
            closeSync(fd);
        }
        return { events, bytes: written, cut_before: cut ? firstKept : null };
    } catch (err) {
        if (err instanceof NoTelemetryTable) throw err;
        throw new Error('the gateway database could not be read');
    } finally {
        db.close();
    }
}

function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const [database, from, to, out] = ['database', 'from', 'to', 'out'].map(n => flag(args, n));
    if (!database || !out || !from || !to || !ISO.test(from) || !ISO.test(to) || from > to) {
        console.error(
            'Usage: support-telemetry --database <gateway.db> --from <yyyy-mm-ddThh:mm:ss.sssZ> --to <same> --out <file>',
        );
        process.exit(2);
    }
    try {
        console.log(JSON.stringify(exportTelemetryWindow({ database, from, to, out })));
    } catch (err) {
        console.error(
            `Telemetry not exported: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
        process.exit(3);
    }
}
