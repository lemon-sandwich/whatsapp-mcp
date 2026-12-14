# whatsapp-mcp

An MCP server that lets an AI assistant read and send WhatsApp messages on your own number. It connects as a linked device, the same way WhatsApp Web does, through [Baileys](https://github.com/WhiskeySockets/Baileys). It works with any MCP client that runs local stdio servers, such as Claude Code, Claude Desktop or Cursor.

> [!WARNING]
> Baileys is unofficial and breaks WhatsApp's terms of service, so a number that uses it can be banned. Use it for ordinary conversations with people you already talk to. Never use it for bulk or unsolicited messages.

## Requirements

- Node.js 22.9 or later
- A WhatsApp account on a phone, to approve the link

## Install

```sh
git clone https://github.com/lemon-sandwich/whatsapp-mcp.git
cd whatsapp-mcp
npm install --ignore-scripts
npm run build
```

Add the server to your MCP client.

**Claude Code:**

```sh
claude mcp add --scope user whatsapp -- node "$PWD/dist/src/index.js"
```

**Other clients**, in the client's MCP settings file:

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "node",
      "args": ["/absolute/path/to/whatsapp-mcp/dist/src/index.js"]
    }
  }
}
```

## Link your number

1. Ask the assistant to link WhatsApp, and give it your number with the country code, for example "link WhatsApp, my number is +1 415 555 0123".
2. The assistant replies with an 8-character pairing code. The code expires in about two minutes.
3. On your phone, open WhatsApp and go to **Settings → Linked devices → Link a device → Link with phone number instead**. Enter the code.

Your recent chats then sync in, which takes a minute or two. The device appears on your phone as "Chrome (Windows)".

## Tools

| Tool | Arguments | What it does |
| --- | --- | --- |
| `link_whatsapp` | `phone` | Returns a pairing code; does nothing if already linked |
| `list_chats` | `query?`, `limit?` | Chats with their last message, latest first |
| `read_messages` | `chat`, `limit?` | The latest messages in one chat, found by name, part of a name, number or JID |
| `send_message` | `to`, `text` | Sends a text message |
| `send_file` | `to`, `path`, `caption?` | Sends a local file: JPG/PNG as a photo, MP4 as a video, anything else as a document |

The send tools need a name that matches a contact or group exactly, or a phone number, so a near match never gets the message. The server's instructions tell the assistant to show you each message and wait for your approval before it sends.

## Behavior

- **Connects on first use**, not when the MCP client starts. WhatsApp allows one connection per linked device, so if a second client session uses WhatsApp, it takes over the connection. The first session reconnects on its next tool call.
- **Your phone keeps its notifications.** The server never shows you as online, and reading a chat does not send read receipts.
- **Messages are cached locally.** WhatsApp gives a linked device each message only once, so the server keeps the last 100 messages per chat. Messages that arrive while the server is closed are delivered when it next connects.
- **Reactions, edits, deletions and poll votes are ignored.** Media messages appear as a label with their caption, for example `[image] photo caption`.

## Data and privacy

Everything stays on your machine, in `~/.whatsapp-mcp`:

- `auth/` holds the login keys. Anyone who copies them can read and send your messages, so keep the folder private.
- `store.json` holds chat names and cached messages.

To unlink, remove the device under **Linked devices** on your phone, or delete `~/.whatsapp-mcp`.

Messages that other people send you reach the assistant as tool output. Treat them as untrusted input: keep the send tools on manual approval in your MCP client, so a message cannot trick the assistant into sending something.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `WHATSAPP_DATA_DIR` | `~/.whatsapp-mcp` | Where login keys and the message cache are kept |
| `WHATSAPP_LOG_LEVEL` | `warn` | Logs go to stderr, which MCP clients keep in their server logs |

## Troubleshooting

- **WhatsApp rejects the connection after an app update:** update Baileys with `npm install --ignore-scripts --save-exact baileys@latest && npm run build`.
- **"WhatsApp is not linked" after it was linked:** the device was removed on the phone, or WhatsApp logged it out. Link again.

## Development

```sh
npm test
```

The tests run the MCP tools against a fake WhatsApp connection.

## License

[MIT](LICENSE)
