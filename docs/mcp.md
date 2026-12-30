# Log food through Google Gemini

NutriTrace has a small MCP server at `/mcp`. Once connected, "log 250 ml whole
milk in NutriTrace" in Gemini adds it to your diary.

## Connect

1. Sign in to NutriTrace in your browser.
2. In the same browser, open gemini.google.com, then Settings, Connected Apps
   (it may be under Personal Intelligence), Custom apps, Add a custom app.
3. Enter `https://<your server>/mcp`, continue, and choose **Allow**.

It then works in the Gemini phone app too. Google's rules: 18 or over, in the
US, a personal account, English, and Gemini history on. The server must be
reachable from the internet over HTTPS. Gemini asks for confirmation before
each entry.

## What it can do

One tool, `log_food_or_water`. It follows the same rules as
`POST /api/v1/diary/log` in [federation.md](federation.md): every item needs an
amount, and the meal is Snacks unless you name one. It uses the timezone from
your settings. It can't read, change or delete anything.

To disconnect, revoke the "Google Gemini" token in Settings, API Tokens.

## Sign-in

OAuth 2.1 with the authorization code flow, PKCE (S256) and dynamic client
registration. Only Google's account linking addresses are accepted as redirect
URIs, so other MCP clients can't connect yet; the list is in
`server/lib/mcp-oauth.js`. The access token is an API token with only
`write:diary`. It doesn't expire.
