export function normPath(p: string): string {
  return (p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export function isProtectedPath(p: string): boolean {
  const lower = normPath(p);
  if (/^[a-z]:$/.test(lower)) return true;
  if (
    /^c:\\(windows|program files|program files \(x86\)|programdata|system volume information|recovery|pagefile\.sys|hiberfil\.sys|swapfile\.sys|\$recycle\.bin)(\\|$)/i.test(
      lower
    )
  ) {
    return true;
  }
  if (/^c:\\users(\\|\\[^\\]+(\\|\\appdata(\\|\\(local|roaming|locallow))?)?)?$/i.test(lower)) {
    return true;
  }
  return false;
}
