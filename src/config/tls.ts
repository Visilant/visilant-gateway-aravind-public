// Reads the HTTPS certificate and key named in config.https and checks they belong together.
// Used by the server at startup and by the setup wizard's computer checks. Error messages name
// the file and the fix, never the file's contents.
import { readFileSync } from 'fs';
import { createSecureContext } from 'tls';
import type { HttpsConfig } from './config.schema';

export function readTlsFiles(settings: HttpsConfig): { cert: Buffer; key: Buffer } {
    const read = (file: string, what: string): Buffer => {
        try {
            return readFileSync(file);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
            throw new Error(
                `Could not read the HTTPS ${what} at ${file} (${code}). ` +
                    `Copy the gateway's certificate files there, or remove "https" from config.json to serve HTTP only.`,
            );
        }
    };
    const files = {
        cert: read(settings.cert_path, 'certificate'),
        key: read(settings.key_path, 'private key'),
    };
    try {
        createSecureContext(files);
    } catch {
        throw new Error(
            `The HTTPS certificate ${settings.cert_path} and key ${settings.key_path} are not a valid pair. ` +
                `Copy the gateway.pem and gateway.key that were made together for this gateway.`,
        );
    }
    return files;
}
