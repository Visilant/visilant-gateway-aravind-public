// The folder of a stored capture is named after its accession number. A file-system error names
// that folder, so storage errors say which capture file and what went wrong, never the path.
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { GatewayConfig } from '../src/config';
import { LocalDiskStorage } from '../src/infrastructure/storage/LocalDiskStorage';

let root: string;
beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-storage-test-'));
});
afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

it('reports a folder it cannot create by its code and file name, not by the accession folder', async () => {
    // A file where the accession folder should be: mkdir fails.
    await fs.writeFile(path.join(root, 'ACC-4711'), 'not a folder');
    const storage = new LocalDiskStorage({ storage_root: root } as GatewayConfig);
    const failure = await storage
        .ensureDirectory('ACC-4711/0b6f.dcm')
        .then(() => undefined)
        .catch((error: unknown) => error as Error & { code?: string });
    expect(failure).toBeInstanceOf(Error);
    expect(failure!.message).not.toMatch(/ACC-4711/);
    expect(failure!.message).toMatch(/0b6f\.dcm/);
    expect(failure!.message).toMatch(/E(EXIST|NOTDIR)/);
    expect(failure!.code).toMatch(/E(EXIST|NOTDIR)/);
});

it('reports a file it cannot remove without the accession folder', async () => {
    await fs.mkdir(path.join(root, 'ACC-4711', '0b6f.dcm'), { recursive: true });
    await fs.writeFile(path.join(root, 'ACC-4711', '0b6f.dcm', 'inside'), 'x');
    const storage = new LocalDiskStorage({ storage_root: root } as GatewayConfig);
    const failure = await storage
        .remove('ACC-4711/0b6f.dcm')
        .then(() => undefined)
        .catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure!.message).not.toMatch(/ACC-4711/);
});
