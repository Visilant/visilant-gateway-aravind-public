// Decides whether a certificate may be the gateway's HTTPS certificate: issued by the Visilant
// root, named gateway.visilant only, a server certificate, valid now, with its own P-256 key.
// Trust decisions use Node's crypto (X509Certificate, KeyObject); the DER is read only for the
// two facts Node does not expose (key usage bits, named-curve OID). The first failed check
// decides the refusal.
import { createPrivateKey, createPublicKey, KeyObject, X509Certificate } from 'crypto';
import { createSecureContext } from 'tls';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { CertificateRefusal } from './codes';
import { readPkcs12 } from './pkcs12';
import { CertificateSummary, summarize } from './summary';

export type { CertificateSummary };
export { summarize };

export const MAX_FILE_BYTES = 16 * 1024;
export const MAX_PASSWORD_BYTES = 1024;
export const GATEWAY_NAME = 'gateway.visilant';
const P256 = '1.2.840.10045.3.1.7';
const EC_PUBLIC_KEY = '1.2.840.10045.2.1';
const KEY_USAGE = '2.5.29.15';
const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

export interface CertificateCandidate {
    certificatePem: string;
    keyPem: string;
    summary: CertificateSummary;
}

const refuse = (code: ConstructorParameters<typeof CertificateRefusal>[0]) =>
    new CertificateRefusal(code);

function namedP256(params: unknown): boolean {
    return params instanceof asn1js.ObjectIdentifier && params.valueBlock.toString() === P256;
}

// The PKCS#8 AlgorithmIdentifier carries the named-curve OID, not explicit parameters.
function pkcs8IsNamedP256(pkcs8: Buffer): boolean {
    try {
        const info = pkijs.PrivateKeyInfo.fromBER(pkcs8);
        return (
            info.privateKeyAlgorithm.algorithmId === EC_PUBLIC_KEY &&
            namedP256(info.privateKeyAlgorithm.algorithmParams)
        );
    } catch {
        return false;
    }
}

// PKCS#8 DER from a PEM key file (PKCS#8, SEC1 or other; Node converts it).
function pkcs8Der(keyPem: string): Buffer {
    return createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
}

export class CertificateCheck {
    constructor(
        private readonly root: X509Certificate,
        private readonly now: () => Date = () => new Date(),
    ) {}

    // Checks 1–10 on the bytes of a .p12 and its password.
    async checkFile(bytes: Buffer, password: string): Promise<CertificateCandidate> {
        if (bytes.length < 1 || bytes.length > MAX_FILE_BYTES) throw refuse('file_size');
        const passwordBytes = Buffer.byteLength(password, 'utf8');
        if (passwordBytes < 1 || passwordBytes > MAX_PASSWORD_BYTES)
            throw refuse('password_missing');
        const contents = await readPkcs12(bytes, password);
        try {
            if (contents.keys.length !== 1) throw refuse('contents');
            let key: KeyObject;
            try {
                key = createPrivateKey({ key: contents.keys[0], format: 'der', type: 'pkcs8' });
            } catch {
                throw refuse('contents');
            }
            const matching: X509Certificate[] = [];
            for (const der of contents.certificates) {
                try {
                    const certificate = new X509Certificate(der);
                    if (sameKey(certificate.publicKey, key)) matching.push(certificate);
                } catch {
                    // Other certificates in the file are ignored and never trusted.
                }
            }
            if (matching.length !== 1) throw refuse('contents');
            return this.checkCertificate(matching[0], key, contents.keys[0]);
        } finally {
            for (const der of contents.keys) der.fill(0);
        }
    }

    // Checks 4–10 on an installed pair, read from its two PEM files.
    checkPair(certificatePem: string, keyPem: string): CertificateCandidate {
        let certificate: X509Certificate, key: KeyObject, der: Buffer;
        try {
            certificate = new X509Certificate(certificatePem);
            key = createPrivateKey(keyPem);
            der = pkcs8Der(keyPem);
        } catch {
            throw refuse('unreadable');
        }
        try {
            if (!sameKey(certificate.publicKey, key)) throw refuse('key_mismatch');
            return this.checkCertificate(certificate, key, der);
        } finally {
            der.fill(0);
        }
    }

    private checkCertificate(
        certificate: X509Certificate,
        key: KeyObject,
        pkcs8: Buffer,
    ): CertificateCandidate {
        // 5. EC P-256, named curve in the certificate and in the key.
        const parsed = pkijs.Certificate.fromBER(certificate.raw);
        if (
            key.asymmetricKeyType !== 'ec' ||
            key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
            parsed.subjectPublicKeyInfo.algorithm.algorithmId !== EC_PUBLIC_KEY ||
            !namedP256(parsed.subjectPublicKeyInfo.algorithm.algorithmParams) ||
            !pkcs8IsNamedP256(pkcs8)
        )
            throw refuse('key_type');
        // 6. Issued by the shipped root itself; no intermediates.
        if (!certificate.checkIssued(this.root) || !certificate.verify(this.root.publicKey))
            throw refuse('wrong_root');
        // 7. Exactly one name, and no IP address.
        if (certificate.subjectAltName !== `DNS:${GATEWAY_NAME}`) throw refuse('wrong_name');
        // 8. A server certificate. x509.keyUsage is the extended key usage list.
        const keyUsage = parsed.extensions?.find(extension => extension.extnID === KEY_USAGE);
        const bits = (keyUsage?.parsedValue as asn1js.BitString | undefined)?.valueBlock
            .valueHexView;
        if (
            certificate.ca ||
            !(certificate.keyUsage ?? []).includes(SERVER_AUTH) ||
            (keyUsage && !(bits && bits.length > 0 && (bits[0] & 0x80) !== 0))
        )
            throw refuse('not_a_server_certificate');
        // 9. Valid now.
        const now = this.now().getTime();
        if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo))
            throw refuse('not_valid_now');
        // 10. The key works with the certificate.
        const keyPem = key.export({ type: 'pkcs8', format: 'pem' }) as string;
        try {
            if (!certificate.checkPrivateKey(key)) throw new Error();
            createSecureContext({ cert: certificate.toString(), key: keyPem });
        } catch {
            throw refuse('key_mismatch');
        }
        return {
            certificatePem: certificate.toString(),
            keyPem,
            summary: summarize(certificate),
        };
    }
}

// The certificate's public key is the private key's. Compared as SPKI from Node's own encoding
// of both, so an explicit-parameter encoding of the same key still matches (and is refused by
// check 5, which says why).
function sameKey(publicKey: KeyObject, privateKey: KeyObject): boolean {
    try {
        const a = publicKey.export({ format: 'jwk' });
        const b = createPublicKey(privateKey).export({ format: 'jwk' });
        return JSON.stringify(a) === JSON.stringify(b);
    } catch {
        return false;
    }
}
