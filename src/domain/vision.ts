// Visual acuity read from the modality worklist: which tags carry it (`mwl.vision`, or the
// operator's saved override) and how a received value becomes one the app's report engine
// accepts. See docs/worklist.md#vision-fields. Pure functions: no I/O, no logging.

export const VISION_FIELDS = ['va_od', 'va_os', 'bcva_od', 'bcva_os'] as const;
export type VisionField = (typeof VISION_FIELDS)[number];

export const VISION_KEYS = [...VISION_FIELDS, 'text_tag', 'pattern'] as const;
export type VisionKey = (typeof VISION_KEYS)[number];

// Either separate tags (any of the four fields) or one text tag with a pattern whose
// named groups are the four fields. Absent keys are not mapped.
export type VisionMapping = Partial<Record<VisionKey, string>>;

// GGGG,EEEE at the top level of the dataset, or 0040,0100[0].GGGG,EEEE inside the
// Scheduled Procedure Step (findscu's own path notation).
export const VISION_TAG = /^(?:0040,0100\[0\]\.)?[0-9A-Fa-f]{4},[0-9A-Fa-f]{4}$/;
export const VISION_TAG_MAX = 22;
export const VISION_PATTERN_MAX = 512;
// Only this much of a packed text value is searched, so a pathological value cannot stall a query.
export const VISION_TEXT_MAX = 1024;

const STEP_PREFIX = '0040,0100[0].';
const TAG_HELP =
    'a DICOM tag written GGGG,EEEE, or 0040,0100[0].GGGG,EEEE for a tag inside the scheduled step';

export interface VisionTag {
    // 8 upper-case hex digits, the DICOM JSON key.
    tag: string;
    inStep: boolean;
}

export function parseVisionTag(value: string): VisionTag {
    const inStep = value.startsWith(STEP_PREFIX);
    const bare = (inStep ? value.slice(STEP_PREFIX.length) : value).replace(',', '');
    return { tag: bare.toUpperCase(), inStep };
}

function tagProblem(key: string, value: unknown): string | null {
    if (typeof value !== 'string' || !VISION_TAG.test(value)) return `${key} must be ${TAG_HELP}`;
    const { tag } = parseVisionTag(value);
    const group = tag.slice(0, 4);
    if (group === '0000' || group === '0002' || group === 'FFFE' || tag === '00400100')
        return `${key} cannot be a command, file meta, item or sequence tag`;
    return null;
}

// The named groups in a pattern, from its source. Lookbehinds ((?<= and (?<!) do not match.
export function patternGroups(pattern: string): string[] {
    return [...pattern.matchAll(/\(\?<([A-Za-z_$][\w$]*)>/g)].map(match => match[1]);
}

export function compileVisionPattern(pattern: string): RegExp {
    // Case-insensitive: labels such as "RE" and "re" both match.
    return new RegExp(pattern, 'i');
}

// Why a mapping cannot be used, or null. `allowEmpty` is for the dashboard, where an empty
// mapping is how an operator turns the config file's mapping off.
export function visionMappingProblem(mapping: unknown, allowEmpty = false): string | null {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))
        return 'vision must be an object';
    const value = mapping as Record<string, unknown>;
    const unknownKey = Object.keys(value).find(
        key => !(VISION_KEYS as readonly string[]).includes(key),
    );
    if (unknownKey) return `vision has an unknown key, ${unknownKey}`;
    const set = VISION_KEYS.filter(key => value[key] !== undefined);
    if (!set.length)
        return allowEmpty
            ? null
            : 'vision is empty. Set va_od, va_os, bcva_od or bcva_os, or text_tag with pattern, or remove vision';
    const separate = VISION_FIELDS.filter(key => value[key] !== undefined);
    const packed = value.text_tag !== undefined || value.pattern !== undefined;
    if (separate.length && packed)
        return 'vision uses either separate tags (va_od, va_os, bcva_od, bcva_os) or text_tag with pattern, not both';
    for (const key of separate) {
        const problem = tagProblem(key, value[key]);
        if (problem) return problem;
    }
    if (!packed) return null;
    if (value.text_tag === undefined) return 'text_tag is required with pattern';
    if (value.pattern === undefined) return 'pattern is required with text_tag';
    const problem = tagProblem('text_tag', value.text_tag);
    if (problem) return problem;
    if (
        typeof value.pattern !== 'string' ||
        !value.pattern ||
        value.pattern.length > VISION_PATTERN_MAX
    )
        return `pattern must be 1 to ${VISION_PATTERN_MAX} characters`;
    try {
        compileVisionPattern(value.pattern);
    } catch {
        return 'pattern is not a valid regular expression';
    }
    const groups = patternGroups(value.pattern);
    const stray = groups.find(name => !(VISION_FIELDS as readonly string[]).includes(name));
    if (stray)
        return `pattern has a named group ${stray}; use only va_od, va_os, bcva_od and bcva_os`;
    if (!groups.length)
        return 'pattern needs at least one named group: (?<va_od>…), (?<va_os>…), (?<bcva_od>…) or (?<bcva_os>…)';
    return null;
}

// The fields a (valid) mapping fills.
export function mappedVisionFields(mapping?: VisionMapping | null): VisionField[] {
    if (!mapping) return [];
    if (mapping.text_tag && mapping.pattern) {
        const groups = patternGroups(mapping.pattern);
        return VISION_FIELDS.filter(field => groups.includes(field));
    }
    return VISION_FIELDS.filter(field => !!mapping[field]);
}

// The tags a mapping reads, for the C-FIND return keys.
export function visionTags(mapping?: VisionMapping | null): VisionTag[] {
    if (!mapping) return [];
    const values = mapping.text_tag
        ? [mapping.text_tag]
        : VISION_FIELDS.map(field => mapping[field]).filter((tag): tag is string => !!tag);
    const seen = new Set<string>();
    return values.map(parseVisionTag).filter(({ tag, inStep }) => {
        const key = `${inStep}:${tag}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

// Why a mapped value is left out. Missing: not_sent, placeholder, pattern_no_match.
// Unrecognised: near_vision, unrecognised.
export const VISION_CLASSES = [
    'not_sent',
    'placeholder',
    'pattern_no_match',
    'near_vision',
    'unrecognised',
] as const;
export type VisionClass = (typeof VISION_CLASSES)[number];
export const VISION_MISSING_CLASSES: readonly VisionClass[] = [
    'not_sent',
    'placeholder',
    'pattern_no_match',
];

export type VisionReading = { value: string } | { missing: VisionClass };

const SNELLEN = /^6\/(5|6|9|12|18|24|36|60)P?$/;
const FINGER_DISTANCE = /^[1-5]\/60P?$/;
const COUNTING_FINGERS =
    /^CF(?:CF)?(?: ?@? ?\d+(?:\.\d+)? ?(?:M|MT|MTR|MTRS|METRE|METRES|METER|METERS|FT|FEET)?)?$/;
const PERCEPTION_OF_LIGHT = /^(?:(?:LP|PL|PR)\+?|LP\+? WITH PR\+?)$/;
const PLACEHOLDERS = new Set(['FIXING&FOLLOWING', 'F&F', '-', 'NA', 'N/A']);

// Turns a received value into one the app accepts, or says why it was left out. Nothing
// is guessed: anything not listed here is unrecognised.
export function normaliseVision(raw: string | null | undefined): VisionReading {
    const value = (raw ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (!value) return { missing: 'not_sent' };
    if (SNELLEN.test(value) || FINGER_DISTANCE.test(value)) return { value };
    if (value === 'HM') return { value: 'HM' };
    if (COUNTING_FINGERS.test(value)) return { value: 'CF' };
    if (PERCEPTION_OF_LIGHT.test(value)) return { value: 'PL' };
    if (value === 'NLP' || value === 'NPL') return { value: 'NPL' };
    if (PLACEHOLDERS.has(value.replace(/ ?& ?/g, '&'))) return { missing: 'placeholder' };
    if (/^N\d+/.test(value)) return { missing: 'near_vision' };
    return { missing: 'unrecognised' };
}
