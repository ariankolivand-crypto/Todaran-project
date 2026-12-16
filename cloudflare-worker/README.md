# Todaran Cloudflare Worker

This Worker reverse-proxies the Todaran Online frontend, HTTP API, and Socket.IO endpoints to the existing Render service.

## Cloudflare setup

When importing this repository in Cloudflare Workers & Pages, set the **Root directory** to `cloudflare-worker`. Cloudflare should detect `wrangler.toml` and use `src/index.js` as the entry point.

The Worker does not replace or modify the Node.js game server on Render.

## Public URL

After deployment, the Worker should be available at:

`https://todaran-project.ariankolivand.workers.dev`

Check the origin health endpoint at `/health`. A successful response should contain `ok: true` and `service: "todaran-online"`.

## Important

A successful Worker deployment does not prove that the service is reachable without a VPN from every Iranian ISP. Test the game and Socket.IO connection from the intended networks.
