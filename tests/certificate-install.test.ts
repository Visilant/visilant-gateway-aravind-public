// The install record across a power cut at every step, prune, a second Replace, and repair.
// config.json always wins: the pair it names is never deleted.
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { CertificateCheck } from '../src/certificate/CertificateCheck';
import { CertificateInstaller, sha256 } from '../src/certificate/CertificateInstaller';
import { CertificateStore } from '../src/certificate/CertificateStore';
import { goodP12, testRoot } from './fixtures/p12';

const PASSWORD = 'correct horse battery';
let data: string;
let installer: CertificateInstaller;
let store: CertificateStore;

beforeEach(async () => {
    data = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'gw-install-'));
    store = new CertificateStore(data, async () => true);
    installer = new CertificateInstaller(store, new CertificateCheck(testRoot()));
});
afterEach(() => fs.rm(data, { recursive: true, force: true }));

const writeConfig = (extra: Record<string, unknown> = {}) =>
    fs.writeFile(
        path.join(data, 'config.json'),
        JSON.stringify({ centre_code: 'SYNTHETIC', listen_port: 8080, ...extra }),
    );
const config = async () => JSON.parse(await fs.readFile(path.join(data, 'config.json'), 'utf8'));
const tlsFiles = async () => (await fs.readdir(path.join(data, 'tls'))).sort();

async function stage(name = 'gateway') {
    const bytes = await goodP12(name, PASSWORD);
    return installer.stage(bytes, PASSWORD, sha256(bytes));
}

async function handInstalled() {
    await fs.mkdir(path.join(data, 'tls'), { recursive: true });
    for (const name of ['gateway.pem', 'gateway.key'])
        await fs.copyFile(path.join(__dirname, 'fixtures/tls', name), path.join(data, 'tls', name));
    await writeConfig({
        https: {
            port: 8443,
            cert_path: path.join(data, 'tls', 'gateway.pem'),
            key_path: path.join(data, 'tls', 'gateway.key'),
        },
    });
}

describe('replacing an installed certificate', () => {
    it('keeps the old pair until the new one is served, then deletes it', async () => {
        await handInstalled();
        const { candidate } = await stage('gateway-2');
        const paths = store.pairPaths(candidate.summary.sha256);
        expect(await installer.commit()).toBe('committed');
        expect((await config()).https.cert_path).toBe(paths.cert_path);
        expect(await tlsFiles()).toEqual(
            [
                'gateway.key',
                'gateway.pem',
                path.basename(paths.cert_path),
                path.basename(paths.key_path),
                'install.json',
            ].sort(),
        );
        expect(await installer.recover()).toBe('verify');
        await installer.markDone();
        expect(await tlsFiles()).toEqual(
            [path.basename(paths.cert_path), path.basename(paths.key_path), 'install.json'].sort(),
        );
    });

    it('puts the previous https block back and deletes the new pair on rollback', async () => {
        await handInstalled();
        const before = (await config()).https;
        await stage('gateway-2');
        await installer.commit();
        expect(await installer.rollBack('timeout')).toEqual(before);
        expect((await config()).https).toEqual(before);
        expect(await tlsFiles()).toEqual(['gateway.key', 'gateway.pem', 'install.json']);
        expect(await store.readRecord()).toMatchObject({
            state: 'rolled_back',
            error_code: 'not_served',
            reason: 'timeout',
        });
    });

    it('rolls back to no HTTPS when there was none', async () => {
        await writeConfig();
        await stage();
        await installer.commit();
        expect(await installer.rollBack('port_in_use')).toBeNull();
        expect((await config()).https).toBeUndefined();
        expect(await tlsFiles()).toEqual(['install.json']);
    });

    it('can retry the same file after a rollback', async () => {
        await writeConfig();
        await stage();
        await installer.commit();
        await installer.rollBack('timeout');
        await stage();
        expect(await installer.commit()).toBe('committed');
    });
});

describe('a power cut', () => {
    it('during Stage (record written, config.json untouched): recovery closes it and keeps the named pair', async () => {
        await handInstalled();
        await stage('gateway-2');
        expect(await installer.recover()).toBe('none');
        expect(await store.readRecord()).toMatchObject({
            state: 'rolled_back',
            error_code: 'interrupted',
        });
        expect(await tlsFiles()).toEqual(['gateway.key', 'gateway.pem', 'install.json']);
        expect((await installer.inspect()).certificate.state).toBe('valid');
    });

    it('between the config.json rename and the record update: recovery verifies the new pair, never deletes it', async () => {
        await handInstalled();
        const { candidate } = await stage('gateway-2');
        const paths = store.pairPaths(candidate.summary.sha256);
        // What commit does, cut before the record changes.
        await store.writeConfigHttps({ port: 8443, ...paths });
        expect((await store.readRecord())?.state).toBe('written');
        expect(await installer.recover()).toBe('verify');
        expect((await store.readRecord())?.state).toBe('committed');
        expect(await tlsFiles()).toContain(path.basename(paths.key_path));
        await installer.prune();
        expect(await tlsFiles()).toContain(path.basename(paths.key_path));
    });

    it('after commit, before verify: recovery verifies', async () => {
        await writeConfig();
        await stage();
        await installer.commit();
        expect(await installer.recover()).toBe('verify');
    });

    it('while staged with no config.json: nothing happens until Activate', async () => {
        await stage();
        expect(await installer.commit()).toBe('staged');
        expect(await installer.recover()).toBe('none');
        expect((await store.readRecord())?.state).toBe('staged');
        expect(await installer.stagedPair()).not.toBeNull();
    });

    it("between Activate's config.json and its record update: recovery verifies", async () => {
        await stage();
        await installer.commit();
        const staged = (await installer.stagedPair())!;
        await writeConfig({
            https: { port: 8443, cert_path: staged.cert_path, key_path: staged.key_path },
        });
        expect(await installer.recover()).toBe('verify');
    });

    it('before commit on a fresh install: recovery closes the written pair', async () => {
        await stage();
        expect(await installer.recover()).toBe('none');
        expect(await tlsFiles()).toEqual(['install.json']);
    });
});

describe('a second Replace before the first is committed', () => {
    it('replaces the older staged pair', async () => {
        const first = await stage('gateway');
        await installer.commit(); // staged: no config.json yet
        const second = await stage('gateway-2');
        const record = await store.readRecord();
        expect(record).toMatchObject({
            state: 'written',
            fingerprint: second.candidate.summary.sha256,
            previous: null,
        });
        const files = await tlsFiles();
        expect(files).not.toContain(
            path.basename(store.pairPaths(first.candidate.summary.sha256).key_path),
        );
        expect(files).toContain(
            path.basename(store.pairPaths(second.candidate.summary.sha256).key_path),
        );
    });
});

describe('repair', () => {
    it('stages the same certificate again when its installed key is missing', async () => {
        await writeConfig();
        const { candidate } = await stage();
        await installer.commit();
        await installer.markDone();
        const paths = store.pairPaths(candidate.summary.sha256);
        await fs.rm(paths.key_path);
        expect((await installer.inspect()).certificate).toEqual({
            state: 'invalid',
            code: 'key_missing',
        });
        const again = await stage();
        expect(again.alreadyInstalled).toBe(false);
        expect((await installer.inspect()).certificate.state).toBe('valid');
    });

    it('a repaired certificate that is not served rolls back to HTTP only, not to itself', async () => {
        await writeConfig();
        const { candidate } = await stage();
        await installer.commit();
        await installer.markDone();
        await fs.rm(store.pairPaths(candidate.summary.sha256).key_path);
        await stage();
        await installer.commit();
        // The same pair is both the new and the previous one: nothing working to go back to.
        expect(await installer.rollBack('timeout')).toBeNull();
        expect((await config()).https).toBeUndefined();
        expect((await store.readRecord())?.state).toBe('rolled_back');
    });

    it('stages nothing for the certificate already installed and valid', async () => {
        await writeConfig();
        await stage();
        await installer.commit();
        await installer.markDone();
        const before = await store.readRecord();
        expect((await stage()).alreadyInstalled).toBe(true);
        expect(await store.readRecord()).toEqual(before);
    });
});

it('never deletes anything when config.json cannot be read', async () => {
    await handInstalled();
    await fs.writeFile(path.join(data, 'config.json'), '{ not json');
    await fs.writeFile(path.join(data, 'tls', 'stray.pem'), 'x');
    expect(await installer.prune()).toEqual([]);
    expect(await tlsFiles()).toContain('stray.pem');
});
