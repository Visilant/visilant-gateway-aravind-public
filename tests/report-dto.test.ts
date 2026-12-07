import { readFileSync } from 'fs';
import path from 'path';
import { ScreeningReportDto } from '../src/application/dto/report.dto';
import { reportContentHash } from '../src/domain/report';
import { validateDto } from '../src/presentation/validation';
import { sampleReport } from './report-fixtures';

type Plain = Record<string, any>;

function check(plain: unknown): ScreeningReportDto {
    return validateDto(ScreeningReportDto, plain);
}

// The failing property paths, as the error handler reports them.
function failures(plain: unknown): string[] {
    try {
        check(plain);
    } catch (err) {
        const paths: string[] = [];
        const walk = (errors: Plain[], prefix: string) =>
            errors.forEach(error => {
                const key = prefix ? `${prefix}.${error.property}` : error.property;
                if (error.constraints) paths.push(key);
                walk(error.children ?? [], key);
            });
        walk((err as Plain).errors ?? [], '');
        return paths;
    }
    return [];
}

function changed(change: (report: Plain) => void): Plain {
    const report = sampleReport() as Plain;
    change(report);
    return report;
}

describe('ScreeningReportDto', () => {
    it('accepts the documented example', () => {
        const dto = check(sampleReport());
        expect(dto).toBeInstanceOf(ScreeningReportDto);
        expect(dto.eyes.OS.findings[2].text).toBe('Immature cataract');
    });

    // The app is built from docs/report.md, so its example must be a valid report and
    // the same one these tests and the sample PDF use.
    it('accepts the example in docs/report.md, which is the test fixture', () => {
        const page = readFileSync(path.join(__dirname, '..', 'docs', 'report.md'), 'utf8');
        const example = JSON.parse(
            /### Full example\s+```json\r?\n([\s\S]*?)\r?\n```/.exec(page)![1],
        );
        expect(example).toEqual(sampleReport());
        expect(failures(example)).toEqual([]);
        const status = JSON.parse(
            /## Report status[\s\S]*?```json\r?\n([\s\S]*?)\r?\n```/.exec(page)![1],
        );
        expect(Object.keys(status)).toEqual([
            'state',
            'reason',
            'schema_version',
            'config_version',
            'level',
            'rule_id',
            'primary_eye',
            'received_at',
            'filed_at',
            'gateway_capture_id',
        ]);
    });

    it('rejects an unknown key at every level', () => {
        expect(
            failures(
                changed(r => {
                    r.sharpness = 1;
                }),
            ),
        ).toEqual(['sharpness']);
        expect(
            failures(
                changed(r => {
                    r.patient.sex = 'F';
                }),
            ),
        ).toEqual(['patient.sex']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OU = r.eyes.OD;
                }),
            ),
        ).toEqual(['eyes.OU']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.image = 'data:';
                }),
            ),
        ).toEqual(['eyes.OD.image']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OS.findings[0].confidence = 0.96;
                }),
            ),
        ).toEqual(['eyes.OS.findings.0.confidence']);
    });

    it('accepts only schema_version 1', () => {
        for (const version of [0, 2, '1', undefined]) {
            expect(
                failures(
                    changed(r => {
                        r.schema_version = version;
                    }),
                ),
            ).toEqual(['schema_version']);
        }
    });

    it('needs a whole-number config_version', () => {
        for (const version of [0, 1.5, '1', undefined]) {
            expect(
                failures(
                    changed(r => {
                        r.config_version = version;
                    }),
                ),
            ).toEqual(['config_version']);
        }
        expect(
            failures(
                changed(r => {
                    r.config_version = 7;
                }),
            ),
        ).toEqual([]);
    });

    it.each([
        '2026-12-01',
        '2026-12-01T09:31:07Z',
        '2026-12-01T09:31:07.000+05:30',
        '2026-13-01T09:31:07.000Z',
        1796117467000,
        undefined,
    ])('rejects generated_at %p', value => {
        expect(
            failures(
                changed(r => {
                    r.generated_at = value;
                }),
            ),
        ).toEqual(['generated_at']);
    });

    it.each([
        'patient',
        'eyes',
        'primary_eye',
        'level',
        'rule_id',
        'referral',
        'explanation',
        'disclaimer',
        'generated_at',
        'config_version',
        'schema_version',
    ])('requires %s', key => {
        expect(
            failures(
                changed(r => {
                    delete r[key];
                }),
            ),
        ).toEqual([key]);
    });

    it('requires both eyes, each with its capture and its three texts', () => {
        expect(
            failures(
                changed(r => {
                    delete r.eyes.OS;
                }),
            ),
        ).toEqual(['eyes.OS']);
        for (const key of ['capture_id', 'va', 'bcva', 'quality', 'findings']) {
            expect(
                failures(
                    changed(r => {
                        delete r.eyes.OD[key];
                    }),
                ),
            ).toEqual([`eyes.OD.${key}`]);
        }
        for (const key of ['id', 'name', 'age', 'exam_date']) {
            expect(
                failures(
                    changed(r => {
                        delete r.patient[key];
                    }),
                ),
            ).toEqual([`patient.${key}`]);
        }
    });

    it('takes one line of printable text for every printed field', () => {
        const fields: Array<[string, (r: Plain, v: unknown) => void]> = [
            [
                'patient.name',
                (r, v) => {
                    r.patient.name = v;
                },
            ],
            [
                'eyes.OD.va',
                (r, v) => {
                    r.eyes.OD.va = v;
                },
            ],
            [
                'eyes.OS.findings.1.text',
                (r, v) => {
                    r.eyes.OS.findings[1].text = v;
                },
            ],
            [
                'referral',
                (r, v) => {
                    r.referral = v;
                },
            ],
            [
                'explanation',
                (r, v) => {
                    r.explanation = v;
                },
            ],
            [
                'disclaimer',
                (r, v) => {
                    r.disclaimer = v;
                },
            ],
        ];
        for (const [path, set] of fields) {
            for (const bad of [
                '',
                '   ',
                ' leading',
                'trailing ',
                'two\nlines',
                'tab\there',
                'bell\u0007',
                'separator\u2028x',
                42,
                null,
            ]) {
                expect(failures(changed(r => set(r, bad)))).toEqual([path]);
            }
        }
        // Text outside ASCII is fine: it is a name, or the "≤" of the guideline sentence.
        expect(
            failures(
                changed(r => {
                    r.patient.name = 'Müller Ångström';
                    r.explanation = 'BCVA ≤6/12';
                }),
            ),
        ).toEqual([]);
    });

    it('bounds every printed field, so the page stays one page', () => {
        expect(
            failures(
                changed(r => {
                    r.patient.id = 'X'.repeat(65);
                }),
            ),
        ).toEqual(['patient.id']);
        expect(
            failures(
                changed(r => {
                    r.patient.name = 'X'.repeat(129);
                }),
            ),
        ).toEqual(['patient.name']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.bcva = 'X'.repeat(33);
                }),
            ),
        ).toEqual(['eyes.OD.bcva']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[0].text = 'X'.repeat(65);
                }),
            ),
        ).toEqual(['eyes.OD.findings.0.text']);
        expect(
            failures(
                changed(r => {
                    r.referral = 'X'.repeat(201);
                }),
            ),
        ).toEqual(['referral']);
        expect(
            failures(
                changed(r => {
                    r.explanation = 'X'.repeat(1001);
                }),
            ),
        ).toEqual(['explanation']);
        expect(
            failures(
                changed(r => {
                    r.disclaimer = 'X'.repeat(601);
                }),
            ),
        ).toEqual(['disclaimer']);
        expect(
            failures(
                changed(r => {
                    r.explanation = 'X'.repeat(1000);
                    r.disclaimer = 'X'.repeat(600);
                    r.referral = 'X'.repeat(200);
                }),
            ),
        ).toEqual([]);
    });

    it('takes the three classifiers once each, in the same order for both eyes', () => {
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings.pop();
                }),
            ),
        ).toContain('eyes.OD.findings');
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings.push(r.eyes.OD.findings[0]);
                }),
            ),
        ).toContain('eyes.OD.findings');
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[1] = { ...r.eyes.OD.findings[0] };
                }),
            ),
        ).toContain('eyes.OD.findings');
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[0].module = 'retina';
                }),
            ),
        ).toContain('eyes.OD.findings.0.module');
        expect(
            failures(
                changed(r => {
                    r.eyes.OS.findings.reverse();
                }),
            ),
        ).toEqual(['eyes']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OS.findings[2].heading = 'Cataract';
                }),
            ),
        ).toEqual(['eyes']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings = 'none';
                }),
            ),
        ).toContain('eyes.OD.findings');
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings = [1, 2, 3];
                }),
            ),
        ).toContain('eyes.OD.findings');
    });

    it('needs a different photograph for each eye', () => {
        expect(
            failures(
                changed(r => {
                    r.eyes.OS.capture_id = r.eyes.OD.capture_id;
                }),
            ),
        ).toEqual(['eyes']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OS.capture_id = '../etc';
                }),
            ),
        ).toEqual(['eyes.OS.capture_id']);
    });

    it.each(['98', '97.6', '100', '0', '5.0'])('accepts confidence_text %s', value => {
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[0].confidence_text = value;
                }),
            ),
        ).toEqual([]);
    });

    it.each(['98%', '101', '97.65', '-1', '', 'high', 98])('rejects confidence_text %p', value => {
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[0].confidence_text = value;
                }),
            ),
        ).toEqual(['eyes.OD.findings.0.confidence_text']);
    });

    it('takes machine identifiers for label, level and rule_id, and a known eye', () => {
        expect(
            failures(
                changed(r => {
                    r.level = 'Prompt referral';
                }),
            ),
        ).toEqual(['level']);
        expect(
            failures(
                changed(r => {
                    r.rule_id = '';
                }),
            ),
        ).toEqual(['rule_id']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[2].label = 'Mature cataract';
                }),
            ),
        ).toEqual(['eyes.OD.findings.2.label']);
        expect(
            failures(
                changed(r => {
                    r.eyes.OD.findings[2].flagged = 'yes';
                }),
            ),
        ).toEqual(['eyes.OD.findings.2.flagged']);
        expect(
            failures(
                changed(r => {
                    r.primary_eye = 'R';
                }),
            ),
        ).toEqual(['primary_eye']);
        expect(
            failures(
                changed(r => {
                    r.level = 'a_new_level';
                    r.rule_id = 'a_new_rule';
                }),
            ),
        ).toEqual([]);
    });

    // A failing field here is a patient name: the error must not carry it.
    it('never repeats a rejected value in the validation error', () => {
        const canary = 'CANARY\nPATIENT NAME';
        try {
            check(
                changed(r => {
                    r.patient.name = canary;
                    r.patient.id = `${canary}-ID`;
                }),
            );
            throw new Error('expected a validation failure');
        } catch (err) {
            expect(JSON.stringify((err as Plain).errors)).not.toContain('CANARY');
            expect((err as Error).message).not.toContain('CANARY');
        }
    });

    it('rejects a body that is not an object', () => {
        for (const body of [null, 'report', [sampleReport()]])
            expect(() => check(body)).toThrow('request body must be a JSON object');
    });
});

describe('reportContentHash', () => {
    it('is the same for the same result whatever the key order', () => {
        const report = sampleReport();
        const reordered = Object.fromEntries(Object.entries(report).reverse());
        expect(Object.keys(reordered)[0]).toBe('disclaimer');
        expect(reportContentHash(reordered as never)).toBe(reportContentHash(report));
        expect(reportContentHash(report)).toMatch(/^[a-f0-9]{64}$/);
    });

    it('changes with any printed result', () => {
        const base = reportContentHash(sampleReport());
        const changes: Array<(r: Plain) => void> = [
            r => {
                r.referral = 'Routine follow-up; no referral needed';
            },
            r => {
                r.eyes.OS.findings[2].confidence_text = '90';
            },
            r => {
                r.eyes.OD.capture_id = 'another-capture';
            },
            r => {
                r.config_version = 2;
            },
        ];
        for (const change of changes)
            expect(reportContentHash(changed(change) as never)).not.toBe(base);
    });

    // The hash is stored in SQLite. Nothing derived from patient identity goes there.
    it('does not depend on the patient block', () => {
        const other = changed(r => {
            r.patient = { id: 'OTHER-ID', name: 'OTHER NAME', age: '40', exam_date: '2 Dec 2026' };
        });
        expect(reportContentHash(other as never)).toBe(reportContentHash(sampleReport()));
    });
});
