# Owner login and import

The service binding is private. Do not expose the RPC methods as HTTP routes on the MCP server.
The existing MCP tools retain their previous authentication and are independent of the Hope OS import.

1. Deploy the worker from src/cloud.js with its existing MI_HEALTH_KV and AUTH_TOKEN bindings.
2. On the Hope OS worker, keep the MI_FITNESS service binding to the default entrypoint. Include src/muse-daily.js in the scope of the existing record helpers. Include src/muse-window.js and call `installFitnessWindow(index_default, authed)` once on the exported handler. The session cookie must cover /mi-fitness, be Secure, HttpOnly and SameSite=Lax. Exclude authorization query strings from logs and analytics.
3. For an approved Xiaomi Health app with read scopes 200016 and 200009, register the production Hope OS HTTPS origin plus /mi-fitness/callback. On the fitness worker set MI_REDIRECT_URI to that exact URL, MI_CLIENT_ID as a decimal string and MI_CLIENT_SECRET via Worker Secrets. Do not put these values in the repository. No password, scan, or token is entered in Hope OS. Keep this disabled without an approved client.
4. Open /mi-fitness in the owner's signed-in Hope OS browser. An explicit button opens Xiaomi. After consent the callback immediately imports yesterday and today in Brisbane. Only confirmed fields are written. A manual sync reuses the grant and may renew it on demand. The route installs no timer. Existing records and grants are independent. Workers KV is eventually consistent, so avoid concurrent grant changes in different locations. A failed renewal pauses the grant until a new successful authorization.

Verify with Node 24 and `node --test`. Fixtures simulate Xiaomi and the Worker binding, and run the import on SQLite. Live verification requires the registered application, both granted scopes, and the owner's consent.

[Authorization](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2333) · [Data API](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2328)
