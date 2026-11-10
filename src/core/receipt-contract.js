// @ts-check
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import formatsPlugin from 'ajv-formats';

const schema = JSON.parse(
  readFileSync(new URL('../../config/receipt.schema.json', import.meta.url), 'utf8')
);
const ajv = new Ajv({ allErrors: true, strict: true });
ajv.addKeyword('version');
// The CommonJS package exposes the typed plugin on its default property.
formatsPlugin.default(ajv);
const validate = ajv.compile(schema);
const findingsSchema = JSON.parse(
  readFileSync(new URL('../../config/finding.schema.json', import.meta.url), 'utf8')
);
const validateFindings = ajv.compile(findingsSchema);

/** Validate structure only, not execution authenticity or behavior sufficiency.
 * @param {unknown} receipt @returns {string[]}
 */
export function validateReceiptContract(receipt) {
  if (validate(receipt)) return [];
  // Ajv assigns errors whenever validation returns false.
  const errors = /** @type {NonNullable<typeof validate.errors>} */ (validate.errors);
  return errors.map((error) => `Receipt schema ${error.instancePath || '/'} ${error.message}`);
}

/** @param {unknown} findings @returns {string[]} */
export function validateFindingsContract(findings) {
  if (validateFindings(findings)) return [];
  const errors = /** @type {NonNullable<typeof validateFindings.errors>} */ (
    validateFindings.errors
  );
  return errors.map((error) => `Findings schema ${error.instancePath || '/'} ${error.message}`);
}
