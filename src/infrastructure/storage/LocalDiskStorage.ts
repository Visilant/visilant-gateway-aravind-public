import { profile } from '../diagnostics';
import { promises as fs } from 'fs';
import path from 'path';
import { Inject, Service } from 'typedi';
import type { GatewayConfig } from '../../config';
import { CONFIG } from '../../tokens';

// Files waiting to be sent, under config.storage_root.
//
// Object keys are relative throughout — the database stores a key, never an absolute
// path, so the storage root can move between installs without rewriting rows.
@Service()
export class LocalDiskStorage {
    private readonly root: string;

    constructor(@Inject(CONFIG) config: GatewayConfig) {
        this.root = path.resolve(config.storage_root);
    }

    // Confined to the storage root: a key containing "../" that would escape it is
    // rejected rather than resolved.
    absolutePath(objectKey: string): string {
        const target = path.resolve(this.root, objectKey);
        if (target !== this.root && !target.startsWith(this.root + path.sep)) {
            throw new Error('resolved object path escapes the storage root');
        }
        return target;
    }

    @profile('storage.ensureDirectory')
    async ensureDirectory(objectKey: string): Promise<string> {
        const target = this.absolutePath(objectKey);
        await fs.mkdir(path.dirname(target), { recursive: true }).catch((error: unknown) => {
            throw storageError('could not create the folder for', objectKey, error);
        });
        return target;
    }

    // Replaces the file in one step: write beside it, flush that to the disk, then
    // rename. A power cut leaves the old content or the new, never half a file, and a
    // file this returned for is on the disk, not only in the operating system's cache.
    async write(objectKey: string, data: Buffer | string): Promise<string> {
        const target = await this.ensureDirectory(objectKey);
        const partial = `${target}.partial`;
        try {
            const handle = await fs.open(partial, 'w', 0o600);
            try {
                await handle.writeFile(data);
                await handle.sync();
            } finally {
                await handle.close();
            }
            await fs.rename(partial, target);
        } catch (error) {
            throw storageError('could not write', objectKey, error);
        }
        return target;
    }

    // The file's content, or null when it is not there.
    async read(objectKey: string): Promise<Buffer | null> {
        try {
            return await fs.readFile(this.absolutePath(objectKey));
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw storageError('could not read', objectKey, err);
        }
    }

    @profile('storage.remove')
    async remove(objectKey: string): Promise<void> {
        await fs.rm(this.absolutePath(objectKey), { force: true }).catch((error: unknown) => {
            throw storageError('could not remove', objectKey, error);
        });
    }

    @profile('storage.exists')
    async exists(objectKey: string): Promise<boolean> {
        try {
            await fs.access(this.absolutePath(objectKey));
            return true;
        } catch {
            return false;
        }
    }
}

// A capture's folder is named after its accession number, and Node's file-system errors name
// the whole path. Name the file (the capture id) and the error code instead; keep the code.
function storageError(what: string, objectKey: string, error: unknown): Error {
    const code = (error as { code?: unknown })?.code;
    const reason = typeof code === 'string' ? code : 'a file-system error';
    return Object.assign(new Error(`storage ${what} ${path.basename(objectKey)}: ${reason}`), {
        ...(typeof code === 'string' ? { code } : {}),
    });
}
