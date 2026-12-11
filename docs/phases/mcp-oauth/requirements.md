# Remote MCP with Cloudflare Access Managed OAuth

This deployment supports an individual owner connecting an OAuth-capable
Streamable HTTP MCP client to a local Node `vault-agent serve` process.
Gemini Web is the client used for the initial connection verification.

## Access and origin

- Cloudflare Access Managed OAuth provides discovery, login, token issuance
  and refresh. An Access policy grants access only to the vault owner.
- Cloudflare Tunnel uses **Protect with Access** so `cloudflared` validates the
  signed Access JWT and its audience for the Access application before
  forwarding the request.
- The tunnel forwards to nginx on a dedicated Docker network. nginx forwards
  exactly `/mcp` and supplies a dedicated Vault API key as the Authorization
  header. nginx and `vault-agent` have no published ports. OAuth discovery is
  served by Cloudflare.
- Use a read key by default. When the owner opts into file changes, enable
  review-mode writes and give nginx a separate read/write key. The admin key
  stays with the Vault server. MCP search and narrowly scoped retrieval use the
  existing tools.
- The Node server uses its existing API-key authentication. Local API-key and
  stdio clients use their existing transports. Users configure their identity
  in Cloudflare Access.

## Verification

Confirm authenticated MCP initialization and tool listing, search and explicit
note or chunk retrieval against a synthetic vault, review-mode preview and
apply when writes are enabled, rejection of another account, refresh without
another sign-in, and rejection of authenticated requests for REST, admin and
sync routes. Record the negotiated MCP version and any client-registration
issues. Keep live account identifiers, hosts, credentials and vault content
out of the verification record.

See the [setup guide](../../setup-guide.md#remote-mcp-with-oauth) and
[#97 verification record](https://github.com/s-titanium-74/vault-agent/issues/97).
