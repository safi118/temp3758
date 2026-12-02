# Safe Discord bot starter

This repository is a minimal, working Discord bot with `/ping`, `/hello`, and `/help` slash commands. It is designed to be easy to configure from a phone, but the bot process itself must run on a computer or an always-on Node.js hosting service; iOS cannot keep a bot process running in the background reliably.

## Important security note

Never post a bot token in chat, commit it to Git, or put it in a screenshot. If a token is exposed, reset it in the Discord Developer Portal immediately. Store secrets as environment variables in your hosting provider. This starter intentionally does not collect payment card data or place food orders.

## Discord setup

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and select your application.
2. Under **Bot**, copy the current token. If it has ever been exposed, reset it first.
3. Under **General Information**, copy the **Application ID**; this is `CLIENT_ID`.
4. Under **OAuth2 → URL Generator**, select the `bot` and `applications.commands` scopes. Select only the permissions the bot needs (for this starter, **View Channels** and **Send Messages** are enough). Open the generated URL and add the bot to your server.
5. You do not need privileged Gateway Intents for these commands.

## Configure and run locally

Requires Node.js 20 or newer. In the project folder, create `.env` based on `.env.example` and fill in the values:

```dotenv
DISCORD_TOKEN=your_current_bot_token
CLIENT_ID=your_application_id
```

Then run:

```sh
npm install
npm start
```

When successful, the terminal prints `Slash commands registered.` and `Bot is online as ...`. Slash commands are registered globally and can take a little while to show up. Starting this version replaces the application's global slash-command list with `/ping`, `/hello`, and `/help`.

## Using iOS

You can edit repository files and configure a hosting provider from Safari or the GitHub app, but you cannot reliably run a persistent Discord bot in the background on an iPhone. Deploy this project as a **persistent Node.js worker/service** on a host that supports long-running processes:

1. Create a new service from this GitHub repository in your host's dashboard.
2. Set the start command to `npm start` (the host should install dependencies with `npm install`).
3. Add `DISCORD_TOKEN` and `CLIENT_ID` as private environment variables in the host dashboard. Do not add them to repository files.
4. Deploy and check the service logs for `Bot is online as ...`.

Choose a host that allows an always-running process; a sleeping web service or scheduled GitHub Actions workflow will not keep the bot online continuously. Hosting availability and pricing depend on the provider.

## Troubleshooting

- **Invalid token / 401:** reset the bot token and update the host's `DISCORD_TOKEN` value.
- **Missing application ID:** use the Application ID from **General Information** for `CLIENT_ID`, not the bot's user ID.
- **Commands do not appear:** confirm the process logs show successful registration, the bot is in the server, and `applications.commands` was selected. Global commands may take time to propagate.
- **Process exits immediately:** inspect the host logs; confirm both environment variables are set and the host supports persistent Node.js processes.
