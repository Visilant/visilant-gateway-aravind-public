// A captured photograph is stored as <storage_root>/<accession number>/<capture id>.dcm, and
// DCMTK, ImageMagick and Node's file errors name that path. The accession number identifies a
// patient's order, so any path to a .dcm file keeps only its file name (the capture id).
//
// Every log line passes through here, so the work is linear in the line's length: a single
// regular expression with a path pattern backtracks quadratically on a long line of slashes and
// can stall the gateway for minutes.
const TOKEN = /[^\s"'`<>|,;()]+/g;
const DICOM_NAME_END = /\.dcm\b/gi;

export function redactFilePaths(text: string): string {
    if (!/\.dcm/i.test(text)) return text;
    return text.replace(TOKEN, redactToken);
}

// Within one token, each run of characters ending in ".dcm" loses everything up to its last
// slash or backslash.
function redactToken(token: string): string {
    let result = '';
    let start = 0;
    DICOM_NAME_END.lastIndex = 0;
    for (let match = DICOM_NAME_END.exec(token); match; match = DICOM_NAME_END.exec(token)) {
        const end = match.index + match[0].length;
        const segment = token.slice(start, end);
        const slash = Math.max(segment.lastIndexOf('/'), segment.lastIndexOf('\\'));
        result += slash >= 0 ? segment.slice(slash + 1) : segment;
        start = end;
    }
    return result + token.slice(start);
}
