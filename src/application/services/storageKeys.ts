// Where files live under storage_root. Keys are relative, never absolute paths.

// The accession becomes a directory name, so anything that could climb out of the
// storage root or is invalid on NTFS is replaced.
export function accessionFolder(accession: string): string {
    return accession.replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
}

export function captureFileKey(accession: string, captureId: string): string {
    return `${accessionFolder(accession)}/${captureId}.dcm`;
}

// A screening report's files sit beside its screening's photographs. The names come from
// the screening ID (letters, digits and hyphens only), not from a random ID: building
// the report again after a power cut overwrites the same files instead of leaving
// orphans that hold patient data.
//   result: the report result the phone sent, kept only until the PDF is built
//   pdf:    the rendered report
//   dicom:  the PDF wrapped as an Encapsulated PDF object, for the PACS
export function reportFileKeys(
    accession: string,
    screeningId: string,
): { result: string; pdf: string; dicom: string } {
    const base = `${accessionFolder(accession)}/${screeningId}.report`;
    return { result: `${base}.json`, pdf: `${base}.pdf`, dicom: `${base}.dcm` };
}

// The PDF that belongs to a report's DICOM file.
export function reportPdfKeyOf(dicomKey: string): string {
    return dicomKey.replace(/\.dcm$/, '.pdf');
}
