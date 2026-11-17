import { describe, expect, it } from 'vitest';
import {
  validateFindingsContract,
  validateReceiptContract,
} from '../../src/core/receipt-contract.js';

function legacyReceipt() {
  return { kind: 'test', stage: 'verification', created_at: '2026-10-27T00:00:00Z' };
}

describe('receipt structure boundary', () => {
  it('retains legacy receipt acceptance without asserting execution authenticity', () => {
    expect(validateReceiptContract(legacyReceipt())).toEqual([]);
  });

  it.each([undefined, null, true, 7, 'PASS', [], {}])(
    'rejects malformed receipt input %#',
    (value) => {
      expect(validateReceiptContract(value)).not.toHaveLength(0);
    }
  );

  it('keeps structured field error paths stable', () => {
    expect(validateReceiptContract({ ...legacyReceipt(), kind: 'unsupported' })).toEqual([
      'Receipt schema /kind must be equal to one of the allowed values',
    ]);
  });

  it('retains date-time format checks after CommonJS plugin type adaptation', () => {
    expect(validateReceiptContract({ ...legacyReceipt(), created_at: 'yesterday' })).toContain(
      'Receipt schema /created_at must match format "date-time"'
    );
  });

  it('requires execution fields for a version-two receipt', () => {
    const errors = validateReceiptContract({ ...legacyReceipt(), schema_version: 2 });
    expect(errors).toContain("Receipt schema / must have required property 'snapshot'");
    expect(errors).toContain("Receipt schema / must have required property 'execution'");
  });

  it('does not coerce or mutate rejected input', () => {
    const input = { ...legacyReceipt(), evidence: [{ exit_code: '0' }] };
    const before = structuredClone(input);
    expect(validateReceiptContract(input)).not.toHaveLength(0);
    expect(input).toEqual(before);
  });

  it('does not reuse errors from an earlier rejected receipt', () => {
    const first = validateReceiptContract(null);
    expect(validateReceiptContract(legacyReceipt())).toEqual([]);
    expect(first).toEqual(['Receipt schema / must be object']);
  });
});

describe('findings structure boundary', () => {
  it('accepts an empty finding set without asserting independent review', () => {
    expect(validateFindingsContract({ findings: [] })).toEqual([]);
  });

  it('accepts a resolved finding with its explicit receipt reference', () => {
    expect(
      validateFindingsContract({
        findings: [
          {
            id: 'F-001',
            kind: 'missing',
            severity: 'blocker',
            message: 'Required authorization assertion was absent.',
            status: 'resolved',
            resolution: {
              receipt_file: 'receipts/reviews/review.json',
              receipt_sha256: 'a'.repeat(64),
            },
          },
        ],
      })
    ).toEqual([]);
  });

  it.each([null, [], { findings: 'none' }, { findings: [], extra: true }])(
    'rejects malformed findings input %#',
    (value) => {
      expect(validateFindingsContract(value)).not.toHaveLength(0);
    }
  );

  it('keeps explicit resolution evidence mandatory', () => {
    const value = {
      findings: [
        { id: 'F-001', kind: 'missing', severity: 'blocker', message: 'Gap', status: 'resolved' },
      ],
    };
    expect(validateFindingsContract(value)).toContain(
      "Findings schema /findings/0 must have required property 'resolution'"
    );
  });

  it('returns an independent error list without mutating the finding set', () => {
    const input = { findings: [{ id: 'F-001' }] };
    const before = structuredClone(input);
    const errors = validateFindingsContract(input);
    expect(errors).not.toHaveLength(0);
    expect(validateFindingsContract({ findings: [] })).toEqual([]);
    expect(errors.every((message) => message.startsWith('Findings schema '))).toBe(true);
    expect(input).toEqual(before);
  });
});
