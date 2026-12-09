export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const apiOrigin = process.env.API_ORIGIN || 'http://127.0.0.1:4000';

/**
 * Proxies SSE `/api/agent/stream` as a raw Node stream to avoid Next.js rewrite `http-proxy` timeouts.
 */
export async function GET(request: Request): Promise<Response> {
  const { search } = new URL(request.url);
  const upstreamUrl = `${apiOrigin}/api/agent/stream${search}`;
  const headers = new Headers();
  const auth = request.headers.get('authorization');
  const lastEventId = request.headers.get('last-event-id');
  if (auth) headers.set('authorization', auth);
  if (lastEventId) headers.set('last-event-id', lastEventId);
  headers.set('accept', 'text/event-stream');

  try {
    const upstream = await fetch(upstreamUrl, {
      headers,
      cache: 'no-store',
      signal: request.signal,
    });

    if (!upstream.ok) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'Content-Type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    const body = upstream.body;
    if (body) {
      request.signal.addEventListener('abort', () => {
        void body.cancel().catch(() => {});
      }, { once: true });
    }

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch {
    if (request.signal.aborted) {
      return new Response(null, { status: 204 });
    }
    return Response.json(
      { error: 'upstream_unreachable', message: 'Agent event stream unavailable' },
      { status: 502 },
    );
  }
}
