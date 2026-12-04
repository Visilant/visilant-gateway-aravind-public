// The certificate install flow, shared by the installer's certificate tool and the launcher:
// inspect the installed certificate, check a file, stage it, commit it through config.json, and
// settle the install record after the launcher's verify. config.json always wins: the pair it
// names is the installed one and is never deleted, whatever the record says.
import { createHash } from 'crypto';
import { CertificateCheck, CertificateCandidate, CertificateSummary } from './CertificateCheck';
import { CertificateRefusal, RefusalCode, NotServedReason } from './codes';
import {
    CertificateStore,
    HttpsBlock,
    HttpsPaths,
    InstallRecord,
    IN_PROGRESS,
    samePath,
} from './CertificateStore';

export const DEFAULT_HTTPS_PORT = 8443;

export type InstalledCertificate =
    | { state: 'valid'; summary: CertificateSummary; installed_at: string; pair: HttpsPaths }
    | { state: 'none' }
    | { state: 'invalid'; code: RefusalCode };

export interface Inspection {
    certificate: InstalledCertificate;
    configured: boolean;
    https: HttpsBlock | null;
}

export interface FileCheck {
    candidate: CertificateCandidate;
    fileSha256: string;
    alreadyInstalled: boolean;
}

const samePair = (a: HttpsPaths | null | undefined, b: HttpsPaths | null | undefined) =>
    !!a && !!b && samePath(a.cert_path, b.cert_path) && samePath(a.key_path, b.key_path);

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export class CertificateInstaller {
    constructor(
        readonly store: CertificateStore,
        private readonly check: CertificateCheck,
        private readonly clock: () => Date = () => new Date(),
    ) {}

    // Read-only: which certificate is installed and whether it can be used.
    async inspect(): Promise<Inspection> {
        let config: Record<string, unknown> | null;
        try {
            config = await this.store.readConfig();
        } catch {
            return {
                certificate: { state: 'invalid', code: 'unreadable' },
                configured: true,
                https: null,
            };
        }
        const https = CertificateStore.httpsOf(config);
        const record = await this.store.readRecord();
        let pair: HttpsPaths | null = https;
        if (!config && record?.state === 'staged') pair = record;
        if (!pair) return { certificate: { state: 'none' }, configured: !!config, https };
        return {
            certificate: await this.checkInstalled(pair, record),
            configured: !!config,
            https,
        };
    }

    private async checkInstalled(
        pair: HttpsPaths,
        record: InstallRecord | null,
    ): Promise<InstalledCertificate> {
        const exists = await this.store.pairExists(pair);
        if (!exists.cert) return { state: 'invalid', code: 'cert_missing' };
        if (!exists.key) return { state: 'invalid', code: 'key_missing' };
        let files: { certificatePem: string; keyPem: string };
        try {
            files = await this.store.readPair(pair);
        } catch {
            return { state: 'invalid', code: 'unreadable' };
        }
        try {
            const { summary } = this.check.checkPair(files.certificatePem, files.keyPem);
            const recorded =
                record &&
                record.fingerprint === summary.sha256 &&
                ['done', 'committed', 'staged'].includes(record.state);
            const installed_at =
                (recorded ? record.at : await this.store.modifiedAt(pair.cert_path)) ??
                this.clock().toISOString();
            return {
                state: 'valid',
                summary,
                installed_at,
                pair: { cert_path: pair.cert_path, key_path: pair.key_path },
            };
        } catch (error) {
            if (error instanceof CertificateRefusal)
                return { state: 'invalid', code: error.refusal };
            throw error;
        }
    }

    // Checks 1–11 on a certificate file. Writes nothing.
    async checkFile(bytes: Buffer, password: string): Promise<FileCheck> {
        const candidate = await this.check.checkFile(bytes, password);
        const installed = (await this.inspect()).certificate;
        return {
            candidate,
            fileSha256: sha256(bytes),
            alreadyInstalled:
                installed.state === 'valid' &&
                installed.summary.sha256 === candidate.summary.sha256,
        };
    }

    // The installer's Stage step (gateway stopped): check again, write the pair under its own
    // names and a `written` record. config.json is not touched. Safe to run again with the same
    // file. Returns the check; when the certificate is already installed nothing is written.
    async stage(bytes: Buffer, password: string, expectedFileSha256: string): Promise<FileCheck> {
        if (sha256(bytes) !== expectedFileSha256.toLowerCase())
            throw new CertificateRefusal('file_changed');
        const result = await this.checkFile(bytes, password);
        if (result.alreadyInstalled) return result;
        const { candidate } = result;
        const config = await this.store.readConfig().catch(() => {
            throw new CertificateRefusal('storage');
        });
        const named = CertificateStore.httpsOf(config);
        const paths = this.store.pairPaths(candidate.summary.sha256);
        try {
            // A pair config.json names is written over only to repair it (it was damaged,
            // or checkFile would have said already installed), with the bytes just checked.
            await this.store.writePair(paths, candidate.certificatePem, candidate.keyPem);
            await this.store.writeRecord({
                state: 'written',
                by: 'installer',
                fingerprint: candidate.summary.sha256,
                serial: candidate.summary.serial,
                ...paths,
                previous: named,
                at: this.clock().toISOString(),
            });
        } catch (error) {
            if (!samePair(paths, named)) await this.store.removePair(paths).catch(() => undefined);
            if (error instanceof CertificateRefusal) throw error;
            throw new CertificateRefusal('storage');
        }
        // An older staged or written pair that this record replaced is deleted now.
        await this.prune();
        return result;
    }

    // The installer's Configure step, after the files are copied: a `written` pair becomes the
    // one config.json names (`committed`), or waits for Gateway Setup (`staged`).
    async commit(): Promise<'committed' | 'staged' | 'nothing'> {
        const record = await this.store.readRecord();
        if (!record || record.state !== 'written') return 'nothing';
        try {
            const config = await this.store.readConfig();
            if (!config) {
                await this.store.writeRecord({ ...record, state: 'staged', previous: null });
                return 'staged';
            }
            const previous = CertificateStore.httpsOf(config);
            await this.store.writeConfigHttps({
                port: previous?.port ?? DEFAULT_HTTPS_PORT,
                cert_path: record.cert_path,
                key_path: record.key_path,
            });
            // A power cut here leaves `written` with config.json naming the pair: recover()
            // treats that as committed.
            await this.store.writeRecord({ ...record, state: 'committed', previous });
            return 'committed';
        } catch {
            throw new CertificateRefusal('storage');
        }
    }

    // The pair waiting for Gateway Setup's Activate, when there is no config.json yet.
    async stagedPair(): Promise<InstallRecord | null> {
        const record = await this.store.readRecord();
        if (record?.state !== 'staged') return null;
        if (await this.store.readConfig().catch(() => true)) return null;
        return record;
    }

    // Gateway Setup's Activate wrote config.json naming the staged pair.
    async markActivated(): Promise<InstallRecord | null> {
        const record = await this.store.readRecord();
        if (!record || record.state !== 'staged') return null;
        const next: InstallRecord = { ...record, state: 'committed', by: 'setup', previous: null };
        await this.store.writeRecord(next);
        return next;
    }

    // At launcher start, before the gateway starts. 'verify' when config.json names an
    // in-progress pair (the commit happened, whatever the record says): the launcher must start
    // the gateway and verify it. Otherwise an unfinished install is closed as `interrupted`.
    async recover(): Promise<'verify' | 'none'> {
        const record = await this.store.readRecord();
        if (!record || !IN_PROGRESS.includes(record.state)) return 'none';
        let config: Record<string, unknown> | null;
        try {
            config = await this.store.readConfig();
        } catch {
            return 'none';
        }
        if (config && samePair(CertificateStore.httpsOf(config), record)) {
            if (record.state !== 'committed')
                await this.store.writeRecord({ ...record, state: 'committed' });
            return 'verify';
        }
        if (!config && record.state === 'staged') return 'none';
        await this.store.writeRecord({
            ...record,
            state: 'rolled_back',
            error_code: 'interrupted',
            at: this.clock().toISOString(),
        });
        await this.prune();
        return 'none';
    }

    // The committed certificate was served. The previous pair is deleted.
    async markDone(): Promise<InstallRecord | null> {
        const record = await this.store.readRecord();
        if (!record) return null;
        const done: InstallRecord = { ...record, state: 'done', at: this.clock().toISOString() };
        await this.store.writeRecord(done);
        await this.prune();
        return done;
    }

    // The committed certificate was not served: config.json gets its previous https block back
    // (or none), the record says why, and the new pair is deleted. Returns the restored block.
    // A repair writes the pair config.json already names, so its previous block is the same
    // pair that was just not served: then there is nothing working to go back to, and the
    // gateway goes back to HTTP only.
    async rollBack(reason: NotServedReason): Promise<HttpsBlock | null> {
        const record = await this.store.readRecord();
        const previous =
            record?.previous && !samePair(record.previous, record) ? record.previous : null;
        await this.store.writeConfigHttps(previous);
        if (record)
            await this.store.writeRecord({
                ...record,
                state: 'rolled_back',
                error_code: 'not_served',
                reason,
                at: this.clock().toISOString(),
            });
        await this.prune();
        return previous;
    }

    // Last resort when the gateway does not start even with its previous certificate.
    async removeHttps(): Promise<void> {
        await this.store.writeConfigHttps(null);
    }

    // Keeps the pair config.json names and, while an install is in progress, its new and
    // previous pairs. Everything else in tls\ goes.
    async prune(): Promise<string[]> {
        const keep: string[] = [];
        const add = (pair: HttpsPaths | null | undefined) => {
            if (pair) keep.push(pair.cert_path, pair.key_path);
        };
        let config: Record<string, unknown> | null;
        try {
            config = await this.store.readConfig();
        } catch {
            return []; // never delete when what config.json names is unknown
        }
        add(CertificateStore.httpsOf(config));
        const record = await this.store.readRecord();
        if (record && IN_PROGRESS.includes(record.state)) {
            add(record);
            add(record.previous);
        }
        return this.store.prune(keep);
    }
}
