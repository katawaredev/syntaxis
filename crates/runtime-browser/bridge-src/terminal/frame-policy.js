// Content-Security-Policy checks for the cross-origin preview frame. A host
// whose CSP leaves out the preview origin blocks the frame without telling the
// page, so Preview checks first and explains the fix.

// Returns whether every policy lets a page at `self` frame `target` (URLs).
export function policiesAllowFrame(policies, target, self) {
  return policies.every((policy) => policyAllowsFrame(policy, target, self));
}

function policyAllowsFrame(policy, target, self) {
  const directives = new Map();
  for (const directive of policy.split(";")) {
    const [name, ...sources] = directive.trim().split(/\s+/);
    const key = name?.toLowerCase();
    if (key && !directives.has(key)) directives.set(key, sources);
  }
  const sources =
    directives.get("frame-src") ?? directives.get("child-src") ?? directives.get("default-src");
  return !sources || sources.some((source) => sourceMatches(source.toLowerCase(), target, self));
}

// A secure scheme satisfies a source that names its insecure counterpart.
function schemeMatches(scheme, protocol) {
  return scheme === protocol || (scheme === "http:" && protocol === "https:");
}

function sourceMatches(source, target, self) {
  if (source === "*") return target.protocol === "https:" || target.protocol === "http:";
  if (source === "'self'") return target.origin === self.origin;
  if (/^[a-z][a-z0-9+.-]*:$/.test(source)) return schemeMatches(source, target.protocol);
  const match =
    /^(?:([a-z][a-z0-9+.-]*:)\/\/)?(\*|(?:\*\.)?[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\*|\d+))?(?:\/.*)?$/.exec(
      source,
    );
  if (!match) return false;
  const [, scheme, host, port] = match;
  if (!schemeMatches(scheme ?? self.protocol, target.protocol)) return false;
  if (host.startsWith("*.")) {
    if (!target.hostname.endsWith(host.slice(1))) return false;
  } else if (host !== "*" && host !== target.hostname) {
    return false;
  }
  if (port === "*") return true;
  const defaultPort = target.protocol === "https:" ? "443" : "80";
  const targetPort = target.port || defaultPort;
  if (port) return port === targetPort || (port === "80" && targetPort === "443");
  return targetPort === defaultPort;
}
