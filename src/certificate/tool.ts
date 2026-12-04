// certificate-tool: the gateway's certificate code as a command for the Windows installer. The
// installer runs it with the bundled node.exe; it is built into one file, certificate-tool.cjs,
// with the Visilant root inside it.
//
//   certificate-tool inspect [--data <folder>]
//       Which certificate is installed. Line 1: "valid<TAB><serial><TAB><issuer><TAB><date>",
//       "none" or "invalid<TAB><code>"; line 2: "configured" or "not-configured".
//   certificate-tool check <file> [--data <folder>]
//   certificate-tool stage <file> --sha256 <hex> [--data <folder>]
//       One line: "OK <serial> <certificate sha256> <file sha256>", "INSTALLED <same>" (this
//       certificate is already installed; nothing written) or "ERROR <code>".
//       stage also writes the pair and tls\install.json (state written).
//   certificate-tool commit [--data <folder>]
//       One line: "committed", "staged" or "nothing", or "ERROR <code>".
//   certificate-tool sentences
//       The error sentences as an Inno Setup [Code] include.
//
// The password is read only from the environment variable INSIGHT_GATEWAY_CERT_PASSWORD, never
// from the command line. It is never printed. Exit code 0 pass, 1 refused, 2 the tool failed.
import { promises as fs } from 'fs';
import path from 'path';
import type { X509Certificate } from 'crypto';
import { CertificateCheck, MAX_FILE_BYTES } from './CertificateCheck';
import { CertificateInstaller } from './CertificateInstaller';
import { AclCheck, CertificateStore } from './CertificateStore';
import {
    CERTIFICATE_SENTENCES,
    CertificateRefusal,
    INSTALLED_REASONS,
    INSTALLED_REASON_OTHER,
    NOT_SERVED_REASONS,
} from './codes';
import { loadVisilantRoot } from './root';

export const PASSWORD_VARIABLE = 'INSIGHT_GATEWAY_CERT_PASSWORD';

export interface ToolContext {
    argv: string[];
    env: NodeJS.ProcessEnv;
    out: (line: string) => void;
    err: (line: string) => void;
    root?: () => X509Certificate; // tests inject a test root; the built tool has none
    acl?: AclCheck;
    now?: () => Date;
}

export function defaultDataDirectory(env: NodeJS.ProcessEnv): string {
    return path.resolve(
        env.GATEWAY_SETUP_DIR ??
            (process.platform === 'win32'
                ? path.join(env.ProgramData ?? 'C:\\ProgramData', 'Visilant')
                : 'data/setup'),
    );
}

function pascal(text: string): string {
    return `'${text.replace(/'/g, "''")}'`;
}

export function innoSentences(): string {
    const lines = [
        "// Made by certificate-tool sentences from the gateway's certificate code. Do not edit.",
        'function CertificateSentence(const Code: String): String;',
        'begin',
        "  Result := 'The installer could not check the certificate. See the install log in C:\\ProgramData\\Visilant\\logs.';",
    ];
    for (const [code, sentence] of Object.entries(CERTIFICATE_SENTENCES))
        lines.push(`  if Code = ${pascal(code)} then Result := ${pascal(sentence)};`);
    lines.push('end;', '', 'function InstalledReason(const Code: String): String;', 'begin');
    lines.push(`  Result := ${pascal(INSTALLED_REASON_OTHER)};`);
    for (const [code, reason] of Object.entries(INSTALLED_REASONS))
        lines.push(`  if Code = ${pascal(code)} then Result := ${pascal(reason ?? '')};`);
    lines.push('end;', '', 'function NotServedReason(const Code: String): String;', 'begin');
    lines.push(`  Result := ${pascal(NOT_SERVED_REASONS.stopped)};`);
    for (const [code, reason] of Object.entries(NOT_SERVED_REASONS))
        lines.push(`  if Code = ${pascal(code)} then Result := ${pascal(reason)};`);
    lines.push('end;');
    return lines.join('\r\n') + '\r\n';
}

class UsageError extends Error {}

function parse(argv: string[]): { mode: string; file?: string; data?: string; sha256?: string } {
    const [mode, ...rest] = argv;
    const result: { mode: string; file?: string; data?: string; sha256?: string } = {
        mode: mode ?? '',
    };
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (/^(--?|\/)(p|pw|pass|password)(=|$)/i.test(arg))
            throw new UsageError(
                `The certificate password is read only from ${PASSWORD_VARIABLE}; never put it on the command line.`,
            );
        if (arg === '--data') result.data = rest[++i];
        else if (arg === '--sha256') result.sha256 = rest[++i];
        else if (!arg.startsWith('-') && result.file === undefined) result.file = arg;
        else throw new UsageError(`Unknown argument ${JSON.stringify(arg.slice(0, 40))}.`);
    }
    return result;
}

async function readCertificateFile(file: string | undefined): Promise<Buffer> {
    if (!file) throw new UsageError('Name the certificate file.');
    let stat;
    try {
        stat = await fs.stat(file);
    } catch {
        throw new CertificateRefusal('file_missing');
    }
    if (!stat.isFile()) throw new CertificateRefusal('file_missing');
    if (stat.size < 1 || stat.size > MAX_FILE_BYTES) throw new CertificateRefusal('file_size');
    try {
        // Read in place. The file is never copied anywhere.
        return await fs.readFile(file);
    } catch {
        throw new CertificateRefusal('file_missing');
    }
}

export async function runTool(context: ToolContext): Promise<number> {
    let args: ReturnType<typeof parse>;
    try {
        args = parse(context.argv);
    } catch (error) {
        context.err((error as Error).message);
        return 2;
    }
    if (args.mode === 'sentences') {
        context.out(innoSentences());
        return 0;
    }
    if (!['inspect', 'check', 'stage', 'commit'].includes(args.mode)) {
        context.err(
            'Usage: certificate-tool inspect|check <file>|stage <file> --sha256 <hex>|commit [--data <folder>]',
        );
        return 2;
    }
    let bytes: Buffer | undefined;
    try {
        const root = (context.root ?? loadVisilantRoot)();
        const store = new CertificateStore(
            args.data ? path.resolve(args.data) : defaultDataDirectory(context.env),
            context.acl,
        );
        const installer = new CertificateInstaller(
            store,
            new CertificateCheck(root, context.now),
            context.now,
        );
        if (args.mode === 'inspect') {
            const { certificate, configured } = await installer.inspect();
            if (certificate.state === 'valid') {
                const { serial, issuer } = certificate.summary;
                context.out(
                    [
                        'valid',
                        serial,
                        issuer.replace(/\s+/g, ' '),
                        certificate.installed_at.slice(0, 10),
                    ].join('\t'),
                );
            } else if (certificate.state === 'invalid') context.out(`invalid\t${certificate.code}`);
            else context.out('none');
            context.out(configured ? 'configured' : 'not-configured');
            return 0;
        }
        if (args.mode === 'commit') {
            context.out(await installer.commit());
            return 0;
        }
        const password = context.env[PASSWORD_VARIABLE] ?? '';
        if (args.mode === 'stage' && !/^[0-9a-f]{64}$/i.test(args.sha256 ?? '')) {
            context.err('stage needs --sha256 with the file hash the check printed.');
            return 2;
        }
        bytes = await readCertificateFile(args.file);
        const result =
            args.mode === 'check'
                ? await installer.checkFile(bytes, password)
                : await installer.stage(bytes, password, args.sha256!);
        const { serial, sha256 } = result.candidate.summary;
        context.out(
            `${result.alreadyInstalled ? 'INSTALLED' : 'OK'} ${serial} ${sha256} ${result.fileSha256}`,
        );
        return 0;
    } catch (error) {
        if (error instanceof CertificateRefusal) {
            context.out(`ERROR ${error.refusal}`);
            return 1;
        }
        if (error instanceof UsageError) {
            context.err(error.message);
            return 2;
        }
        // Never a library's message: it can quote the input.
        context.err(`The certificate tool failed (${(error as Error)?.name ?? 'unknown error'}).`);
        return 2;
    } finally {
        bytes?.fill(0);
    }
}

if (require.main === module) {
    void runTool({
        argv: process.argv.slice(2),
        env: process.env,
        out: line => process.stdout.write(line.endsWith('\n') ? line : line + '\n'),
        err: line => process.stderr.write(line + '\n'),
    }).then(code => {
        process.exitCode = code;
    });
}
