const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');
const { UberEats } = require('./uber-eats');

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.CLIENT_ID;
const adminIds = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

if (!token) {
  console.error('[bot] Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check if the bot is online and responsive'),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show bot session and admin configuration status'),
  new SlashCommandBuilder()
    .setName('parse-link')
    .setDescription('Parse an Uber Eats store or group order URL')
    .addStringOption((opt) =>
      opt.setName('url')
        .setDescription('Uber Eats URL')
        .setRequired(true)
    ),
].map((cmd) => cmd.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

client.once('ready', async () => {
  console.log(`[bot] Logged in as ${client.user.tag}`);

  if (clientId) {
    try {
      const rest = new REST({ version: '10' }).setToken(token);
      await rest.put(Routes.applicationCommands(clientId), { body: commands });
      console.log('[bot] Slash commands registered.');
    } catch (err) {
      console.error('[bot] Failed to register slash commands:', err.message);
    }
  } else {
    console.warn('[bot] CLIENT_ID not set; skipping slash command registration.');
  }
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'ping') {
    await interaction.reply({ content: 'Pong! Bot is online.', ephemeral: true });
    return;
  }

  if (interaction.commandName === 'status') {
    const isAdmin = adminIds.includes(interaction.user.id);
    await interaction.reply({
      content: `Online as ${client.user.tag} | Admins configured: ${adminIds.length} | Your admin status: ${isAdmin ? 'Yes' : 'No'}`,
      ephemeral: true,
    });
    return;
  }

  if (interaction.commandName === 'parse-link') {
    const rawUrl = interaction.options.getString('url', true);
    try {
      const parsed = UberEats.parseStoreUrl(rawUrl);
      const decodedId = parsed.storeId ? UberEats.decodeStoreId(parsed.storeId) : parsed.orderId || 'N/A';
      await interaction.reply({
        content: `Parsed type: \`${parsed.type}\` | ID: \`${decodedId}\``,
        ephemeral: true,
      });
    } catch (err) {
      await interaction.reply({
        content: `Could not parse URL: ${err.message}`,
        ephemeral: true,
      });
    }
  }
});

client.login(token).catch((err) => {
  console.error('[bot] Failed to login to Discord:', err.message);
  process.exit(1);
});