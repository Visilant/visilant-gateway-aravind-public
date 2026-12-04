// Why a certificate was refused, and the one sentence the installer and Gateway Setup show for it.
// Sentences never contain the password, file bytes, key material, a path or a library's message.
// The installer's copy of this table is printed from here at build time (certificate-tool
// --sentences), so both have one source.

export const CERTIFICATE_SENTENCES = {
    file_missing:
        'The certificate file was not found. Choose the .p12 file Visilant sent for this gateway.',
    file_size:
        'This is not the certificate file Visilant sent (it is empty or too large). Choose the .p12 file Visilant sent for this gateway.',
    file_changed: 'The certificate file changed after it was checked. Run the installer again.',
    password_missing: 'Type the certificate password Visilant sent separately.',
    not_a_certificate_file:
        'This is not a certificate file. Choose the .p12 file Visilant sent for this gateway.',
    wrong_password:
        'The password does not open this file. Check the password Visilant sent with this file; it is not a Windows or gateway password.',
    contents:
        'This file must hold one certificate and its private key. Ask Visilant for a new certificate file.',
    key_type:
        "This certificate's key type is not supported. Ask Visilant to make it again with OpenSSL 3.",
    wrong_root:
        "This is not a Visilant gateway certificate. Phones would refuse it. Ask Visilant for this gateway's certificate.",
    wrong_name:
        'This certificate is not for gateway.visilant. Ask Visilant for a gateway certificate.',
    not_a_server_certificate:
        'This certificate cannot be used by a server. Ask Visilant for a gateway certificate.',
    not_valid_now:
        "This certificate is not valid today. Check the computer's date and time, then ask Visilant.",
    key_mismatch:
        'The key and certificate in this file do not belong together. Ask Visilant for a new certificate file.',
    root_missing:
        "The gateway's copy of the Visilant root is missing or changed. Run the gateway installer again.",
    storage:
        'The certificate could not be saved in the data folder. Nothing was changed. Check free space and permissions.',
    not_served:
        'The gateway did not start with the new certificate ({reason}), so the previous settings are back and the gateway is running. Send the support report to Visilant.',
} as const;

export type CertificateCode = keyof typeof CERTIFICATE_SENTENCES;

// Why an installed pair cannot be used (the installer's "Secure connection" page). Codes from
// the checks that are not listed here read "it is not a valid gateway certificate".
export type InstalledCode = 'cert_missing' | 'key_missing' | 'unreadable';
export type RefusalCode = CertificateCode | InstalledCode;

export const INSTALLED_REASONS: Partial<Record<RefusalCode, string>> = {
    cert_missing: 'the certificate file is missing',
    key_missing: 'the key file is missing',
    unreadable: 'its files cannot be read',
    key_mismatch: 'the key and the certificate do not belong together',
    wrong_root: 'it was not issued by Visilant',
    not_valid_now: "it is not valid today (check the computer's date and time)",
};
export const INSTALLED_REASON_OTHER = 'it is not a valid gateway certificate';

export function installedReason(code: RefusalCode): string {
    return INSTALLED_REASONS[code] ?? INSTALLED_REASON_OTHER;
}

// Fixed phrases for not_served's {reason}.
export const NOT_SERVED_REASONS = {
    port_in_use: 'the HTTPS port is used by another program',
    stopped: 'the gateway stopped while starting',
    timeout: 'the gateway did not answer within 2 minutes',
    other_certificate: 'a different certificate was served',
} as const;
export type NotServedReason = keyof typeof NOT_SERVED_REASONS;

// A refusal with its code. Deliberately has no `code` property: safeErrorDetail treats any error
// with one as a library error that may quote input. The message is always the fixed sentence.
export class CertificateRefusal extends Error {
    constructor(readonly refusal: RefusalCode) {
        super(
            refusal in CERTIFICATE_SENTENCES
                ? CERTIFICATE_SENTENCES[refusal as CertificateCode]
                : `The installed certificate can't be used: ${installedReason(refusal)}.`,
        );
        this.name = 'CertificateRefusal';
    }
}

export function notServedSentence(reason: NotServedReason): string {
    return CERTIFICATE_SENTENCES.not_served.replace('{reason}', NOT_SERVED_REASONS[reason]);
}
