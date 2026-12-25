import { isIP } from 'net';

// Names this service is normally reached by. host.docker.internal and
// host.containers.internal (Podman) mean "the host" from inside a container;
// local-transcribe is the service's name on its Docker network.
const DEFAULT_ALLOWED_HOSTS = ['localhost', 'host.docker.internal', 'host.containers.internal', 'local-transcribe'];

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Stops web pages on other sites from using the service through a visitor's
 * browser. Returns the reason to refuse a request, or null to allow it.
 *
 * - Host must be a known name or an IP address. This blocks DNS rebinding, where
 *   a site points its own domain name at this machine; that can't be done with
 *   an IP address in the Host header.
 * - Origin, which browsers send and curl or server-side code normally doesn't,
 *   must be this service's own page or a known name. An IP address is not enough
 *   here, because any site can be served from one.
 */
export function refusalReason(
  host: string | undefined,
  origin: string | undefined,
  extraHosts: string[] = [],
): string | null {
  const names = new Set([...DEFAULT_ALLOWED_HOSTS, ...extraHosts.map(h => h.toLowerCase())]);

  const target = host ? parse(`http://${host}`) : null;
  const isAddress = target !== null && isIP(target.hostname.replace(/^\[|\]$/g, '')) !== 0;
  if (!target || !(isAddress || names.has(target.hostname))) {
    return `Host not allowed: ${host ?? '(none)'}. Add it to ALLOWED_HOSTS to permit it.`;
  }

  if (origin !== undefined) {
    const source = parse(origin);
    const loopback = source !== null && ['127.0.0.1', '[::1]'].includes(source.hostname);
    if (!source || !(source.host === target.host || loopback || names.has(source.hostname))) {
      return `Requests from ${origin} are not allowed. Add its host name to ALLOWED_HOSTS to permit it.`;
    }
  }
  return null;
}
