// Builds .p12 files for the tests from the PEM fixtures in tests/fixtures/tls, the way OpenSSL 3
// does by default: PBES2 (PBKDF2 with HMAC-SHA-256, AES-256-CBC) for the key and the certificates,
// and a SHA-256 MAC. No .p12 is ever committed.
import { readFileSync } from 'fs';
import path from 'path';
import { createPrivateKey, X509Certificate } from 'crypto';
import * as pkijs from 'pkijs';

export const TLS_FIXTURES = path.join(__dirname, 'tls');
export const tlsFixture = (name: string) => path.join(TLS_FIXTURES, name);
export const readFixture = (name: string) => readFileSync(tlsFixture(name), 'utf8');
export const testRoot = () => new X509Certificate(readFixture('test-root.pem'));

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export interface P12Options {
    certificates: string[]; // fixture names (.pem)
    keys: string[]; // fixture names (.key)
    password: string;
    iterations?: number;
    macIterations?: number;
}

export async function makeP12(options: P12Options): Promise<Buffer> {
    const password = arrayBuffer(Buffer.from(options.password, 'utf8'));
    const iterationCount = options.iterations ?? 2048;
    const encryption = {
        password,
        contentEncryptionAlgorithm: { name: 'AES-CBC', length: 256 },
        hmacHashAlgorithm: 'SHA-256',
        iterationCount,
    };
    const keyBags = await Promise.all(
        options.keys.map(async name => {
            const der = createPrivateKey(readFixture(name)).export({
                type: 'pkcs8',
                format: 'der',
            });
            const bag = new pkijs.PKCS8ShroudedKeyBag({
                parsedValue: pkijs.PrivateKeyInfo.fromBER(arrayBuffer(der)),
            });
            await bag.makeInternalValues(encryption as never);
            return new pkijs.SafeBag({ bagId: '1.2.840.113549.1.12.10.1.2', bagValue: bag });
        }),
    );
    const certificateBags = options.certificates.map(
        name =>
            new pkijs.SafeBag({
                bagId: '1.2.840.113549.1.12.10.1.3',
                bagValue: new pkijs.CertBag({
                    parsedValue: pkijs.Certificate.fromBER(
                        arrayBuffer(new X509Certificate(readFixture(name)).raw),
                    ),
                }),
            }),
    );
    // OpenSSL's layout: the shrouded key in a plain container, the certificates encrypted.
    // An empty container is left out.
    const containers = [
        ...(keyBags.length
            ? [{ privacyMode: 0, value: new pkijs.SafeContents({ safeBags: keyBags }) }]
            : []),
        ...(certificateBags.length
            ? [{ privacyMode: 1, value: new pkijs.SafeContents({ safeBags: certificateBags }) }]
            : []),
    ];
    const pfx = new pkijs.PFX({
        parsedValue: {
            integrityMode: 0,
            authenticatedSafe: new pkijs.AuthenticatedSafe({
                parsedValue: {
                    safeContents: containers,
                },
            }),
        },
    });
    await pfx.parsedValue!.authenticatedSafe!.makeInternalValues({
        safeContents: containers.map(container => (container.privacyMode ? encryption : {})),
    } as never);
    await pfx.makeInternalValues({
        password,
        iterations: options.macIterations ?? 2048,
        pbkdf2HashAlgorithm: 'SHA-256',
        hmacHashAlgorithm: 'SHA-256',
    } as never);
    return Buffer.from(pfx.toSchema().toBER());
}

// A good file: the fixture's certificate and key.
export const goodP12 = (name = 'gateway', password = 'correct horse') =>
    makeP12({ certificates: [`${name}.pem`], keys: [`${name}.key`], password });
