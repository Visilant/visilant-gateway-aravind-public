import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { GatewayConfig } from '../src/config';
import { LocalDiskStorage } from '../src/infrastructure/storage';

let root: string;
let storage: LocalDiskStorage;
beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-storage-test-'));
    storage = new LocalDiskStorage({ storage_root: root } as GatewayConfig);
});
afterEach(async () => { jest.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

describe('LocalDiskStorage.write', () => {
    it('creates the folder, writes the content and leaves no working file', async () => {
        const target = await storage.write('ACC/report.json', '{"a":1}');
        expect(target).toBe(path.join(root, 'ACC', 'report.json'));
        expect((await storage.read('ACC/report.json'))?.toString()).toBe('{"a":1}');
        expect(await fs.readdir(path.join(root, 'ACC'))).toEqual(['report.json']);
    });

    it('replaces an existing file', async () => {
        await storage.write('ACC/report.pdf', Buffer.from('first'));
        await storage.write('ACC/report.pdf', Buffer.from('second'));
        expect((await storage.read('ACC/report.pdf'))?.toString()).toBe('second');
    });

    // A file the gateway answered for must be on the disk, not only in the cache: the
    // phone drops its copy of a report result once the gateway has it.
    it('flushes the content to the disk before it puts the file in place', async () => {
        const order: string[] = [];
        const open = fs.open.bind(fs);
        jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
            const handle = await open(...args);
            const sync = handle.sync.bind(handle);
            handle.sync = async () => { order.push('sync'); await sync(); };
            return handle;
        });
        const rename = fs.rename.bind(fs);
        jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => { order.push('rename'); await rename(from, to); });
        await storage.write('ACC/report.json', 'x');
        expect(order).toEqual(['sync', 'rename']);
    });

    it('keeps the old content when the write fails', async () => {
        await storage.write('ACC/report.json', 'old');
        jest.spyOn(fs, 'rename').mockRejectedValue(new Error('EIO'));
        await expect(storage.write('ACC/report.json', 'new')).rejects.toThrow('EIO');
        expect((await storage.read('ACC/report.json'))?.toString()).toBe('old');
    });

    it('refuses a key outside the storage root', async () => {
        await expect(storage.write('../outside.json', 'x')).rejects.toThrow('escapes the storage root');
    });
});

describe('LocalDiskStorage.read', () => {
    it('gives null for a file that is not there', async () => {
        expect(await storage.read('ACC/none.json')).toBeNull();
    });
});
