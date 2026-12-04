// What the gateway, the installer and Gateway Setup show about a certificate: no PEM, no key, no
// path. Node's crypto only, so the gateway can use it without loading the certificate file reader.
import type { X509Certificate } from 'crypto';
import { fingerprint } from './root';

export interface CertificateSummary {
    serial: string; // lowercase hex without leading zeros
    sha256: string; // lowercase hex of the certificate's DER
    subject_alt_name: string;
    issuer: string;
    valid_from: string;
    valid_to: string;
}

export function summarize(certificate: X509Certificate): CertificateSummary {
    const issuer = /(?:^|\n)CN=([^\n]*)/.exec(certificate.issuer)?.[1] ?? certificate.issuer;
    return {
        serial: certificate.serialNumber.toLowerCase().replace(/^0+(?=.)/, ''),
        sha256: fingerprint(certificate),
        subject_alt_name: certificate.subjectAltName ?? '',
        issuer,
        valid_from: new Date(certificate.validFrom).toISOString(),
        valid_to: new Date(certificate.validTo).toISOString(),
    };
}
