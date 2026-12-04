// Opens a password-protected PKCS#12 (.p12/.pfx) file and returns the private keys (PKCS#8 DER)
// and certificates (DER) inside it. It only unwraps: what the contents mean is decided by
// CertificateCheck with Node's own crypto. Every failure is a CertificateRefusal; a library's
// message never leaves this file, because it can quote the input.
//
// The MAC is checked here, with Node's hashes and the PKCS#12 key derivation (RFC 7292,
// appendix B), so a password with non-ASCII characters is encoded the way OpenSSL encodes it.
// Decryption (PBES2: PBKDF2 + AES) is pkijs over WebCrypto, so PBKDF2 runs natively.
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { CertificateRefusal } from './codes';

// A file cannot make the check spend minutes of CPU: OpenSSL 3 uses 2048.
export const MAX_ITERATIONS = 100_000;

const OID = {
    data: '1.2.840.113549.1.7.1',
    encryptedData: '1.2.840.113549.1.7.6',
    pbes2: '1.2.840.113549.1.5.13',
    pbkdf2: '1.2.840.113549.1.5.12',
    keyBag: '1.2.840.113549.1.12.10.1.1',
    shroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
    certBag: '1.2.840.113549.1.12.10.1.3',
    x509Certificate: '1.2.840.113549.1.9.22.1',
};
const DIGESTS: Record<string, { name: string; block: number }> = {
    '1.3.14.3.2.26': { name: 'sha1', block: 64 },
    '2.16.840.1.101.3.4.2.1': { name: 'sha256', block: 64 },
    '2.16.840.1.101.3.4.2.2': { name: 'sha384', block: 128 },
    '2.16.840.1.101.3.4.2.3': { name: 'sha512', block: 128 },
};

export interface Pkcs12Contents {
    keys: Buffer[];
    certificates: Buffer[];
}

const notCertificateFile = () => new CertificateRefusal('not_a_certificate_file');

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

// RFC 7292 B.2 with ID 3 (MAC key), for a key no longer than one hash output.
function macKey(
    digest: { name: string; block: number },
    password: string,
    salt: Buffer,
    rounds: number,
): Buffer {
    const v = digest.block;
    const repeat = (input: Buffer) => {
        if (!input.length) return Buffer.alloc(0);
        const out = Buffer.alloc(v * Math.ceil(input.length / v));
        for (let i = 0; i < out.length; i++) out[i] = input[i % input.length];
        return out;
    };
    // BMPString: UTF-16 big-endian with two zero bytes at the end, as OpenSSL makes it.
    const utf16 = Buffer.from(password + '\0', 'utf16le');
    const bmp = Buffer.alloc(utf16.length);
    for (let i = 0; i < utf16.length; i += 2) {
        bmp[i] = utf16[i + 1];
        bmp[i + 1] = utf16[i];
    }
    let a = Buffer.concat([Buffer.alloc(v, 3), repeat(salt), repeat(bmp)]);
    for (let i = 0; i < rounds; i++) a = createHash(digest.name).update(a).digest();
    return a;
}

function iterationsOf(algorithm: pkijs.AlgorithmIdentifier): number {
    if (algorithm.algorithmId !== OID.pbes2) throw notCertificateFile();
    const pbes2 = new pkijs.PBES2Params({ schema: algorithm.algorithmParams });
    if (pbes2.keyDerivationFunc.algorithmId !== OID.pbkdf2) throw notCertificateFile();
    const params = new pkijs.PBKDF2Params({ schema: pbes2.keyDerivationFunc.algorithmParams });
    return params.iterationCount;
}

function checkIterations(algorithm: pkijs.AlgorithmIdentifier): void {
    const rounds = iterationsOf(algorithm);
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ITERATIONS)
        throw notCertificateFile();
}

export async function readPkcs12(bytes: Buffer, password: string): Promise<Pkcs12Contents> {
    let pfx: pkijs.PFX;
    let authSafeBytes: Buffer;
    try {
        const parsed = asn1js.fromBER(arrayBuffer(bytes));
        if (parsed.offset === -1 || parsed.offset !== bytes.length) throw notCertificateFile();
        pfx = new pkijs.PFX({ schema: parsed.result });
        if (pfx.version !== 3 || pfx.authSafe.contentType !== OID.data || !pfx.macData)
            throw notCertificateFile();
        authSafeBytes = Buffer.from((pfx.authSafe.content as asn1js.OctetString).getValue());
    } catch (error) {
        if (error instanceof CertificateRefusal) throw error;
        throw notCertificateFile();
    }

    // 1. The MAC proves the password before anything is decrypted.
    const mac = pfx.macData;
    const digest = DIGESTS[mac.mac.digestAlgorithm.algorithmId];
    const rounds = mac.iterations ?? 1;
    if (!digest || !Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ITERATIONS)
        throw notCertificateFile();
    const key = macKey(digest, password, Buffer.from(mac.macSalt.valueBlock.valueHexView), rounds);
    const expected = Buffer.from(mac.mac.digest.valueBlock.valueHexView);
    const actual = createHmac(digest.name, key).update(authSafeBytes).digest();
    key.fill(0);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        throw new CertificateRefusal('wrong_password');

    // 2. Unwrap: encrypted containers, then the bags inside them.
    const secret = arrayBuffer(Buffer.from(password, 'utf8'));
    const keys: Buffer[] = [];
    const certificates: Buffer[] = [];
    try {
        // The MAC was checked above; pkijs only splits the contents here.
        await pfx.parseInternalValues({ password: secret, checkIntegrity: false });
        const authenticated = pfx.parsedValue?.authenticatedSafe;
        if (!authenticated) throw notCertificateFile();
        for (const info of authenticated.safeContents) {
            if (info.contentType === OID.encryptedData) {
                // From a copy: pkijs rewrites the tags of the object it reads, and decrypts it next.
                const encrypted = pkijs.EncryptedData.fromBER(info.content.toBER(false));
                checkIterations(encrypted.encryptedContentInfo.contentEncryptionAlgorithm);
            } else if (info.contentType !== OID.data) throw notCertificateFile();
        }
        await authenticated.parseInternalValues({
            safeContents: authenticated.safeContents.map(() => ({ password: secret })),
        });
        for (const contents of authenticated.parsedValue?.safeContents ?? []) {
            for (const bag of contents.value.safeBags) {
                if (bag.bagId === OID.shroudedKeyBag) {
                    const shrouded = bag.bagValue as pkijs.PKCS8ShroudedKeyBag;
                    checkIterations(shrouded.encryptionAlgorithm);
                    // Public in pkijs 4, protected (but the way to decrypt) in pkijs 3.
                    await (
                        shrouded as unknown as {
                            parseInternalValues(p: { password: ArrayBuffer }): Promise<void>;
                        }
                    ).parseInternalValues({ password: secret });
                    if (!shrouded.parsedValue) throw notCertificateFile();
                    keys.push(Buffer.from(shrouded.parsedValue.toSchema().toBER()));
                } else if (bag.bagId === OID.keyBag) {
                    keys.push(
                        Buffer.from((bag.bagValue as pkijs.PrivateKeyInfo).toSchema().toBER()),
                    );
                } else if (bag.bagId === OID.certBag) {
                    const cert = bag.bagValue as pkijs.CertBag;
                    if (cert.certId !== OID.x509Certificate) continue;
                    const value = cert.certValue as asn1js.OctetString;
                    certificates.push(Buffer.from(value.getValue()));
                }
            }
        }
    } catch (error) {
        if (error instanceof CertificateRefusal) throw error;
        // The MAC passed, so the password is right: the file itself is not one we can read.
        throw notCertificateFile();
    }
    return { keys, certificates };
}
