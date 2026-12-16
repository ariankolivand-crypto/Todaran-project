# Todaran Cloudflare Worker

This Worker reverse-proxies the Todaran Online frontend, HTTP API, and Socket.IO endpoints to the existing Render service.

## Cloudflare setup

When importing this repository in Cloudflare Workers & Pages, set the **Root directory** to `cloudflare-worker`. Cloudflare should detect `wrangler.toml` and use `src/index.js` as the entry point.

The Worker does not replace or modify the Node.js game server on Render.

## Public URL

The deployed Worker name is `todaran-project2` and the account subdomain is `ariankolivand`.

- Game: https://todaran-project2.ariankolivand.workers.dev
- Health check: https://todaran-project2.ariankolivand.workers.dev/health

The origin service is https://todaran-online-v2.onrender.com.

## Important

A successful Worker deployment does not prove that the service is reachable without a VPN from every Iranian ISP. Test the game and Socket.IO connection from the intended networks.
