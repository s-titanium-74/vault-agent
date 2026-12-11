# MCP OAuth 要件案

対象は OAuth 対応の MCP クライアントと、HTTPS 経由で接続するローカルの `vault-agent serve`。初回の接続検証には Gemini Web、Auth0、Cloudflare Tunnel を使う。

## 初版の範囲

- 既存のローカルサーバーで、1 プロセスにつき 1 Vault を扱う。Streamable HTTP で `search`、`get_note`、`get_chunk`、`related` を提供する。検索結果はコンパクトな候補を返し、本文の取得は指定されたノートまたはチャンクに限る。
- OAuth は明示的に有効化する。Vault 所有者は読み取りに加え、`write.enabled` を有効にした場合に既存の変更ツールを使える。API キーによる認証は、従来の MCP モードとローカル REST で利用できる。stdio は従来の起動方法を使う。
- 実装対象は Node の HTTP MCP。Gemini の公開アプリ審査と Cloudflare Workers は初版の対象外とする。

## Tunnel と認可

- ローカルの bind は `127.0.0.1`。Tunnel の固定 HTTPS ホスト名には `/mcp` と `/.well-known/oauth-protected-resource/mcp` だけを割り当てる。ほかのパスは Tunnel で `404` とする。MCP の認証チャレンジと応答をそのままクライアントに届け、Vault を扱う応答はキャッシュしない。
- `resource` は設定で明示した公開 MCP URL（例 `https://mcp.example.com/mcp`）とする。Protected Resource Metadata はこの URL と認可サーバーの issuer を公開する。未認証の MCP リクエストはメタデータ URL を指す `WWW-Authenticate: Bearer` 付きの `401` を返す。
- 外部の認可サーバーがユーザーのログイン、認可コードの交換、トークン発行と更新を担う。接続するエージェントの OAuth クライアントを事前登録し、そのエージェントが指定するリダイレクト URI を登録する。認可サーバーには公開の検出メタデータ、Authorization Code と PKCE S256、MCP リソース向けのトークン発行、クライアントが必要とする場合の更新トークン発行を求める。
- Node サーバーは各 MCP リクエストでトークンの有効性、発行元、公開 MCP URL 向けであること、登録済みの所有者と権限を検証する。無効または期限切れのトークンは `401`、有効なトークンでの権限不足は `403` とする。セッションを使う場合は認可主体と権限に結び付け、トークン更新後も毎回検証する。認証情報や Vault の内容を認証ログに含めない。
- 認可設定とクライアント資格情報は利用者の環境で管理する。Vault 所有者が Gemini に許可したツールの結果は Gemini に送信される。認可サーバーが扱う情報はログインと認可に必要なものに限る。

## 所有者の識別と書き込み

- 管理者は認可サーバー側でログイン結果を確認し、その認可サーバーでのユーザー ID を所有者として明示登録する。`vault-agent` はトークンの発行元と主体 ID を照合する。メールアドレスは表示用に扱えるが、認可判定には使わない。
- 所有者の認可が成立したら、認可サーバーがその所有者に対応する MCP 用アクセストークンを Gemini に発行する。`vault-agent` は設定した認可サーバーの主体 ID と所有者の対応を検証する。Google の ID トークンや Google API 用アクセストークンは MCP の資格情報として受け付けない。
- 書き込みを有効にし、トークンに読み書きの権限がある場合に既存の `readwrite` ロールを割り当てる。読み取り権限だけなら `read` とする。認可はツールの一覧表示と呼び出しの両方で適用し、REST や管理権限は付与しない。`preview_changes`、`apply_changes`、`get_change_status` は [既存のローカル MCP 変更仕様](../mcp-vault-mutations/specifications/local-mcp.md)に従う。既定の `review` モードを使い、Gemini 上でプレビューから適用までを検証する。

### 所有者の初回登録

- 標準手順では、ローカルの管理者が認可サーバーの管理画面で確認したユーザー ID を `VAULT_AGENT_MCP_OAUTH_SUBJECT` に設定する。Auth0 と Google ログインを使う場合は、専用の Native アプリを使う `vault-agent oauth owner setup` でも登録できる。公開 MCP URL へのアクセスで所有者登録が始まることはない。
- Auth0 の Post-Login Action は任意とする。所有者以外へのトークン発行も制限したい場合に設定する。

## 受け入れ条件

1. Gemini Web の開発者モードでカスタムアプリを追加し、ブラウザ認可から `initialize`、`tools/list`、`tools/call` まで成功する。`2025-11-25` の交渉を検証する。既存の Node アダプターは `2025-03-26` のみを宣言しているため、OAuth の検証とあわせて互換性を確認する。
2. 登録した Google アカウントで、合成 Vault を検索・取得し、変更をプレビューしてから適用できる。書き込み無効時や読み取り権限だけの場合は、変更ツールの表示と実行を拒否する。
3. 別のアカウントで発行された有効なトークンでも Vault にアクセスできない。トークンなし、期限切れ、別リソース向け、権限不足を拒否する。既存セッションに別の認可主体のトークンを添えてもアクセスできない。トークン更新後には再接続または継続して、許可された操作を実行できる。
4. 公開ホスト名から REST、管理 API、同期 Webhook に到達できない。ローカルで従来の API キー設定と stdio を使える。

利用者向けの手順は [OAuth セットアップガイド](../../setup-guide.md#remote-mcp-with-oauth)、実装の詳細は [Node MCP OAuth リソースサーバー仕様](specifications/node-resource-server.md)に記載する。

## 参照

- [Gemini Apps Developer Mode](https://developers.google.com/connected-apps/mcp/dev-mode/usage)
- [Google の OAuth 実装ガイド](https://developers.google.com/connected-apps/mcp/oauth)
- [Google OpenID Connect の ID トークン](https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload)
- [Google の MCP 接続要件](https://developers.google.com/connected-apps/mcp/server-optimization)
- [MCP 2025-11-25 Authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
- [Cloudflare Tunnel のパスルーティング](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/)
