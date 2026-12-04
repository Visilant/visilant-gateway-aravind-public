// Each check of a gateway certificate file to its refusal code. Certificates come from the
// throwaway test root in tests/fixtures/tls (make-fixtures.sh); the .p12 files are built here.
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { X509Certificate } from 'crypto';
import { CertificateCheck } from '../src/certificate/CertificateCheck';
import { CERTIFICATE_SENTENCES, CertificateRefusal } from '../src/certificate/codes';
import { loadVisilantRoot, VISILANT_ROOT_SHA256, fingerprint } from '../src/certificate/root';
import { goodP12, makeP12, readFixture, testRoot, tlsFixture } from './fixtures/p12';

const PASSWORD = 'correct horse';
const check = new CertificateCheck(testRoot());

async function refusal(promise: Promise<unknown> | (() => unknown)): Promise<string> {
    try {
        await (typeof promise === 'function' ? promise() : promise);
    } catch (error) {
        if (error instanceof CertificateRefusal) return error.refusal;
        throw error;
    }
    throw new Error('expected a refusal');
}

describe('a .p12 file', () => {
    it('passes with its certificate and key, and says which certificate it is', async () => {
        const candidate = await check.checkFile(await goodP12(), PASSWORD);
        const pem = new X509Certificate(readFixture('gateway.pem'));
        expect(candidate.summary).toEqual({
            serial: 'a1b2c',
            sha256: fingerprint(pem),
            subject_alt_name: 'DNS:gateway.visilant',
            issuer: 'Test Root',
            valid_from: '2020-01-01T00:00:00.000Z',
            valid_to: '9999-12-31T23:59:59.000Z',
        });
        expect(candidate.keyPem).toMatch(/^-----BEGIN PRIVATE\x20KEY-----/);
        expect(new X509Certificate(candidate.certificatePem).fingerprint256).toBe(
            pem.fingerprint256,
        );
    });

    it('ignores other certificates in the file, such as the root', async () => {
        const file = await makeP12({
            certificates: ['test-root.pem', 'gateway.pem', 'gateway-2.pem'],
            keys: ['gateway.key'],
            password: PASSWORD,
        });
        expect((await check.checkFile(file, PASSWORD)).summary.serial).toBe('a1b2c');
    });

    it.each([
        ['an empty file', Buffer.alloc(0), PASSWORD, 'file_size'],
        ['a file over 16 KiB', Buffer.alloc(16 * 1024 + 1, 1), PASSWORD, 'file_size'],
        ['no password', null, '', 'password_missing'],
        ['a password over 1024 bytes', null, 'x'.repeat(1025), 'password_missing'],
        ['a PEM file', Buffer.from(readFixture('gateway.pem')), PASSWORD, 'not_a_certificate_file'],
        [
            'random bytes',
            Buffer.from('not a certificate at all'),
            PASSWORD,
            'not_a_certificate_file',
        ],
    ])('refuses %s', async (_name, bytes, password, code) => {
        const file = bytes ?? (await goodP12());
        expect(await refusal(check.checkFile(file, password))).toBe(code);
    });

    it('refuses a truncated file', async () => {
        const file = await goodP12();
        expect(await refusal(check.checkFile(file.subarray(0, file.length - 40), PASSWORD))).toBe(
            'not_a_certificate_file',
        );
    });

    it('refuses the wrong password', async () => {
        expect(await refusal(check.checkFile(await goodP12(), 'battery staple'))).toBe(
            'wrong_password',
        );
    });

    it('refuses a file that would make the check spend minutes (iterations over 100,000)', async () => {
        const slowKey = await makeP12({
            certificates: ['gateway.pem'],
            keys: ['gateway.key'],
            password: PASSWORD,
            iterations: 100_001,
        });
        expect(await refusal(check.checkFile(slowKey, PASSWORD))).toBe('not_a_certificate_file');
        const slowMac = await makeP12({
            certificates: ['gateway.pem'],
            keys: ['gateway.key'],
            password: PASSWORD,
            macIterations: 100_001,
        });
        expect(await refusal(check.checkFile(slowMac, PASSWORD))).toBe('not_a_certificate_file');
    });

    it.each([
        ['no key', { certificates: ['gateway.pem'], keys: [] }],
        ['two keys', { certificates: ['gateway.pem'], keys: ['gateway.key', 'other.key'] }],
        ['no certificate for the key', { certificates: ['gateway-2.pem'], keys: ['gateway.key'] }],
    ])('refuses a file with %s (contents)', async (_name, contents) => {
        const file = await makeP12({ ...contents, password: PASSWORD });
        expect(await refusal(check.checkFile(file, PASSWORD))).toBe('contents');
    });

    it.each([
        ['rsa', 'key_type'],
        ['explicit-ec', 'key_type'],
        ['wrong-root', 'wrong_root'],
        ['wrong-name', 'wrong_name'],
        ['extra-ip', 'wrong_name'],
        ['ca-true', 'not_a_server_certificate'],
        ['no-server-auth', 'not_a_server_certificate'],
        ['no-digital-signature', 'not_a_server_certificate'],
        ['not-yet-valid', 'not_valid_now'],
    ])('refuses %s with %s', async (name, code) => {
        expect(await refusal(check.checkFile(await goodP12(name, PASSWORD), PASSWORD))).toBe(code);
    });

    it('refuses a certificate that has expired by the computer clock', async () => {
        const late = new CertificateCheck(testRoot(), () => new Date(Date.UTC(10000, 0, 2)));
        expect(await refusal(late.checkFile(await goodP12(), PASSWORD))).toBe('not_valid_now');
    });

    it('never trusts a root other than the one it was given', async () => {
        const other = new CertificateCheck(new X509Certificate(readFixture('other-root.pem')));
        expect(await refusal(other.checkFile(await goodP12(), PASSWORD))).toBe('wrong_root');
    });
});

describe('an installed pair', () => {
    it('passes for a certificate and its key', () => {
        expect(
            check.checkPair(readFixture('gateway.pem'), readFixture('gateway.key')).summary.serial,
        ).toBe('a1b2c');
    });
    it('refuses a key that does not belong to the certificate', async () => {
        expect(
            await refusal(() =>
                check.checkPair(readFixture('gateway.pem'), readFixture('other.key')),
            ),
        ).toBe('key_mismatch');
    });
    it('refuses files that are not PEM', async () => {
        expect(await refusal(() => check.checkPair('garbage', readFixture('gateway.key')))).toBe(
            'unreadable',
        );
    });
    it('runs the same checks as for a file', async () => {
        expect(
            await refusal(() =>
                check.checkPair(readFixture('wrong-root.pem'), readFixture('wrong-root.key')),
            ),
        ).toBe('wrong_root');
    });
});

describe('sentences', () => {
    it('never contain the password, a path or the file', async () => {
        const password = 'Sup3r-Secret-Passw0rd';
        const file = await goodP12('gateway', password);
        for (const [bytes, pass] of [
            [file, 'wrong'],
            [Buffer.from('junk'), password],
        ] as const) {
            try {
                await check.checkFile(bytes, pass);
            } catch (error) {
                const text = `${(error as Error).message} ${String(error)}`;
                expect(text).not.toContain(password);
                expect(text).not.toMatch(/[\\/]|junk/);
            }
        }
        for (const sentence of Object.values(CERTIFICATE_SENTENCES)) {
            expect(sentence).not.toMatch(/[A-Z]:\\|\/Users|\/home/);
        }
    });
});

describe('the shipped Visilant root', () => {
    it('matches its pinned fingerprint', () => {
        expect(fingerprint(loadVisilantRoot())).toBe(VISILANT_ROOT_SHA256);
    });
    it('is a public certificate only', async () => {
        const text = await fs.readFile(path.join(__dirname, '../tls/visilant-root.pem'), 'utf8');
        expect(text).not.toMatch(/PRIVATE KEY/);
        expect(new X509Certificate(text).ca).toBe(true);
    });
});

// Proves the checker reads what Visilant actually sends: OpenSSL 3's own pkcs12 -export output,
// made at test time. Set TEST_OPENSSL=1 (CI's Ubuntu runner does); OPENSSL names the binary.
const withOpenSsl = process.env.TEST_OPENSSL === '1' ? describe : describe.skip;
withOpenSsl('a .p12 made by OpenSSL 3 with its defaults', () => {
    const openssl = process.env.OPENSSL ?? 'openssl';
    let directory: string;
    beforeAll(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gw-openssl-'));
    });
    afterAll(() => fs.rm(directory, { recursive: true, force: true }));
    const exportP12 = (password: string) => {
        const out = path.join(directory, `site-${Math.random().toString(36).slice(2)}.p12`);
        execFileSync(
            openssl,
            [
                'pkcs12',
                '-export',
                '-inkey',
                tlsFixture('gateway.key'),
                '-in',
                tlsFixture('gateway.pem'),
                '-out',
                out,
                '-passout',
                'env:P12_PASSWORD',
            ],
            { env: { ...process.env, P12_PASSWORD: password } },
        );
        return fs.readFile(out);
    };
    it('passes with the right password', async () => {
        const file = await exportP12(PASSWORD);
        expect((await check.checkFile(file, PASSWORD)).summary.serial).toBe('a1b2c');
    });
    it('passes with a non-ASCII password', async () => {
        const password = 'pässwörd-நன்றி';
        const file = await exportP12(password);
        expect((await check.checkFile(file, password)).summary.serial).toBe('a1b2c');
    });
    it('refuses the wrong password', async () => {
        expect(await refusal(check.checkFile(await exportP12(PASSWORD), 'nope'))).toBe(
            'wrong_password',
        );
    });
});
