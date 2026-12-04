// HTTPS next to HTTP. Certificates in tests/fixtures/tls are test-only: a throwaway root and a
// gateway certificate named gateway.visilant, made the way docs/windows-gateway.md describes.
import 'reflect-metadata';
import { promises as fs, readFileSync } from 'fs';
import { get } from 'https';
import { createServer, type AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import Container from 'typedi';
import { DataSource } from 'typeorm';
import { AuthService } from '../src/application/services';
import { GatewayConfig, HttpsConfig } from '../src/config';
import { buildDataSourceOptions } from '../src/infrastructure/database/options';
import { DiagnosticRecorder } from '../src/infrastructure/diagnostics';
import { GatewayServer } from '../src/presentation/server';
import { TlsService } from '../src/application/services/TlsService';
import { realProbes } from '../src/setup/certificate-probes';
import { X509Certificate } from 'crypto';
import { CONFIG, DATABASE, LOGGER, RECORDER } from '../src/tokens';

const FIXTURES = path.join(__dirname, 'fixtures', 'tls');
const fixture = (name: string) => path.join(FIXTURES, name);
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
let database: DataSource, recorder: DiagnosticRecorder, directory: string;

beforeAll(async () => {
    database = new DataSource(buildDataSourceOptions(':memory:'));
    await database.initialize();
    await database.runMigrations();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gw-https-'));
    Container.set(AuthService, { authenticate: async () => null } as never);
    Container.set(DATABASE, database);
    recorder = new DiagnosticRecorder();
    Container.set(RECORDER, recorder);
    Container.set(LOGGER, logger as never);
});
afterAll(async () => {
    await recorder.stop();
    await database.destroy();
    Container.reset();
    await fs.rm(directory, { recursive: true, force: true });
});

function freePort(): Promise<number> {
    return new Promise(resolve => {
        const probe = createServer().listen(0, () => {
            const { port } = probe.address() as AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

function gateway(https: Partial<HttpsConfig>): GatewayServer {
    const config = Object.assign(new GatewayConfig(), {
        listen_port: 0,
        storage_root: directory,
        centre_code: 'SYNTHETIC',
        https: Object.assign(new HttpsConfig(), {
            cert_path: fixture('gateway.pem'),
            key_path: fixture('gateway.key'),
            ...https,
        }),
    });
    Container.set(CONFIG, config);
    return new GatewayServer(config, logger as never);
}

// Trusts only the test root and checks the name, not the address, as the app does.
function getUi(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        get(
            {
                host: '127.0.0.1',
                port,
                path: '/ui',
                ca: readFileSync(fixture('test-root.pem')),
                checkServerIdentity: (_host, cert) =>
                    cert.subjectaltname === 'DNS:gateway.visilant'
                        ? undefined
                        : new Error('not a Visilant gateway'),
            },
            res => {
                res.resume();
                resolve(res.statusCode ?? 0);
            },
        ).on('error', reject);
    });
}

const closeAll = (server: GatewayServer) => new Promise<void>(resolve => server.close(resolve));

test('serves the same app over HTTPS with the gateway certificate, and HTTP keeps working', async () => {
    const port = await freePort();
    const server = gateway({ port });
    const http = await server.start();
    try {
        expect(await getUi(port)).toBe(200);
        expect(
            (await fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/ui`)).status,
        ).toBe(200);
        expect(logger.info).toHaveBeenCalledWith(
            `gateway serving HTTPS on port ${port} with certificate serial a1b2c`,
        );
    } finally {
        await closeAll(server);
    }
    await expect(getUi(port)).rejects.toThrow();
});

test('with HTTPS on, plain HTTP answers only on this computer; HTTPS answers on the network', async () => {
    const port = await freePort();
    const server = gateway({ port });
    const http = await server.start();
    try {
        expect((http.address() as AddressInfo).address).toBe('127.0.0.1');
        expect(logger.info).toHaveBeenCalledWith(
            'gateway listening on 127.0.0.1:0 only (HTTPS is on) (centre SYNTHETIC)',
        );
        const lan = Object.values(os.networkInterfaces())
            .flat()
            .find(item => item?.family === 'IPv4' && !item.internal)?.address;
        if (lan) {
            await expect(
                fetch(`http://${lan}:${(http.address() as AddressInfo).port}/ui`),
            ).rejects.toThrow();
        }
    } finally {
        await closeAll(server);
    }
});

test('without HTTPS, plain HTTP answers on the network as before', async () => {
    const config = Object.assign(new GatewayConfig(), {
        listen_port: 0,
        storage_root: directory,
        centre_code: 'SYNTHETIC',
    });
    Container.set(CONFIG, config);
    const server = new GatewayServer(config, logger as never);
    const http = await server.start();
    try {
        expect(['::', '0.0.0.0']).toContain((http.address() as AddressInfo).address);
    } finally {
        await closeAll(server);
    }
});

test('a missing certificate stops startup before any port opens, naming the file and the fix', async () => {
    const missing = path.join(directory, 'tls', 'gateway.pem');
    const server = gateway({ port: await freePort(), cert_path: missing });
    await expect(server.start()).rejects.toThrow(
        `Could not read the HTTPS certificate at ${missing} (ENOENT)`,
    );
    await expect(server.start()).rejects.toThrow(/remove "https" from config.json/);
});

test('a key that does not belong to the certificate stops startup', async () => {
    const server = gateway({ port: await freePort(), key_path: fixture('other.key') });
    await expect(server.start()).rejects.toThrow(/are not a valid pair/);
});

test('when the HTTPS port is taken, startup fails and the HTTP port is released', async () => {
    const taken = createServer();
    const port = await new Promise<number>(resolve =>
        taken.listen(0, () => resolve((taken.address() as AddressInfo).port)),
    );
    const httpPort = await freePort();
    const config = Object.assign(new GatewayConfig(), {
        listen_port: httpPort,
        storage_root: directory,
        centre_code: 'SYNTHETIC',
        https: Object.assign(new HttpsConfig(), {
            port,
            cert_path: fixture('gateway.pem'),
            key_path: fixture('gateway.key'),
        }),
    });
    Container.set(CONFIG, config);
    try {
        await expect(new GatewayServer(config, logger as never).start()).rejects.toThrow(
            /EADDRINUSE/,
        );
        await expect(fetch(`http://127.0.0.1:${httpPort}/ui`)).rejects.toThrow();
    } finally {
        await new Promise<void>(resolve => taken.close(() => resolve()));
    }
});

test("the launcher's check sees the certificate the gateway serves, trusting only the root", async () => {
    const port = await freePort();
    const server = gateway({
        port,
        cert_path: fixture('gateway-2.pem'),
        key_path: fixture('gateway-2.key'),
    });
    await server.start();
    try {
        const probe = realProbes(readFileSync(fixture('test-root.pem'), 'utf8'));
        const expected = new X509Certificate(readFileSync(fixture('gateway-2.pem'))).fingerprint256
            .replace(/:/g, '')
            .toLowerCase();
        expect(await probe.served(port, 5000)).toEqual({ served: expected });
        const otherRoot = realProbes(readFileSync(fixture('other-root.pem'), 'utf8'));
        expect(await otherRoot.served(port, 5000)).toEqual({ error: 'untrusted' });
        expect(await probe.portInUse(port)).toBe(true);
    } finally {
        await closeAll(server);
    }
    expect(await realProbes('').served(port, 2000)).toEqual({ error: 'unreachable' });
});

test('GET /system/tls shows the served certificate without PEM, key or path', () => {
    const config = Object.assign(new GatewayConfig(), {
        https: Object.assign(new HttpsConfig(), {
            port: 8443,
            cert_path: fixture('gateway.pem'),
            key_path: fixture('gateway.key'),
        }),
    });
    const status = new TlsService(config).status();
    expect(status).toMatchObject({
        enabled: true,
        port: 8443,
        certificate: {
            serial: 'a1b2c',
            issuer: 'Test Root',
            subject_alt_name: 'DNS:gateway.visilant',
        },
    });
    expect(JSON.stringify(status)).not.toMatch(/BEGIN|fixtures|\.pem|\.key/);
    expect(new TlsService(new GatewayConfig()).status()).toEqual({
        enabled: false,
        port: null,
        certificate: null,
    });
});
