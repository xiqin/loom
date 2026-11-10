// Read only explicit verdict fields; explanatory prose is not a verdict.
export function parseVerdict(content) {
  for (const line of content.split('\n')) {
    const match = line.match(/^[\s>*_#-]*(?:verdict|结论|裁定)\s*[:：]\s*\**\s*([A-Za-z一-龥]+)/i);
    if (!match) continue;
    const value = match[1].toUpperCase();
    if (value === 'PASS' || value === '通过') return 'PASS';
    if (value === 'FAIL' || value === '失败' || value === '不通过' || value === 'BLOCKED') return 'FAIL';
    if (value === 'PARTIAL' || value === '部分') return 'PARTIAL';
  }
  return null;
}
