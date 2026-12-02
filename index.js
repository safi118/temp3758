require('dotenv').config();

const http = require('http');

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
} = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID } = process.env;

if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID. Add both as environment variables.');
  process.exit(1);
}

const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check whether the bot is online.'),
  new SlashCommandBuilder()
    .setName('hello')
    .setDescription('Say hello to the bot.'),
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show the commands this bot supports.'),
].map(command => command.toJSON());

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('clientReady', () => {
  console.log(`Bot is online as ${client.user.tag}`);
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  try {
    switch (interaction.commandName) {
      case 'ping':
        await interaction.reply({
          content: `Pong! Gateway latency: ${client.ws.ping} ms.`,
          flags: MessageFlags.Ephemeral,
        });
        break;
      case 'hello':
        await interaction.reply({
          content: `Hello, ${interaction.user.username}!`,
          flags: MessageFlags.Ephemeral,
        });
        break;
      case 'help':
        await interaction.reply({
          content: [
            '**Available commands**',
            '`/ping` — check that the bot is online.',
            '`/hello` — get a greeting.',
            '`/help` — show this list.',
            '',
            'This starter does not collect payment details or make purchases.',
          ].join('\n'),
          flags: MessageFlags.Ephemeral,
        });
        break;
      default:
        await interaction.reply({
          content: 'I do not recognize that command. Try `/help`.',
          flags: MessageFlags.Ephemeral,
        });
    }
  } catch (error) {
    console.error('Could not handle interaction:', error);
    const response = {
      content: 'Something went wrong while handling that command. Please try again later.',
      flags: MessageFlags.Ephemeral,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(response).catch(console.error);
    } else {
      await interaction.reply(response).catch(console.error);
    }
  }
});

// Status page so the service has a public URL and a health check target.
const PORT = process.env.PORT || 8080;
http
  .createServer((req, res) => {
    const online = client.isReady();
    res.writeHead(online ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: online ? 'online' : 'starting', bot: online ? client.user.tag : null }));
  })
  .listen(PORT, '0.0.0.0', () => console.log(`Status page listening on ${PORT}`));

async function start() {
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

  // Replaces the application's global slash-command list with this safe starter's commands.
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log('Slash commands registered.');

  await client.login(DISCORD_TOKEN);
}

start().catch(error => {
  console.error('Bot failed to start:', error);
  process.exit(1);
});
