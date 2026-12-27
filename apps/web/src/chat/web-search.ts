export function webSearchEnabled(provider: string, enabled = false) {
  return !!provider && enabled;
}
