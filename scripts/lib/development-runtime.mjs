// Only the check process and its descendants inherit this runtime preference.
import { delimiter, dirname } from 'node:path';

const key = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
process.env[key] = `${dirname(process.execPath)}${delimiter}${process.env[key] ?? ''}`;
