# Node MCP OAuth リソースサーバー

Gemini Web との接続検証に使う最初の認可サーバー候補は Auth0。Google の Social Connection と所有者のユーザー ID による Post-Login 制限を使い、Gemini 専用クライアントを事前登録する。MCP URL を API Identifier とし、RFC 8707 の `resource` を受け取る互換設定を確認する。製品の決定は Gemini Web での認可、更新、書き込みの確認後とする。

## 起動設定

Node の `vault-agent serve` で MCP を有効にした上で、利用者の環境変数に以下を設定する。

| 環境変数                          | 値                                                       |
| --------------------------------- | -------------------------------------------------------- |
| `VAULT_AGENT_MCP_OAUTH_ENABLED`   | `true` で有効。既定は `false`                            |
| `VAULT_AGENT_MCP_OAUTH_RESOURCE`  | 公開 HTTPS MCP URL。例 `https://mcp.example.com/mcp`     |
| `VAULT_AGENT_MCP_OAUTH_ISSUER`    | 認可サーバーのメタデータにある正確な issuer URL          |
| `VAULT_AGENT_MCP_OAUTH_JWKS_URL`  | 認可サーバーの HTTPS JWKS URL                            |
| `VAULT_AGENT_MCP_OAUTH_SUBJECT`   | 認可サーバーが発行する所有者の主体 ID                    |
| `VAULT_AGENT_MCP_OAUTH_CLIENT_ID` | Gemini 向けに事前登録した認可サーバー上のクライアント ID |

有効化時に不足や不正な値があれば起動時にエラーとする。ループバックへの bind を必須とし、MCP URL のパスは MCP の設定パスと一致させる。ローカル REST の API キー規則を適用し、書き込み有効時は既存の read/admin キーも構成する。MCP には OAuth のみを使用する。設定の反映には再起動が必要。

## 認証と権限

- ローカル MCP の手前で Protected Resource Metadata と Bearer チャレンジを提供し、リクエスト本文を読む前に認証する。チャレンジが指定する初回スコープは `vault:read` と、書き込みが有効な場合は `vault:write`。MCP 応答は `Cache-Control: no-store`。OAuth モードのアクセスログには URL のクエリ文字列を記録しない。
- RS256 署名の JWT アクセストークンを対象にする。設定された JWKS で署名を検証し、`iss`、`aud`、`exp`、`sub`、`azp` または `client_id` と `scope` を確認する。認可主体とクライアントは各リクエストで同じ設定値に照合する。`vault:write` とサーバーの書き込み設定が揃った場合だけ `readwrite` を割り当てる。既存セッションに対しても毎回同じ検証を行い、権限が変わった場合は再初期化する。
- OAuth モードでは `2025-11-25` を交渉できるようにする。POST は JSON で応答する。未認証の GET と HEAD は検出 URL を含む Bearer チャレンジ付きの `401`、認証後の GET と HEAD は `405` を返す。HEAD に応答本文は含めない。従来の MCP モードのバージョン設定も利用できる。

所有者登録 CLI は、認可サーバーの接続が成立した後に管理手段を確認して実装する。それまでは認可サーバーの管理画面で Google ログイン結果を確認し、所有者 ID を設定する。

## Auth0 と Gemini Web の接続検証

1. Auth0 で Google Social Connection を設定し、管理画面から自分の Google アカウントでログインを確認する。そのユーザーの Auth0 の User ID を所有者 ID に使う。Gemini 専用のアプリケーションは Google 接続だけを有効にし、Post-Login Action で所有者の User ID 以外への認可を拒否する。
2. Auth0 の API Identifier に公開 MCP URL を登録し、RS256、`vault:read` と `vault:write`、更新トークンの発行を構成する。Gemini の OAuth クライアントを事前登録し、Google が表示する正確なリダイレクト URI を許可する。`resource` を API Identifier として扱う互換設定を有効にする。
   - MCP 用 API の **Settings → Application Access Policy** で、**User-Delegated Access** を **Per-app authorization** にする。同じ API の **Application Access** で Gemini 用アプリを編集し、**User-Delegated Access** を **Authorized** に設定して `vault:read` と `vault:write` を明示的に選択する。
   - トークン交換に成功しても MCP が `403 insufficient_scope` を返す場合は、トークンの `aud` と `scope`、Gemini が要求したスコープとアプリへの許可を確認する。API で RBAC が有効な場合は、所有者に割り当てた権限も確認する。
3. 合成 Vault を使う `vault-agent serve` を起動し、Tunnel から MCP とその OAuth 検出パスだけを転送する。公開 URL への未認証リクエストに `401` と検出 URL が返ること、その検出 URL が認証なしで取得できることを確認する。
4. Gemini Web のカスタムアプリの追加画面で公開 MCP URL と事前登録したクライアント資格情報を設定する。認可後の検索・取得・プレビュー・適用、次回アクセス時のトークン更新、および別アカウントの拒否を確認する。

## 参照

- [Auth0 の Google Social Connection](https://developer.auth0.com/resources/labs/authentication/google-social-connection-to-login)
- [Auth0 のアプリケーション別 API アクセス設定](https://auth0.com/docs/get-started/applications/application-access-to-apis-client-grants)
- [Auth0 の MCP リソース指定](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)
- [Gemini Apps Developer Mode](https://developers.google.com/connected-apps/mcp/dev-mode/usage)
