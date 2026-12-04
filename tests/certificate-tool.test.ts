// The installer's certificate tool, run in-process on a temporary data folder with the test root.
import { execFileSync, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runTool, PASSWORD_VARIABLE, innoSentences } from '../src/certificate/tool';
import { goodP12, testRoot } from './fixtures/p12';

const PASSWORD = 'correct horse battery';
let data: string, work: string;

beforeEach(async () => {
    // realpath: macOS's temp folder sits behind a symbolic link, which the store refuses.
    const base = await fs.realpath(os.tmpdir());
    data = await fs.mkdtemp(path.join(base, 'gw-tool-data-'));
    work = await fs.mkdtemp(path.join(base, 'gw-tool-file-'));
});
afterEach(async () => {
    await fs.rm(data, { recursive: true, force: true });
    await fs.rm(work, { recursive: true, force: true });
});

async function tool(argv: string[], password: string | null = PASSWORD) {
    const out: string[] = [];
    const err: string[] = [];
    const env: NodeJS.ProcessEnv = {};
    if (password !== null) env[PASSWORD_VARIABLE] = password;
    const code = await runTool({
        argv: [...argv, '--data', data],
        env,
        out: line => out.push(line),
        err: line => err.push(line),
        root: testRoot,
        acl: async () => true,
    });
    return { code, out, err, all: [...out, ...err].join('\n') };
}

async function p12File(name = 'gateway', password = PASSWORD) {
    const file = path.join(work, `${name}.p12`);
    await fs.writeFile(file, await goodP12(name, password));
    return file;
}

async function writeConfig(extra: Record<string, unknown> = {}) {
    await fs.writeFile(
        path.join(data, 'config.json'),
        JSON.stringify({ centre_code: 'SYNTHETIC', listen_port: 8080, ...extra }),
    );
}
const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));

describe('inspect', () => {
    it('reports no certificate and no setup on a new computer', async () => {
        expect((await tool(['inspect'])).out).toEqual(['none', 'not-configured']);
    });

    it('reports the installed certificate from config.json', async () => {
        const file = await p12File();
        const checked = await tool(['check', file]);
        const sha = checked.out[0].split(' ')[3];
        await writeConfig();
        await tool(['stage', file, '--sha256', sha]);
        await tool(['commit']);
        const [line, configured] = (await tool(['inspect'])).out;
        expect(line).toMatch(/^valid\ta1b2c\tTest Root\t\d{4}-\d{2}-\d{2}$/);
        expect(configured).toBe('configured');
    });

    it('reports a staged certificate before Gateway Setup ran', async () => {
        const file = await p12File();
        const sha = (await tool(['check', file])).out[0].split(' ')[3];
        await tool(['stage', file, '--sha256', sha]);
        expect((await tool(['commit'])).out).toEqual(['staged']);
        expect((await tool(['inspect'])).out[0]).toMatch(/^valid\ta1b2c\t/);
        expect((await tool(['inspect'])).out[1]).toBe('not-configured');
    });

    it.each([
        [
            'the key is missing',
            'key_missing',
            async () => fs.rm(path.join(data, 'tls', 'gateway.key')),
        ],
        [
            'the certificate is missing',
            'cert_missing',
            async () => fs.rm(path.join(data, 'tls', 'gateway.pem')),
        ],
        [
            'the key belongs to another certificate',
            'key_mismatch',
            async () =>
                fs.copyFile(
                    path.join(__dirname, 'fixtures/tls/other.key'),
                    path.join(data, 'tls', 'gateway.key'),
                ),
        ],
    ])('reports an invalid pair when %s', async (_name, code, damage) => {
        await fs.mkdir(path.join(data, 'tls'));
        for (const name of ['gateway.pem', 'gateway.key'])
            await fs.copyFile(
                path.join(__dirname, 'fixtures/tls', name),
                path.join(data, 'tls', name),
            );
        await writeConfig({
            https: {
                port: 8443,
                cert_path: path.join(data, 'tls', 'gateway.pem'),
                key_path: path.join(data, 'tls', 'gateway.key'),
            },
        });
        expect((await tool(['inspect'])).out[0]).toMatch(/^valid\t/); // a hand-installed pair
        await damage();
        expect((await tool(['inspect'])).out[0]).toBe(`invalid\t${code}`);
    });
});

describe('check', () => {
    it('prints one line with the serial, the certificate hash and the file hash', async () => {
        const result = await tool(['check', await p12File()]);
        expect(result.code).toBe(0);
        expect(result.out).toHaveLength(1);
        expect(result.out[0]).toMatch(/^OK a1b2c [0-9a-f]{64} [0-9a-f]{64}$/);
        // check writes nothing
        await expect(fs.readdir(data)).resolves.toEqual([]);
    });

    it('reads the password from the environment only', async () => {
        const file = await p12File();
        expect((await tool(['check', file], null)).out).toEqual(['ERROR password_missing']);
        for (const argument of ['--password', `--password=${PASSWORD}`, '-p', '/PASSWORD']) {
            const result = await tool(['check', file, argument]);
            expect(result.code).toBe(2);
            expect(result.all).toMatch(/only from INSIGHT_GATEWAY_CERT_PASSWORD/);
            expect(result.all).not.toContain(PASSWORD);
        }
    });

    it('never prints the password', async () => {
        const file = await p12File();
        for (const password of [PASSWORD, 'wrong-password-123']) {
            const result = await tool(['check', file], password);
            expect(result.all).not.toContain(password);
        }
        expect((await tool(['check', file], 'wrong-password-123')).out).toEqual([
            'ERROR wrong_password',
        ]);
    });

    it('refuses a missing file and one too large', async () => {
        expect((await tool(['check', path.join(work, 'none.p12')])).out).toEqual([
            'ERROR file_missing',
        ]);
        const big = path.join(work, 'big.p12');
        await fs.writeFile(big, Buffer.alloc(20000));
        const result = await tool(['check', big]);
        expect(result.out).toEqual(['ERROR file_size']);
        expect(result.code).toBe(1);
    });

    it('says INSTALLED for the certificate already installed', async () => {
        const file = await p12File();
        const sha = (await tool(['check', file])).out[0].split(' ')[3];
        await writeConfig();
        await tool(['stage', file, '--sha256', sha]);
        await tool(['commit']);
        expect((await tool(['check', file])).out[0]).toMatch(/^INSTALLED a1b2c /);
    });
});

describe('stage', () => {
    it('refuses a file changed since it was checked, and writes nothing', async () => {
        const file = await p12File();
        const result = await tool(['stage', file, '--sha256', 'a'.repeat(64)]);
        expect(result.out).toEqual(['ERROR file_changed']);
        await expect(fs.readdir(data)).resolves.toEqual([]);
    });

    it('writes nothing when a check fails', async () => {
        const file = await p12File();
        const sha = (await tool(['check', file])).out[0].split(' ')[3];
        expect((await tool(['stage', file, '--sha256', sha], 'wrong')).out).toEqual([
            'ERROR wrong_password',
        ]);
        await expect(fs.readdir(data)).resolves.toEqual([]);
    });

    it('writes the pair under its fingerprint names and a written record, and leaves config.json alone', async () => {
        await writeConfig();
        const before = await fs.readFile(path.join(data, 'config.json'), 'utf8');
        const file = await p12File();
        const [, , certSha, fileSha] = (await tool(['check', file])).out[0].split(' ');
        expect((await tool(['stage', file, '--sha256', fileSha])).out[0]).toMatch(/^OK a1b2c/);
        const record = await readJson(path.join(data, 'tls', 'install.json'));
        expect(record).toMatchObject({
            state: 'written',
            by: 'installer',
            fingerprint: certSha,
            serial: 'a1b2c',
            previous: null,
            cert_path: path.join(data, 'tls', `gateway-${certSha.slice(0, 16)}.pem`),
        });
        expect(JSON.stringify(record)).not.toMatch(/PRIVATE|BEGIN|p12/);
        expect(await fs.readFile(path.join(data, 'config.json'), 'utf8')).toBe(before);
        const key = await fs.readFile(record.key_path, 'utf8');
        expect(key).toMatch(/^-----BEGIN PRIVATE\x20KEY-----/);
        if (process.platform !== 'win32')
            expect((await fs.stat(record.key_path)).mode & 0o077).toBe(0);
    });

    it('can stage the same file again after an interrupted attempt', async () => {
        const file = await p12File();
        const [, , certSha, fileSha] = (await tool(['check', file])).out[0].split(' ');
        // A power cut left half a key under the name.
        await fs.mkdir(path.join(data, 'tls'));
        await fs.writeFile(
            path.join(data, 'tls', `gateway-${certSha.slice(0, 16)}.key`),
            '-----BEGIN',
        );
        expect((await tool(['stage', file, '--sha256', fileSha])).code).toBe(0);
        expect((await tool(['stage', file, '--sha256', fileSha])).code).toBe(0);
        expect((await tool(['inspect'])).out[0]).toBe('none'); // not staged until commit
        await tool(['commit']);
        expect((await tool(['inspect'])).out[0]).toMatch(/^valid\t/);
    });

    it('refuses a tls folder that is a link', async () => {
        const elsewhere = await fs.mkdtemp(path.join(work, 'elsewhere-'));
        await fs.symlink(elsewhere, path.join(data, 'tls'));
        const file = await p12File();
        const sha = (await tool(['check', file])).out[0].split(' ')[3];
        expect((await tool(['stage', file, '--sha256', sha])).out).toEqual(['ERROR storage']);
        await expect(fs.readdir(elsewhere)).resolves.toEqual([]);
    });
});

describe('commit', () => {
    it('switches config.json to the new pair, keeping every other setting and the HTTPS port', async () => {
        await writeConfig({
            https: { port: 9443, cert_path: 'C:\\old.pem', key_path: 'C:\\old.key' },
        });
        const file = await p12File();
        const sha = (await tool(['check', file])).out[0].split(' ')[3];
        await tool(['stage', file, '--sha256', sha]);
        expect((await tool(['commit'])).out).toEqual(['committed']);
        const config = await readJson(path.join(data, 'config.json'));
        const record = await readJson(path.join(data, 'tls', 'install.json'));
        expect(config).toMatchObject({ centre_code: 'SYNTHETIC', listen_port: 8080 });
        expect(config.https).toEqual({
            port: 9443,
            cert_path: record.cert_path,
            key_path: record.key_path,
        });
        expect(record.state).toBe('committed');
        expect(record.previous).toEqual({
            port: 9443,
            cert_path: 'C:\\old.pem',
            key_path: 'C:\\old.key',
        });
        expect((await tool(['commit'])).out).toEqual(['nothing']);
    });

    it('adds HTTPS on port 8443 when there was none', async () => {
        await writeConfig();
        const file = await p12File();
        await tool(['stage', file, '--sha256', (await tool(['check', file])).out[0].split(' ')[3]]);
        await tool(['commit']);
        expect((await readJson(path.join(data, 'config.json'))).https.port).toBe(8443);
    });
});

it('prints the error sentences as an Inno Setup include', () => {
    const include = innoSentences();
    expect(include).toContain(
        "if Code = 'wrong_password' then Result := 'The password does not open this file.",
    );
    expect(include).toContain("if Code = 'key_missing' then Result := 'the key file is missing';");
    expect(include).toContain(
        "if Code = 'timeout' then Result := 'the gateway did not answer within 2 minutes';",
    );
    // Pascal strings double their quotes.
    expect(include).toContain("'This certificate''s key type is not supported.");
});

describe('the built tool (certificate-tool.cjs)', () => {
    let bundle: string;
    beforeAll(async () => {
        bundle = path.join(
            await fs.mkdtemp(path.join(os.tmpdir(), 'gw-tool-build-')),
            'certificate-tool.cjs',
        );
        execFileSync(process.execPath, [
            path.join(__dirname, '../windows/build-certificate-tool.cjs'),
            bundle,
        ]);
    }, 60000);
    afterAll(() => fs.rm(path.dirname(bundle), { recursive: true, force: true }));

    it('runs on its own and trusts only the Visilant root inside it', async () => {
        const file = await p12File();
        const run = spawnSync(process.execPath, [bundle, 'check', file, '--data', data], {
            env: { [PASSWORD_VARIABLE]: PASSWORD },
            encoding: 'utf8',
        });
        // A certificate from the test root is not a Visilant certificate.
        expect(run.stdout).toBe('ERROR wrong_root\n');
        expect(run.status).toBe(1);
        expect(run.stdout + run.stderr).not.toContain(PASSWORD);
    });

    it('refuses a password on the command line', () => {
        const run = spawnSync(
            process.execPath,
            [bundle, 'check', 'x.p12', '--password', 'secret'],
            {
                encoding: 'utf8',
            },
        );
        expect(run.status).toBe(2);
        expect(run.stdout + run.stderr).not.toContain('secret');
    });
});
