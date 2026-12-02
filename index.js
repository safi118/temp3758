require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  REST,
  Routes,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  InteractionType,
} = require('discord.js');
const { UberEats } = require('./uber-eats');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const PROXY_URL = process.env.PROXY_URL || null;
const GETATEXT_API_KEY = process.env.GETATEXT_API_KEY || null;

if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID in environment variables.');
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

const pendingOrders = new Map();

function formatMoney(value) {
  const num = Number(value);
  if (Number.isNaN(num)) return '$0.00';
  const normalized = num > 1000 && Number.isInteger(num) ? num / 100 : num;
  return `$${normalized.toFixed(2)}`;
}

function buildOrderEmbed(session, statusText = 'Ready for confirmation') {
  const { cart, address, paymentMethod } = session;
  const items = Array.isArray(cart?.items) ? cart.items : [];

  const itemLines =
    items.length > 0
      ? items
          .slice(0, 10)
          .map(
            (item) =>
              `• **${item.quantity || 1}x** ${item.title} — \`${formatMoney(item.price)}\``
          )
          .join('\n')
      : '*No items parsed from link yet — verify link or enter details manually.*';

  const subtotal = items.reduce((sum, item) => {
    const raw = Number(item.price);
    const unit = raw > 1000 && Number.isInteger(raw) ? raw / 100 : raw;
    return sum + (Number.isNaN(unit) ? 0 : unit * (Number(item.quantity) || 1));
  }, 0);

  return new EmbedBuilder()
    .setColor(0x10b981)
    .setAuthor({
      name: `${cart?.storeName || 'Uber Eats'} • Order Console`,
      iconURL: client.user?.displayAvatarURL() || undefined,
    })
    .setTitle(cart?.isGroupOrder ? 'Group Order Preview' : 'Order Checkout Preview')
    .setDescription(`**Status:** \`${statusText}\``)
    .addFields(
      {
        name: 'Cart Items',
        value: itemLines,
        inline: false,
      },
      {
        name: 'Delivery Address',
        value: address ? `\`${address}\`` : '`Not set — click Set Address`',
        inline: true,
      },
      {
        name: 'Payment & Totals',
        value: [
          `Method: **${paymentMethod || 'Pending selection'}**`,
          `Subtotal: **${formatMoney(subtotal)}**`,
          `Fees & Tax: \`Calculated at checkout\``,
        ].join('\n'),
        inline: true,
      }
    )
    .setFooter({
      text: `Session ${session.id.slice(0, 8)} • Proxy ${PROXY_URL ? 'Active' : 'Direct'}`,
    })
    .setTimestamp();
}

function buildOrderButtons(sessionId, disabled = false) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`confirm_order:${sessionId}`)
        .setLabel('Confirm & Checkout')
        .setStyle(ButtonStyle.Success)
        .setDisabled(disabled),
      new ButtonBuilder()
        .setCustomId(`set_address:${sessionId}`)
        .setLabel('Set Address')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled),
      new ButtonBuilder()
        .setCustomId(`cancel_order:${sessionId}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(disabled)
    ),
  ];
}

const commands = [
  new SlashCommandBuilder()
    .setName('order')
    .setDescription('Load an Uber Eats store or group-order link into an interactive order card')
    .addStringOption((opt) =>
      opt
        .setName('link')
        .setDescription('Uber Eats store or group order URL')
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('address')
        .setDescription('Optional delivery street address')
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check bot proxy, SMS tracker, and runtime status'),
].map((cmd) => cmd.toJSON());

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log('Slash commands registered.');
}

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  try {
    await registerCommands();
  } catch (err) {
    console.error('Failed to register slash commands:', err);
  }
});

client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'status') {
        const embed = new EmbedBuilder()
          .setColor(0x0ea5e9)
          .setTitle('System & Routing Status')
          .addFields(
            { name: 'Bot Client', value: `\`${client.user?.tag || 'Online'}\``, inline: true },
            { name: 'Proxy Tunnel', value: PROXY_URL ? '`Configured`' : '`None`', inline: true },
            {
              name: 'SMS Integration',
              value: GETATEXT_API_KEY ? '`Getatext Ready`' : '`Not Configured`',
              inline: true,
            }
          )
          .setTimestamp();

        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }

      if (interaction.commandName === 'order') {
        await interaction.deferReply({ ephemeral: true });

        const link = interaction.options.getString('link', true).trim();
        const providedAddress = interaction.options.getString('address')?.trim() || '';

        const ue = new UberEats({
          proxy: PROXY_URL,
          streetAddress: providedAddress,
        });
        await ue.init();

        const isGroup = /group|eats\/group/i.test(link);
        const cart = isGroup ? await ue.scrapeGroupOrder(link) : await ue.getCart(link);

        const sessionId = `${interaction.user.id}_${Date.now()}`;
        const session = {
          id: sessionId,
          userId: interaction.user.id,
          link,
          cart,
          address: providedAddress || cart?.deliveryAddress || '',
          paymentMethod: 'Crypto / Card (Select at checkout)',
          ue,
        };
        pendingOrders.set(sessionId, session);

        await interaction.editReply({
          embeds: [buildOrderEmbed(session)],
          components: buildOrderButtons(sessionId, false),
        });
        return;
      }
    }

    if (interaction.isButton()) {
      const [action, sessionId] = interaction.customId.split(':');
      const session = pendingOrders.get(sessionId);

      if (!session) {
        await interaction.reply({
          content: 'This order session expired. Run `/order` again.',
          ephemeral: true,
        });
        return;
      }

      if (action === 'cancel_order') {
        pendingOrders.delete(sessionId);
        await interaction.update({
          embeds: [buildOrderEmbed(session, 'Cancelled')],
          components: buildOrderButtons(sessionId, true),
        });
        return;
      }

      if (action === 'set_address') {
        const modal = new ModalBuilder()
          .setCustomId(`address_modal:${sessionId}`)
          .setTitle('Set Delivery Address');

        const addressInput = new TextInputBuilder()
          .setCustomId('street_address')
          .setLabel('Delivery Address')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('123 Main St, Apt 4B, City, ST ZIP')
          .setValue(session.address || '')
          .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(addressInput));
        await interaction.showModal(modal);
        return;
      }

      if (action === 'confirm_order') {
        await interaction.deferUpdate();
        const result = await session.ue.fullCheckout(
          session.cart?.storeUuid || 'unknown_store',
          session.cart?.items || [],
          { cityName: session.address }
        );

        const statusLabel = result?.ok
          ? `Checkout Prepared (${result.draftUUID || 'draft'})`
          : 'Checkout Failed';

        await interaction.editReply({
          embeds: [buildOrderEmbed(session, statusLabel)],
          components: buildOrderButtons(sessionId, true),
        });
        pendingOrders.delete(sessionId);
      }
    }

    if (interaction.type === InteractionType.ModalSubmit) {
      const [action, sessionId] = interaction.customId.split(':');
      if (action === 'address_modal') {
        const session = pendingOrders.get(sessionId);
        if (!session) {
          await interaction.reply({
            content: 'This order session expired. Run `/order` again.',
            ephemeral: true,
          });
          return;
        }

        const newAddress = interaction.fields.getTextInputValue('street_address').trim();
        session.address = newAddress;
        session.ue.streetAddress = newAddress;

        await interaction.update({
          embeds: [buildOrderEmbed(session, 'Address updated')],
          components: buildOrderButtons(sessionId, false),
        });
      }
    }
  } catch (err) {
    console.error('Interaction error:', err);
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        content: 'Something went wrong handling that action. Check the console logs.',
        ephemeral: true,
      }).catch(() => {});
    } else {
      await interaction.reply({
        content: 'Something went wrong handling that action. Check the console logs.',
        ephemeral: true,
      }).catch(() => {});
    }
  }
});

client.login(DISCORD_TOKEN);
