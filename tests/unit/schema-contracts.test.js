import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { BEHAVIOR_CATEGORIES, buildRequirementsFromSpec } from '../../src/core/requirements.js';

const schema = JSON.parse(readFileSync(new URL('../../config/requirements.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: true });
ajv.addKeyword('version');
const validate = ajv.compile(schema);

describe('requirements schema contracts', () => {
  it('F-014: validates generator output against the formal schema', () => {
    const generated = buildRequirementsFromSpec('REQ-001 and REQ-002');
    expect(validate(generated), ajv.errorsText(validate.errors)).toBe(true);
  });

  it('accepts the documented object-form ledger', () => {
    const { id, ...entry } = buildRequirementsFromSpec('REQ-001').requirements[0];
    expect(validate({ requirements: { [id]: entry } })).toBe(true);
  });

  it('keeps behavior categories aligned with the runtime whitelist', () => {
    expect(schema.definitions.behavior.properties.category.enum).toEqual(BEHAVIOR_CATEGORIES);
  });

  it.each(['strategy', 'inputs', 'expected'])('rejects a test plan missing %s', field => {
    const generated = buildRequirementsFromSpec('REQ-001');
    delete generated.requirements[0].behaviors[0].test_plan[field];
    expect(validate(generated)).toBe(false);
  });

  it.each(['inputs', 'expected'])('rejects empty %s in a supplied test plan', field => {
    const generated = buildRequirementsFromSpec('REQ-001');
    generated.requirements[0].behaviors[0].test_plan[field] = [];
    expect(validate(generated)).toBe(false);
  });

  it('does not silently accept unknown behavior fields', () => {
    const generated = buildRequirementsFromSpec('REQ-001');
    generated.requirements[0].behaviors[0].test_paln = {};
    expect(validate(generated)).toBe(false);
  });

  it.each(['applicable', 'not-applicable', 'requires-clarification'])('accepts applicability %s', applicability => {
    const generated = buildRequirementsFromSpec('REQ-001');
    generated.requirements[0].behaviors[0].applicability = applicability;
    expect(validate(generated)).toBe(true);
  });
});
