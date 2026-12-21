import type { FastifyReply, FastifyRequest } from 'fastify';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function extractOriginFromReferer(referer: string): string | null {
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

export function createCsrfOriginHook(allowedOrigins: string[]) {
  const allowedSet = new Set(allowedOrigins.map((o) => o.trim()).filter(Boolean));

  return async function csrfOriginCheck(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (SAFE_METHODS.has(request.method.toUpperCase())) {
      return;
    }

    const originHeader = request.headers.origin;
    const refererHeader = request.headers.referer;

    const candidateOrigin =
      typeof originHeader === 'string' && originHeader.length > 0
        ? originHeader
        : typeof refererHeader === 'string' && refererHeader.length > 0
          ? extractOriginFromReferer(refererHeader)
          : null;

    if (!candidateOrigin || !allowedSet.has(candidateOrigin)) {
      return reply.code(403).send({
        error: 'CSRF_ORIGIN_MISMATCH',
        message: 'So‘rov manbasi tasdiqlanmadi.',
      });
    }
  };
}
