// Writes a JSON file so that a power cut leaves either the previous whole file or the new one:
// a new temporary file (never an existing one), flushed, then renamed over the target.
import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';

export async function atomicJson(file: string, value: unknown): Promise<void> {
    await atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
}

export async function atomicWrite(file: string, content: string | Buffer): Promise<void> {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
        // Flush before publication. An interrupted write leaves the previous whole file.
        const handle = await fs.open(temporary, 'r+');
        try {
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, file);
    } finally {
        await fs.rm(temporary, { force: true });
    }
}
