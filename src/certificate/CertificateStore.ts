// The gateway's certificate files in the data folder: the key and certificate pairs in tls\, the
// install record tls\install.json, and the https block of config.json. Data access only; what to
// write and when is decided by CertificateInstaller.
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { atomicJson, atomicWrite } from '../infrastructure/storage/atomic-json';
import { CertificateRefusal } from './codes';

export interface HttpsPaths {
    cert_path: string;
    key_path: string;
}
export interface HttpsBlock extends HttpsPaths {
    port: number;
}

export type InstallState = 'written' | 'staged' | 'committed' | 'done' | 'rolled_back';
export const IN_PROGRESS: InstallState[] = ['written', 'staged', 'committed'];

// tls\install.json. No key material, no password, no path to the .p12.
export interface InstallRecord extends HttpsPaths {
    state: InstallState;
    by: 'installer' | 'setup';
    fingerprint: string;
    serial: string;
    previous: HttpsBlock | null;
    at: string;
    error_code?: string;
    reason?: string;
}

// True when only SYSTEM and Administrators can open the file (Windows), or only its owner can
// (elsewhere, for development).
export type AclCheck = (file: string) => Promise<boolean>;

const execFileAsync = promisify(execFile);
const ALLOWED_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544']);

export const defaultAclCheck: AclCheck = async file => {
    if (process.platform !== 'win32') return ((await fs.stat(file)).mode & 0o077) === 0;
    // SIDs, not names: account names are translated on non-English Windows.
    const { stdout } = await execFileAsync(
        'powershell.exe',
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '(Get-Acl -LiteralPath $env:VISILANT_ACL_FILE).Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }',
        ],
        { env: { ...process.env, VISILANT_ACL_FILE: file }, timeout: 20000, windowsHide: true },
    );
    const sids = stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
    return sids.length > 0 && sids.every(sid => ALLOWED_SIDS.has(sid));
};

const storage = () => new CertificateRefusal('storage');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export function samePath(a: string, b: string): boolean {
    const norm = (p: string) => path.resolve(p);
    return process.platform === 'win32'
        ? norm(a).toLowerCase() === norm(b).toLowerCase()
        : norm(a) === norm(b);
}

export class CertificateStore {
    readonly tlsDirectory: string;
    readonly configPath: string;
    readonly recordPath: string;

    constructor(
        readonly dataDirectory: string,
        private readonly acl: AclCheck = defaultAclCheck,
    ) {
        this.tlsDirectory = path.join(dataDirectory, 'tls');
        this.configPath = path.join(dataDirectory, 'config.json');
        this.recordPath = path.join(this.tlsDirectory, 'install.json');
    }

    // Names carry the certificate's fingerprint, so a new pair never overwrites the pair in use.
    pairPaths(fingerprint: string): HttpsPaths {
        const base = path.join(this.tlsDirectory, `gateway-${fingerprint.slice(0, 16)}`);
        return { cert_path: `${base}.pem`, key_path: `${base}.key` };
    }

    // config.json as JSON, or null when there is none. Throws when it exists but cannot be read.
    async readConfig(): Promise<Record<string, unknown> | null> {
        let text: string;
        try {
            text = await fs.readFile(this.configPath, 'utf8');
        } catch (error) {
            if (missing(error)) return null;
            throw error;
        }
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new Error('config.json is not a JSON object.');
        return value as Record<string, unknown>;
    }

    // The https block config.json names, or null.
    static httpsOf(config: Record<string, unknown> | null): HttpsBlock | null {
        const https = config?.https as Partial<HttpsBlock> | undefined;
        if (!https || typeof https.cert_path !== 'string' || typeof https.key_path !== 'string')
            return null;
        return {
            port: typeof https.port === 'number' ? https.port : 8443,
            cert_path: https.cert_path,
            key_path: https.key_path,
        };
    }

    // Rewrites config.json with a new https block, or without one. Every other key is kept as
    // it is. The rename is the switch: the gateway reads the file only when it starts.
    async writeConfigHttps(https: HttpsBlock | null): Promise<void> {
        const config = await this.readConfig();
        if (!config) throw new Error('There is no config.json to change.');
        const next: Record<string, unknown> = { ...config };
        if (https) next.https = https;
        else delete next.https;
        await atomicJson(this.configPath, next);
    }

    async readRecord(): Promise<InstallRecord | null> {
        try {
            const value = JSON.parse(await fs.readFile(this.recordPath, 'utf8')) as InstallRecord;
            if (!value || typeof value !== 'object' || typeof value.state !== 'string') return null;
            return value;
        } catch {
            // Missing or damaged: a damaged record never stops the gateway (spec).
            return null;
        }
    }

    async writeRecord(record: InstallRecord): Promise<void> {
        await this.ensureDirectory();
        await atomicJson(this.recordPath, record);
    }

    // Writes the pair under its names. Each file goes through a new temporary file and a rename,
    // so a power cut never leaves half a file under a name and the same file can be written
    // again. Then the key's permissions are checked. Throws storage.
    async writePair(paths: HttpsPaths, certificatePem: string, keyPem: string): Promise<void> {
        await this.ensureDirectory();
        try {
            for (const [file, content] of [
                [paths.cert_path, certificatePem],
                [paths.key_path, keyPem],
            ] as const) {
                const existing = await fs.readFile(file, 'utf8').catch(() => null);
                if (existing !== content) await atomicWrite(file, content);
            }
            if (!(await this.acl(paths.key_path))) throw storage();
        } catch (error) {
            if (error instanceof CertificateRefusal) throw error;
            throw storage();
        }
    }

    async pairExists(paths: HttpsPaths): Promise<{ cert: boolean; key: boolean }> {
        const exists = (file: string) =>
            fs.stat(file).then(
                stat => stat.isFile(),
                () => false,
            );
        return { cert: await exists(paths.cert_path), key: await exists(paths.key_path) };
    }

    async readPair(paths: HttpsPaths): Promise<{ certificatePem: string; keyPem: string }> {
        return {
            certificatePem: await fs.readFile(paths.cert_path, 'utf8'),
            keyPem: await fs.readFile(paths.key_path, 'utf8'),
        };
    }

    async modifiedAt(file: string): Promise<string | null> {
        return fs.stat(file).then(
            stat => stat.mtime.toISOString(),
            () => null,
        );
    }

    // Deletes every .pem/.key directly in tls\ that is not in `keep`. tls\pending\ and other
    // folders are left alone. Returns the names deleted.
    async prune(keep: string[]): Promise<string[]> {
        let entries: string[];
        try {
            entries = await fs.readdir(this.tlsDirectory);
        } catch (error) {
            if (missing(error)) return [];
            throw error;
        }
        const deleted: string[] = [];
        for (const name of entries) {
            if (!/\.(pem|key)$/i.test(name)) continue;
            const file = path.join(this.tlsDirectory, name);
            if (keep.some(kept => samePath(kept, file))) continue;
            const stat = await fs.lstat(file).catch(() => null);
            if (!stat?.isFile()) continue;
            await fs.rm(file, { force: true });
            deleted.push(name);
        }
        return deleted;
    }

    async removePair(paths: HttpsPaths): Promise<void> {
        await fs.rm(paths.cert_path, { force: true });
        await fs.rm(paths.key_path, { force: true });
    }

    // Creates tls\ when missing. Refuses when it, or any folder above it, is a link (junction or
    // symbolic link): the files would land somewhere else.
    private async ensureDirectory(): Promise<void> {
        try {
            let current = path.resolve(this.tlsDirectory);
            for (;;) {
                const stat = await fs.lstat(current).catch(error => {
                    if (missing(error)) return null;
                    throw error;
                });
                if (stat?.isSymbolicLink()) throw storage();
                const parent = path.dirname(current);
                if (parent === current) break;
                current = parent;
            }
            await fs.mkdir(this.tlsDirectory, { recursive: true, mode: 0o700 });
        } catch (error) {
            if (error instanceof CertificateRefusal) throw error;
            throw storage();
        }
    }
}
