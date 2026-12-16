const ORIGIN = "https://todaran-online-v2.onrender.com";

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
    const upstream = new URL(incoming.pathname + incoming.search, ORIGIN);

    const headers = new Headers(request.headers);
    // The game server validates same-origin admin requests against Host.
    // Present the upstream origin to that check while keeping the public
    // browser URL on the workers.dev hostname.
    if (headers.has("Origin")) headers.set("Origin", ORIGIN);

    const init = {
      method: request.method,
      headers,
      redirect: "manual",
    };

    // GET/HEAD requests must not carry a body. For other methods, stream it
    // through so Socket.IO polling and JSON API requests keep working.
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    const upstreamRequest = new Request(upstream.toString(), init);
    return fetch(upstreamRequest);
  },
};
