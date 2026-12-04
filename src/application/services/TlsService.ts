// The HTTPS certificate this gateway serves, for the dashboard's Diagnostics (GET /system/tls).
// Read from the files config.json names, once: the gateway loads them only at startup.
import { readFileSync, statSync } from 'fs';
import path from 'path';
import { X509Certificate } from 'crypto';
import { Inject, Service } from 'typedi';
import type { GatewayConfig } from '../../config';
import { CertificateSummary, summarize } from '../../certificate/summary';
import { CONFIG } from '../../tokens';

export interface TlsStatusDto {
    enabled: boolean;
    port: number | null;
    certificate: (CertificateSummary & { installed_at: string | null }) | null;
}

@Service()
export class TlsService {
    private cached?: TlsStatusDto;
    constructor(@Inject(CONFIG) private readonly settings: GatewayConfig) {}

    status(): TlsStatusDto {
        this.cached ??= this.read();
        return this.cached;
    }

    private read(): TlsStatusDto {
        const https = this.settings.https;
        if (!https) return { enabled: false, port: null, certificate: null };
        try {
            const summary = summarize(new X509Certificate(readFileSync(https.cert_path)));
            return {
                enabled: true,
                port: https.port,
                certificate: {
                    ...summary,
                    installed_at: installedAt(https.cert_path, summary.sha256),
                },
            };
        } catch {
            return { enabled: true, port: https.port, certificate: null };
        }
    }
}

// From the install record beside the certificate when it describes this one, else the file's date.
function installedAt(certPath: string, sha256: string): string | null {
    try {
        const record = JSON.parse(
            readFileSync(path.join(path.dirname(certPath), 'install.json'), 'utf8'),
        ) as { fingerprint?: string; at?: string; state?: string };
        if (record.fingerprint === sha256 && record.at && record.state !== 'rolled_back')
            return record.at;
    } catch {
        // No record: installed by hand.
    }
    try {
        return statSync(certPath).mtime.toISOString();
    } catch {
        return null;
    }
}
