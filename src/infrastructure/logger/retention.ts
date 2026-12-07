import { promises as fs } from 'fs';
import path from 'path';

const DAY_MS = 86_400_000;
// Open while their process runs, however long it has been quiet: never deleted.
const LIVE = new Set(['gateway.log', 'launcher.log']);

// Deletes files in the logs folder last written more than `days` ago, so an unattended
// computer does not fill up (ADR-0006). Files only, never folders. A file that cannot be
// deleted is counted and left.
export async function pruneLogFolder(
    directory: string,
    days = 90,
    now = Date.now(),
): Promise<{ deleted: number; failed: number }> {
    const cutoff = now - days * DAY_MS;
    let deleted = 0,
        failed = 0;
    let entries: import('fs').Dirent[];
    try {
        entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
        return { deleted, failed };
    }
    for (const entry of entries) {
        if (!entry.isFile() || LIVE.has(entry.name.toLowerCase())) continue;
        const file = path.join(directory, entry.name);
        try {
            if ((await fs.stat(file)).mtimeMs >= cutoff) continue;
            await fs.unlink(file);
            deleted++;
        } catch {
            failed++;
        }
    }
    return { deleted, failed };
}
