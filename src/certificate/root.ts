// The Visilant root certificate (public, no key) that every gateway certificate must be issued by.
// It ships with the gateway as tls/visilant-root.pem and is pinned here by its SHA-256
// fingerprint, so a changed or swapped file is refused. It is never taken from a certificate
// file, config.json, an environment variable or the data folder. Tests pass their own root to
// CertificateCheck's constructor; no build has a switch for it.
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { X509Certificate } from 'crypto';
import { CertificateRefusal } from './codes';

export const VISILANT_ROOT_SHA256 =
    'ae827dae4341d22da7aa78e71ac963d898d3119a596cf92347767cfccb2bf173';

// The bundled certificate tool carries the root inside itself (the bundler defines this).
declare const __VISILANT_ROOT_PEM__: string | undefined;

// The file sits in tls/ beside src/ (development) or beside build/ (built and installed).
function rootFile(): string | undefined {
    for (const candidate of [
        path.resolve(__dirname, '../../tls/visilant-root.pem'),
        path.resolve(__dirname, '../../../tls/visilant-root.pem'),
    ]) {
        if (existsSync(candidate)) return candidate;
    }
    return undefined;
}

export function fingerprint(certificate: X509Certificate): string {
    return certificate.fingerprint256.replace(/:/g, '').toLowerCase();
}

// Reads the shipped root and checks it against the pinned fingerprint. Throws root_missing.
export function loadVisilantRoot(): X509Certificate {
    try {
        const pem =
            typeof __VISILANT_ROOT_PEM__ === 'string'
                ? __VISILANT_ROOT_PEM__
                : readFileSync(rootFile() ?? '', 'utf8');
        const root = new X509Certificate(pem);
        if (fingerprint(root) === VISILANT_ROOT_SHA256) return root;
    } catch {
        // Missing, unreadable or not a certificate: all mean the same to the person.
    }
    throw new CertificateRefusal('root_missing');
}
