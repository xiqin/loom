export function adjustInventory(input) {
  const originalState = input.state;
  const state = { ...originalState };
  for (const change of input.changes) {
    const next = (state[change.id] ?? 0) + change.delta;
    if (next < 0) return { ok: false, state: originalState };
    state[change.id] = next;
  }
  return { ok: true, state };
}
