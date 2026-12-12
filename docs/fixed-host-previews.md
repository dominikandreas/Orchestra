# Fixed hostname: restricted interactive previews

Per-deployment origins remain the default. Choose **Fixed hostname — restricted interactive preview** in **Settings → Deployment Previews** only when wildcard DNS is unavailable and your workload fits the restricted browser model. The same dashboard sign-in and project permissions apply. This is not a transparent reverse proxy or equivalent to using a different browser origin per workload.

## Ingress and certificate

1. Pick a **fresh, dedicated** hostname such as `orchestra-previews.example.com`. Do not reuse a dashboard, old proxy, app origin, or any hostname with previously registered service workers. A stale service worker can intercept the launch page before Orchestra sees it. Do not serve other content on this hostname.
2. Add one ordinary DNS record pointing to the existing ingress, and issue one regular TLS certificate for the exact hostname. Set `ORCHESTRA_BASE_URL` to the canonical dashboard URL (including the public port if non-default). It must have a different hostname, even if the ports differ. Keep dashboard credentials host-scoped; do not attach shared ingress authentication cookies or inject credentials on the preview vhost.
3. Route **only** the exact preview hostname to the separate Orchestra preview listener (`ORCHESTRA_PREVIEW_PORT`, default `4311`). Terminate public HTTPS at the ingress and use a private upstream connection; if using listener TLS, configure transport accordingly. Preserve the exact canonical public `Host` (including non-default public port) and Fetch Metadata/`Origin` headers. Do not expose the plaintext listener directly or route any preview content to the dashboard. No wildcard or WebSocket forwarding is required. If exposing port 80, redirect at ingress before proxying. Do not rewrite or normalize paths, cache responses, or apply redirect/authentication middleware on the preview vhost.
4. Disable access logging (including request bodies, response headers, paths, and query strings) for this vhost, or use a format that never captures them. Apply this to ingress, tracing/APM, CDN and application logging. Paths and frame CSP headers can contain bearer capabilities. Settings cannot provision or verify ingress routing or log policy. Protect the preview listener from direct public access.
5. Save the exact HTTPS URL in Settings and open a deployment anew from the dashboard. Changes revoke fixed-host links and access for new requests; clearing the override returns to the ordinary per-deployment environment fallback. There is no fixed-host environment switch.

For example, the **preview-only** vhost in an existing Nginx ingress could use:

```nginx
server {
    listen 443 ssl;
    server_name orchestra-previews.example.com;
    ssl_certificate /path/to/preview-fullchain.pem;
    ssl_certificate_key /path/to/preview-key.pem;
    access_log off;
    # Configure error/trace sinks for this vhost not to capture request URIs.
    location / {
        proxy_set_header Host $http_host;
        proxy_http_version 1.1;
        proxy_cache off;
        proxy_pass http://127.0.0.1:4311;
    }
}
```

Keep the dashboard in its separate vhost and reject unknown hosts at ingress. Do not copy this example to the dashboard vhost.

## Application contract

- Fixed-host routing uses an in-container relay via Docker exec by full container ID; it never falls back to the published host port. Orchestra must be able to access the **same local Docker Engine** used for deployment lifecycle operations via its Unix socket (Docker Engine 25 or later). Use the default CLI context, with `/var/run/docker.sock` or an explicit `DOCKER_HOST=unix:///…` for a different local socket. Remote Docker, named contexts, and Docker API proxies are unsupported. Never expose the socket to workloads. Use a deployment image with Bun 1.4.5 or later on its PATH (included in the default image), and listen on the configured container port on IPv4 loopback or all interfaces. Restart deployments created before this support was added. A stopped, removed or unreachable container cannot be previewed even if the dashboard still lists it as running. Per-request relay startup adds overhead.
- Use a production build serving a UTF-8 HTML entry at `/`, with relative script/module, lazy-chunk, stylesheet, image and font URLs. The browser sees a dynamic mount prefix; the upstream sees `/` and the path below it. Use relative CSS asset URLs and resolve read-only JSON/text GET/HEAD requests against the entry or module URL. `fetch` must not request credentialed CORS or trigger preflight. No HTML rewriting or redirect rewriting is performed.
- Canvas drawing, pointer and keyboard events, and in-document SPA state work in a sandbox. Use in-memory or hash routing rather than server page navigation. Root-relative URLs (`/assets/…`), arbitrary external connections, page navigation within the preview, nested frames, inline JavaScript, `eval`, workers (including service workers), forms, popups and downloads are not supported. The proxy accepts canonical ASCII paths without encoded segments or dot segments, and only supported MIME types in 200 responses. Upstream redirects, refresh headers, arbitrary status pages, compression, cookies and auth challenges are not relayed.
- No same-origin DOM access, origin storage, application sessions based on cookies, mutating HTTP, WebSockets or development-server HMR. Console **web previews** are unsupported; dashboard console and deployment terminals are unchanged. The local canvas/SPA fixture demonstrates the contract, not compatibility with any particular application. Use per-deployment origins for broader compatibility.

## Security and verification

A one-minute fragment grant becomes a 15-minute routing capability (no cookie). Exact hostname and origin checks and browser Fetch Metadata protect claim; once used the fragment is scrubbed and the grant cannot be replayed. Each request is tied to a target, account, deployment instance and Settings generation and is rechecked against project access. Expiry cuts off active response streams; each request is also capped at one minute. Settings or permission revocation blocks new requests, not responses already in flight. Content already delivered to the browser cannot be recalled. The proxy sends no browser headers or capability prefix to the workload. It admits the entry document only as a trusted-shell iframe navigation. Both the shell iframe and server CSP enforce an opaque sandbox, and the frame's resource policy is scoped to its exact capability prefix. There is no workload message bridge or fallback. CORS for `Origin: null` applies only to allowed workload routes and never substitutes for the capability.

Fixed-host requests share an in-memory relay budget per Orchestra process: up to 24 active or cleaning-up relays globally and 8 per deployment, and at most 120 start attempts globally and 40 per deployment in any 10-second window. Excess requests receive HTTP 503 without being queued or contacting Docker. HTTP rejection, disconnect and expiry stop browser delivery immediately. For an already-starting or attached relay, Orchestra discards output without buffering until the attach ends or two seconds past the original request deadline, whichever comes first. This lets a cooperative relay finish without an early detach turning a normal exit into an ambiguous attach failure. The drain does not extend browser access and does not prove that the relay stopped. Orchestra keeps a slot charged until the daemon confirms the matching exec exited or the original container was removed. An ambiguous attach failure (including Docker's synthetic exit code 126), lost state, or an uncooperative runtime can hold capacity indefinitely. Use the normal deployment stop/redeploy flow to remove the affected container; simply stopping and restarting the same container is not a recovery guarantee. The relay's internal timer is best effort, not an isolation boundary. These budgets are in memory: before restarting Orchestra to recover from saturation, remove affected containers rather than resetting the budget while execs might still be running. Limits do not guarantee availability at peak load or replace Docker workload resource controls.

Treat the capability as a short-lived secret: the running app can see **its own** frame URL and can disclose it. The browser sandbox protects credentials and peer/control access, not against a malicious authorized user sharing a link or capability, an app exporting its own data, an operator leaking logs, or a browser vulnerability. This mode does not promise network-egress confinement (e.g. frame self-navigation to an unrelated site) or isolation against processes that already have local access to loopback upstreams. An app navigated outside the supported preview contract is not granted access to a peer or the controls. Restart or reopen after an Orchestra-managed replacement, Settings change, or expiry. Use modern browsers with Fetch Metadata support; missing required metadata fails closed.

`bun run test:browser:fixed` runs the local HTTPS candidate with OpenSSL and Chromium (`CHROME_BIN` overrides the executable). It fails if Chromium is unavailable. The local Docker Engine API fixture exercises the real relay, simulates published-port reuse, and checks that a cooperative relay recovers capacity after streaming rejection or disconnect without redeploy, and that an exec surviving disconnect and expiry still occupies a slot until confirmed exit. The default origin suite is `bun run test:browser`.

Use `bun tests/docker/fixed-preview-transport.mjs` on a development machine with a local Docker daemon and a preloaded `oven/bun:1.4.5-debian` image (override with `ORCHESTRA_FIXED_TEST_IMAGE`) to verify actual Docker routing across container stop/removal and published-port reuse, that cooperative relays recover capacity after rejection/disconnect without redeploy, and that uncooperative execs retain capacity after timeout/disconnect and release it after confirmed removal. The test only creates and removes its own disposable containers.
