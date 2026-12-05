# `@svedum/mcp-mail-imap`

MCP server for IMAP/SMTP mailboxes. Used by Svedum catalog plugins **Yandex Mail**
and **Mail.ru**, and ready for a generic host/login/password connection.

## Modes

| Env | Auth | Hosts |
|---|---|---|
| `MAIL_PROVIDER=yandex` or `mailru` | OAuth file (`PLUGIN_OAUTH_CREDENTIALS_PATH`) with XOAUTH2 | Preset IMAP/SMTP |
| `IMAP_HOST` + `IMAP_USER` + `IMAP_PASSWORD` | LOGIN / AUTH PLAIN | Any server (`SMTP_HOST` / ports optional) |

Attachments are MCP Resources (`mail://…/part/…`). In Svedum fetch with
`FetchMcpResource` + `downloadPath`.

## Run

```bash
npx -y @svedum/mcp-mail-imap@0.1.0
```

## License

MIT
