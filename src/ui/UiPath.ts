/**
 * Normalize the small set of malformed workbench URLs that can be produced
 * when a user pastes a trailing backtick after `/sfx`.
 *
 * Keep this deliberately narrow: API and arbitrary static paths must retain
 * their original value so a typo cannot silently target another resource.
 */
export function normalizeUiPath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
  return decoded === "/sfx`" || decoded === "/sfx`/" ? "/sfx" : pathname;
}
