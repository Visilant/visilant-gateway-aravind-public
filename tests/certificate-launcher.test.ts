// The launcher's side of a certificate install: the child controller, start-up recovery before
// the first start, verify and rollback, Activate committing a staged pair, and the read-only
// route. The child, health and TLS probes are fakes, so nothing listens.
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { ChildProcess } from 'child_process';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { ChildController, GatewayControl } from '../src/setup/child-controller';
import { CertificateLifecycle } from '../src/setup/CertificateLifecycle';
import type {
    CertificateProbes,
    HealthOutcome,
    ServedOutcome,
} from '../src/setup/certificate-probes';
import { CertificateCheck } from '../src/certificate/CertificateCheck';
import { CertificateInstaller, sha256 } from '../src/certificate/CertificateInstaller';
import { CertificateStore } from '../src/certificate/CertificateStore';
import { SetupService, defaultConfig } from '../src/setup/SetupService';
import { startSetupServer } from '../src/setup/server';
import { goodP12, testRoot } from './fixtures/p12';

const PASSWORD = 'correct horse battery';
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

describe('child controller', () => {
    class FakeChild extends EventEmitter {
        exitCode: number | null = null;
        signalCode = null;
        connected = false;
        kill() {
            this.exitCode = 0;
            setImmediate(() => this.emit('exit', 0, null));
            return true;
        }
    }
    let children: FakeChild[];
    let controller: ChildController;
    beforeEach(() => {
        jest.useFakeTimers();
        children = [];
        controller = new ChildController(
            () => {
                const child = new FakeChild();
                children.push(child);
                return child as unknown as ChildProcess;
            },
            logger,
            5000,
            8000,
            async child => {
                (child as unknown as FakeChild).kill();
                return 'graceful';
            },
        );
    });
    afterEach(() => jest.useRealTimers());

    it('restarts a child that exits, five seconds later', () => {
        controller.start();
        children[0].emit('exit', 1, null);
        expect(controller.running).toBe(false);
        jest.advanceTimersByTime(5000);
        expect(children).toHaveLength(2);
    });

    it('does not restart a held child', async () => {
        jest.useRealTimers();
        controller.start();
        await controller.stop();
        expect(controller.running).toBe(false);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(children).toHaveLength(1);
    });

    it('never runs two children', async () => {
        jest.useRealTimers();
        controller.start();
        controller.start();
        expect(children).toHaveLength(1);
        await controller.restart();
        expect(children).toHaveLength(2);
        expect(children[0].exitCode).toBe(0);
        expect(controller.running).toBe(true);
    });

    it('cancels a pending retry when held', async () => {
        controller.start();
        children[0].emit('exit', 1, null);
        const stopping = controller.stop();
        jest.advanceTimersByTime(10000);
        await stopping;
        expect(children).toHaveLength(1);
    });
});

// A gateway that "serves" whatever config.json names when it starts.
class FakeGateway implements GatewayControl {
    starts = 0;
    running = false;
    private exitWaiters: Array<() => void> = [];
    constructor(private readonly store: CertificateStore) {}
    start() {
        if (this.running) return;
        this.running = true;
        this.starts++;
    }
    async stop() {
        this.running = false;
        for (const resolve of this.exitWaiters.splice(0)) resolve();
    }
    async restart() {
        await this.stop();
        this.start();
    }
    exited() {
        return this.running
            ? new Promise<void>(resolve => this.exitWaiters.push(resolve))
            : Promise.resolve();
    }
    async servedFingerprint(): Promise<string | null> {
        const https = CertificateStore.httpsOf(await this.store.readConfig());
        if (!https) return null;
        const pem = await fs.readFile(https.cert_path, 'utf8').catch(() => null);
        if (!pem) return null;
        return new (await import('crypto')).X509Certificate(pem).fingerprint256
            .replace(/:/g, '')
            .toLowerCase();
    }
}

function probes(
    gateway: FakeGateway,
    behaviour: { health?: HealthOutcome[]; served?: ServedOutcome; portInUse?: boolean } = {},
): CertificateProbes {
    const health = [...(behaviour.health ?? [])];
    return {
        health: async () => health.shift() ?? 'ok',
        served: async () => {
            if (behaviour.served) return behaviour.served;
            const fingerprint = await gateway.servedFingerprint();
            return fingerprint ? { served: fingerprint } : { error: 'unreachable' };
        },
        portInUse: async () => behaviour.portInUse ?? false,
    };
}

let data: string;
let store: CertificateStore;
let installer: CertificateInstaller;
let gateway: FakeGateway;

beforeEach(async () => {
    jest.clearAllMocks();
    data = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'gw-launcher-'));
    store = new CertificateStore(data, async () => true);
    installer = new CertificateInstaller(store, new CertificateCheck(testRoot()));
    gateway = new FakeGateway(store);
});
afterEach(() => fs.rm(data, { recursive: true, force: true }));

const configFor = () => ({
    ...defaultConfig(data),
    centre_code: 'SYNTHETIC',
    study_uid_root: '1.2.826.0.1.3680043.10',
    mwl: {
        host: '127.0.0.1',
        port: 11112,
        called_ae: 'WORKLIST',
        calling_ae: 'VISILANT',
        requested_procedure_id: 'TEST',
    },
    store: { host: '127.0.0.1', port: 11112, called_ae: 'PACS', calling_ae: 'VISILANT' },
});
const writeConfig = (extra: Record<string, unknown> = {}) =>
    fs.writeFile(path.join(data, 'config.json'), JSON.stringify({ ...configFor(), ...extra }));
const readConfig = async () =>
    JSON.parse(await fs.readFile(path.join(data, 'config.json'), 'utf8'));

async function installHandPair() {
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
async function stageAndCommit(name = 'gateway-2') {
    const bytes = await goodP12(name, PASSWORD);
    const result = await installer.stage(bytes, PASSWORD, sha256(bytes));
    await installer.commit();
    return result.candidate.summary;
}

function setup(lifecycle: CertificateLifecycle) {
    const start = jest.fn(() => gateway.start());
    const service = new SetupService(data, logger as never, start, 'token', lifecycle);
    return { service, start };
}

describe('start-up with a committed certificate', () => {
    it('verifies it after starting and deletes the previous pair', async () => {
        await installHandPair();
        const summary = await stageAndCommit();
        const { service, start } = setup(
            new CertificateLifecycle(installer, gateway, probes(gateway), logger),
        );
        await service.initialize();
        expect(start).toHaveBeenCalledTimes(1);
        expect(await service.settled()).toEqual({ ok: true });
        expect((await store.readRecord())?.state).toBe('done');
        expect(await fs.readdir(path.join(data, 'tls'))).not.toContain('gateway.key');
        expect(logger.info).toHaveBeenCalledWith(
            expect.stringContaining(`serial ${summary.serial}`),
        );
    });

    it.each([
        ['the gateway stopped while starting', { health: ['exited' as const] }, 'stopped'],
        [
            'the HTTPS port is used by another program',
            { health: ['exited' as const], portInUse: true },
            'port_in_use',
        ],
        ['it did not answer', { health: ['timeout' as const] }, 'timeout'],
        [
            'another certificate was served',
            { served: { served: 'f'.repeat(64) } },
            'other_certificate',
        ],
    ])('rolls back when %s', async (_name, behaviour, reason) => {
        await installHandPair();
        const before = (await readConfig()).https;
        await stageAndCommit();
        const lifecycle = new CertificateLifecycle(
            installer,
            gateway,
            probes(gateway, behaviour),
            logger,
        );
        const { service } = setup(lifecycle);
        await service.initialize();
        expect(await service.settled()).toEqual({ ok: false, reason });
        expect((await readConfig()).https).toEqual(before);
        expect(await store.readRecord()).toMatchObject({ state: 'rolled_back', reason });
        expect(gateway.running).toBe(true);
        expect((await service.status()).config.https?.cert_path).toBe(before.cert_path);
    });

    it('turns HTTPS off when even the previous certificate does not start', async () => {
        await installHandPair();
        await stageAndCommit();
        const lifecycle = new CertificateLifecycle(
            installer,
            gateway,
            probes(gateway, { health: ['timeout', 'timeout'] }),
            logger,
        );
        const { service } = setup(lifecycle);
        await service.initialize();
        await service.settled();
        expect((await readConfig()).https).toBeUndefined();
        expect(gateway.running).toBe(true);
        expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/HTTPS was turned off/));
    });

    it('closes an interrupted install before the gateway starts, without verifying', async () => {
        await installHandPair();
        const bytes = await goodP12('gateway-2', PASSWORD);
        await installer.stage(bytes, PASSWORD, sha256(bytes)); // power cut before commit
        const health = jest.fn();
        const { service } = setup(
            new CertificateLifecycle(installer, gateway, { ...probes(gateway), health }, logger),
        );
        await service.initialize();
        expect(await service.settled()).toBeUndefined();
        expect(health).not.toHaveBeenCalled();
        expect(await store.readRecord()).toMatchObject({
            state: 'rolled_back',
            error_code: 'interrupted',
        });
    });
});

describe('Activate with a staged certificate', () => {
    async function staged() {
        const bytes = await goodP12('gateway', PASSWORD);
        await installer.stage(bytes, PASSWORD, sha256(bytes));
        expect(await installer.commit()).toBe('staged');
    }
    function activating(lifecycle: CertificateLifecycle) {
        const { service, start } = setup(lifecycle);
        jest.spyOn(service, 'computerChecks').mockResolvedValue([
            { name: 'Tools', ok: true, detail: '' },
        ]);
        jest.spyOn(service, 'connectionChecks').mockResolvedValue([
            { name: 'DICOM', ok: true, detail: '' },
        ]);
        return { service, start };
    }
    const account = {
        email: 'synthetic@example.org',
        username: 'test.operator',
        password: 'test-password-only',
    };

    it('adds the staged pair to config.json on port 8443 and verifies it', async () => {
        await staged();
        const { service } = activating(
            new CertificateLifecycle(installer, gateway, probes(gateway), logger),
        );
        await service.initialize();
        await service.saveDraft(configFor());
        await service.activate(account);
        const record = await store.readRecord();
        expect(record).toMatchObject({ state: 'done', by: 'setup' });
        expect((await readConfig()).https).toEqual({
            port: 8443,
            cert_path: record!.cert_path,
            key_path: record!.key_path,
        });
        expect((await service.certificate()).certificate?.serial).toBe('a1b2c');
    });

    it('removes https again and says why when it is not served', async () => {
        await staged();
        const { service } = activating(
            new CertificateLifecycle(
                installer,
                gateway,
                probes(gateway, { health: ['exited'] }),
                logger,
            ),
        );
        await service.initialize();
        await service.saveDraft(configFor());
        await expect(service.activate(account)).rejects.toThrow(
            /did not start with the new certificate \(the gateway stopped while starting\)/,
        );
        expect((await readConfig()).https).toBeUndefined();
        expect(gateway.running).toBe(true);
    });
});

describe('GET /api/certificate', () => {
    let server: Server;
    let base: string;
    afterEach(() => new Promise(resolve => server.close(resolve)));

    it('shows the installed certificate behind the setup token, without PEM, key or path', async () => {
        await installHandPair();
        const { service } = setup(
            new CertificateLifecycle(installer, gateway, probes(gateway), logger),
        );
        await service.initialize();
        server = await startSetupServer(service, 0);
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        expect((await fetch(base + '/api/certificate')).status).toBe(403);
        const { token } = (await (await fetch(base + '/api/session')).json()) as { token: string };
        const response = await fetch(base + '/api/certificate', {
            headers: { 'x-setup-token': token },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const text = await response.text();
        expect(JSON.parse(text)).toMatchObject({
            https: { port: 8443 },
            certificate: {
                serial: 'a1b2c',
                issuer: 'Test Root',
                subject_alt_name: 'DNS:gateway.visilant',
            },
        });
        expect(text).not.toMatch(/BEGIN|PRIVATE|tls|\.pem|\.key/);
        // Nothing on the launcher accepts a certificate.
        const upload = await fetch(base + '/api/certificate', {
            method: 'POST',
            headers: { 'x-setup-token': token, 'content-type': 'application/json' },
            body: '{}',
        });
        expect(upload.status).toBe(404);
        // The support report says which certificate is in use.
        const report = JSON.parse(await (await fetch(base + '/api/support')).text());
        expect(report.https).toMatchObject({ enabled: true, serial: 'a1b2c' });
    });
});
