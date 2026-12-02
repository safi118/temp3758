require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
} = require('discord.js');

const { UberEats } = require('./uber-eats');

// ============================================================================
// 1. GETATEXT SMS CLIENT (USES YOUR API KEY FROM .env)
// ============================================================================
class GetatextClient {
  constructor(apiKey = process.env.GETATEXT_API_KEY) {
    this.apiKey = apiKey;
    this.baseUrl = 'https://getatext.com';
  }

  isConfigured() {
    return Boolean(this.apiKey);
  }

  async _call(action, extraParams = {}) {
    if (!this.apiKey) {
      throw new Error('GETATEXT_API_KEY is not set in .env');
    }

    const url = new URL('/stubs/handler_api', this.baseUrl);
    url.searchParams.set('api_key', this.apiKey);
    url.searchParams.set('action', action);

    for (const [key, val] of Object.entries(extraParams)) {
      if (val !== undefined && val !== null) {
        url.searchParams.set(key, String(val));
      }
    }

    const res = await fetch(url.toString(), {
      headers: {
        Auth: this.apiKey,
        Accept: 'application/json, text/plain, */*',
      },
    });

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  getBalance() {
    return this._call('getBalance');
  }

  getNumber(service = 'ub', country = '0') {
    return this._call('getNumber', { service, country });
  }

  getStatus(id) {
    return this._call('getStatus', { id });
  }

  setStatus(id, status) {
    return this._call('setStatus', { id, status });
  }
}

const smsClient = new GetatextClient(process.env.GETATEXT_API_KEY);

function extractTrackerLink(rawStatus) {
  const text =
    typeof rawStatus === 'string'
      ? rawStatus
      : JSON.stringify(rawStatus || {});
  const match = text.match(/https?:\/\/(?:[\w-]+\.)*(?:ubereats\.com|uber\.com)\/[^\s"'<>)]+/i);
  return match ? match[0] : null;
}

function parseNumberResponse(rawResp) {
  if (typeof rawResp === 'string') {
    // Common SMS-activate / Getatext format: ACCESS_NUMBER:activationId:phoneNumber
    const parts = rawResp.trim().split(':');
    if (parts[0] === 'ACCESS_NUMBER' && parts.length >= 3) {
      return { activationId: parts[1], phoneNumber: parts[2] };
    }
    return null;
  }
  if (rawResp && typeof rawResp === 'object') {
    const activationId = rawResp.activationId || rawResp.id || rawResp.tzid || null;
    const phoneNumber = rawResp.phoneNumber || rawResp.number || rawResp.phone || null;
    if (activationId && phoneNumber) {
      return { activationId: String(activationId), phoneNumber: String(phoneNumber) };
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForUberEatsTracker(interaction, draftUUID, country = process.env.GETATEXT_COUNTRY || '0') {
  if (!smsClient.isConfigured()) {
    return;
  }

  let rental = null;
  try {
    const numResp = await smsClient.getNumber('ub', country);
    rental = parseNumberResponse(numResp);
    if (!rental) {
      return;
    }

    // Mark number as ready / SMS sent
    await smsClient.setStatus(rental.activationId, 1).catch(() => {});

    await interaction.followUp({
      content: `📱 Tracking SMS number \`${rental.phoneNumber}\` assigned for draft \`${draftUUID}\`. Waiting for Uber Eats tracker text...`,
      flags: MessageFlags.Ephemeral,
    }).catch(() => {});

    const maxAttempts = 36; // ~3 minutes at 5s intervals
    for (let i = 0; i < maxAttempts; i++) {
      await sleep(5000);
      const statusResp = await smsClient.getStatus(rental.activationId);
      const trackerUrl = extractTrackerLink(statusResp);

      if (trackerUrl) {
        await smsClient.setStatus(rental.activationId, 6).catch(() => {});
        const msg = `🛵 **Uber Eats Tracker Ready** (Draft \`${draftUUID}\`):\n${trackerUrl}`;
        await interaction.user.send({ content: msg }).catch(async () => {
          await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
        });
        return;
      }

      const statusStr = typeof statusResp === 'string' ? statusResp : JSON.stringify(statusResp || {});
      if (statusStr.includes('STATUS_CANCEL') || statusStr.includes('NO_ACTIVATION')) {
        return;
      }
    }
  } catch (err) {
    console.error('Getatext tracker polling error:', err);
  } finally {
    if (rental?.activationId) {
      await smsClient.setStatus(rental.activationId, 8).catch(() => {});
    }
  }
}

// ============================================================================
// 2. DATA STORE (USERS, CREDITS, BALANCE, CARDS, DEPOSITS & ORDERS)
// ============================================================================
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'db.json');

function loadDB() {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(
      DB_PATH,
      JSON.stringify({ users: {}, deposits: {}, pendingOrders: {} }, null, 2)
    );
  }
  return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
}

function saveDB(db) {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function getUser(userId) {
  const db = loadDB();
  if (!db.users[userId]) {
    db.users[userId] = {
      credits: 0,
      balance: 0,
      ordersCount: 0,
      rapid: true,
      address: '',
      city: '',
      state: '',
      zip: '',
      cards: [],
    };
    saveDB(db);
  }
  return db.users[userId];
}

function updateUser(userId, patch) {
  const db = loadDB();
  const updated = { ...getUser(userId), ...patch };
  db.users[userId] = updated;
  saveDB(db);
  return updated;
}

function addBalanceAndCredits(userId, usdAmount, creditDelta = 1) {
  const db = loadDB();
  const user = getUser(userId);
  user.balance = Number((Number(user.balance || 0) + Number(usdAmount)).toFixed(2));
  user.credits = Number(user.credits || 0) + Number(creditDelta);
  db.users[userId] = user;
  saveDB(db);
  return user;
}

function consumeOrderAllowance(userId, orderCostUsd = 0) {
  const db = loadDB();
  const user = getUser(userId);
  if (user.credits <= 0 && user.balance < orderCostUsd) {
    return { ok: false, reason: 'You need at least 1 credit or enough balance to complete this order.' };
  }
  if (user.credits > 0) {
    user.credits -= 1;
  } else {
    user.balance = Number((user.balance - Number(orderCostUsd)).toFixed(2));
  }
  user.ordersCount = Number(user.ordersCount || 0) + 1;
  db.users[userId] = user;
  saveDB(db);
  return { ok: true, user };
}

function saveCard(userId, card) {
  const db = loadDB();
  const user = getUser(userId);
  const clean = {
    number: String(card.number).replace(/\s+/g, ''),
    expMM: String(card.expMM).padStart(2, '0'),
    expYY: String(card.expYY).slice(-2),
    cvv: String(card.cvv).trim(),
    zip: String(card.zip).trim(),
  };
  user.cards = user.cards.filter(c => c.number.slice(-4) !== clean.number.slice(-4));
  user.cards.push(clean);
  db.users[userId] = user;
  saveDB(db);
  return user.cards;
}

function removeAllCards(userId) {
  return updateUser(userId, { cards: [] }).cards;
}

function setPendingOrder(orderId, payload) {
  const db = loadDB();
  db.pendingOrders[orderId] = { ...payload, createdAt: Date.now() };
  saveDB(db);
}

function getPendingOrder(orderId) {
  return loadDB().pendingOrders[orderId] || null;
}

function deletePendingOrder(orderId) {
  const db = loadDB();
  delete db.pendingOrders[orderId];
  saveDB(db);
}

function createDepositTicket(ticketId, data) {
  const db = loadDB();
  db.deposits[ticketId] = { ...data, status: 'pending', createdAt: Date.now() };
  saveDB(db);
}

function completeDepositTicket(ticketId) {
  const db = loadDB();
  const ticket = db.deposits[ticketId];
  if (!ticket || ticket.status === 'completed') return null;
  ticket.status = 'completed';
  saveDB(db);
  return ticket;
}

// ============================================================================
// 3. CART NORMALIZATION & UI BUILDERS
// ============================================================================
function normalizePriceToCents(rawPrice) {
  if (rawPrice === undefined || rawPrice === null) return 0;
  if (typeof rawPrice === 'string') {
    const cleaned = Number(rawPrice.replace(/[^0-9.-]/g, ''));
    if (Number.isNaN(cleaned)) return 0;
    return rawPrice.includes('.') ? Math.round(cleaned * 100) : Math.round(cleaned);
  }
  const num = Number(rawPrice);
  if (Number.isNaN(num)) return 0;
  return Number.isInteger(num) ? num : Math.round(num * 100);
}

function extractCartItems(rawData) {
  const candidates = [
    rawData?.cart?.items,
    rawData?.cartItems,
    rawData?.items,
    rawData?.ssrMenuItems,
    rawData?.menuItems,
  ];
  const sourceList = candidates.find(arr => Array.isArray(arr) && arr.length > 0) || [];

  return sourceList.map(item => {
    const quantity = Number(item.quantity ?? item.qty ?? 1) || 1;
    const title = item.title || item.name || item.itemTitle || 'Item';
    const priceCents = normalizePriceToCents(
      item.price ?? item.unitPrice ?? item.totalPrice ?? item.amount ?? 0
    );
    const modSummary =
      item.modSummary ||
      (Array.isArray(item.options) && item.options.length
        ? item.options.map(o => `  • ${typeof o === 'string' ? o : o.title || o.name || ''}`).filter(Boolean).join('\n')
        : '');

    return {
      ...item,
      quantity,
      title,
      price: priceCents,
      modSummary,
    };
  });
}

async function fetchCartPreviewData(ue, link, fallbackAddress) {
  let storeUuid = '';
  let storeName = 'Restaurant';
  let deliveryAddress = fallbackAddress;
  let items = [];
  let rawPayload = null;

  if (typeof ue.getCart === 'function') {
    rawPayload = await ue.getCart(link);
  } else if (link.includes('group-order')) {
    rawPayload = await ue.scrapeGroupOrder(link);
  } else {
    rawPayload = await ue.parseStoreLink(link);
  }

  storeUuid = rawPayload?.storeUuid || rawPayload?.store?.uuid || rawPayload?.store?.id || '';
  storeName =
    rawPayload?.storeName ||
    rawPayload?.store?.title ||
    rawPayload?.store?.name ||
    storeName;

  if (rawPayload?.address?.address1) {
    deliveryAddress = rawPayload.address.address1;
  } else if (typeof rawPayload?.deliveryAddress === 'string' && rawPayload.deliveryAddress) {
    deliveryAddress = rawPayload.deliveryAddress;
  }

  items = extractCartItems(rawPayload);

  const subtotal = items.reduce(
    (sum, item) => sum + (normalizePriceToCents(item.price) / 100) * (item.quantity || 1),
    0
  );

  return {
    storeUuid,
    storeName,
    deliveryAddress,
    items,
    subtotal,
  };
}

function formatCardLine(card) {
  const last4 = String(card.number || '').slice(-4) || '????';
  return `💳 **Card ending in ...${last4}** (Exp ${card.expMM}/${card.expYY}, ZIP ${card.zip || 'N/A'})`;
}

function buildOrderPreviewPayload(order, userObj) {
  const itemsText = (order.items || [])
    .map(i => {
      const unitDollars = (normalizePriceToCents(i.price) / 100).toFixed(2);
      const mods = i.modSummary ? `\n${i.modSummary}` : '';
      return `**${i.quantity || 1}x ${i.title}** \`$${unitDollars}\`${mods}`;
    })
    .join('\n');

  const subtotal = Number(order.subtotal || 0);
  const selectedCard = order.selectedCard || (userObj?.cards?.length ? userObj.cards[userObj.cards.length - 1] : null);
  const cardSummary = selectedCard
    ? formatCardLine(selectedCard)
    : '💳 **No card selected yet** (Choose a saved card or enter a new one when placing order)';

  const embed = new EmbedBuilder()
    .setColor(0x2ecc71)
    .setDescription(
      `🟠 **${order.storeName}** · Delivery\n` +
      `📍 **${order.deliveryAddress || 'Delivery Address'}**\n` +
      `────────────────────────\n` +
      `🛍️ **Your Cart**\n` +
      `${itemsText || '_No items found in cart_'}\n` +
      `────────────────────────\n` +
      `Subtotal \`$${subtotal.toFixed(2)}\` · Delivery \`TBD\` · Tax \`TBD\`\n` +
      `💰 **$${subtotal.toFixed(2)}**\n` +
      `────────────────────────\n` +
      `${cardSummary}`
    );

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`order_place:${order.orderId}`).setLabel('Place Order').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`order_cancel:${order.orderId}`).setLabel('Cancel').setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [buttons] };
}

function buildCardSelectorPayload(userId, orderId = 'none') {
  const userObj = getUser(userId);
  const order = orderId !== 'none' ? getPendingOrder(orderId) : null;
  const cartLine = order
    ? `🛍️ **Cart:** ${order.storeName} (${(order.items || []).length} item(s)) — **$${Number(order.subtotal || 0).toFixed(2)}**\n`
    : '';

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setDescription(
      `${cartLine}` +
      `💳 **Select a Card**\nSelect a card to pay with...`
    );

  const options = userObj.cards.slice(0, 24).map((c, idx) => ({
    label: `Card ending in ...${c.number.slice(-4)}`,
    description: `Exp ${c.expMM}/${c.expYY}`,
    value: `card_${idx}`,
  }));

  options.push({
    label: 'Enter a new card',
    description: 'Type card details manually',
    value: 'new_card',
  });

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`select_card:${orderId}`)
    .setPlaceholder('Select a card to pay with...')
    .addOptions(options);

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

function buildNewCardModal(customId) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle('Enter Card Details');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('number').setLabel('Card Number').setStyle(TextInputStyle.Short).setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('exp').setLabel('Expiration (MM/YY)').setStyle(TextInputStyle.Short).setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('cvv').setLabel('CVV').setStyle(TextInputStyle.Short).setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('zip').setLabel('Billing ZIP').setStyle(TextInputStyle.Short).setRequired(true)
    )
  );
  return modal;
}

function buildProfilePayload(userObj, discordUser) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setDescription(
      `👤 **${discordUser.username}'s Profile**\n` +
      `────────────────────────\n` +
      `🟢 **Active**\n` +
      `────────────────────────\n\n` +
      `💳 **Credits — ${userObj.credits}**\n` +
      `📦 **Orders — ${userObj.ordersCount}**\n` +
      `💰 **Balance — $${Number(userObj.balance).toFixed(2)}**\n` +
      `🗂️ **Cards — ${userObj.cards.length}**\n` +
      `⚡ **Rapid — ${userObj.rapid ? 'ON' : 'OFF'}**`
    );

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('prof_buy_credits').setLabel('Buy Credits').setEmoji('💰').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('prof_add_card').setLabel('Add Cards').setEmoji('💳').setStyle(ButtonStyle.Secondary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('prof_export_cards').setLabel('Export Cards').setEmoji('📤').setStyle(ButtonStyle.Secondary)
  );
  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('prof_remove_all').setLabel('Remove All').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('prof_settings').setLabel('Settings').setEmoji('⚙️').setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row1, row2, row3] };
}

// ============================================================================
// 4. CONFIG, SLASH COMMANDS & ORDER EXECUTION
// ============================================================================
const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const isAdmin = (id) => ADMIN_IDS.includes(id);

const WALLETS = {
  BTC:  process.env.WALLET_BTC  || 'NOT_SET',
  ETH:  process.env.WALLET_ETH  || 'NOT_SET',
  SOL:  process.env.WALLET_SOL  || 'NOT_SET',
  LTC:  process.env.WALLET_LTC  || 'NOT_SET',
  USDT: process.env.WALLET_USDT || 'NOT_SET',
};

const commands = [
  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('View your profile, credits, balance, and saved cards'),
  new SlashCommandBuilder()
    .setName('deposit')
    .setDescription('Deposit crypto to get credits and balance')
    .addNumberOption(o =>
      o.setName('amount').setDescription('USD amount (e.g. 25)').setRequired(true).setMinValue(1)
    )
    .addIntegerOption(o =>
      o.setName('credits').setDescription('Credits to grant (default: 1)').setRequired(false).setMinValue(1)
    ),
  new SlashCommandBuilder()
    .setName('addcard')
    .setDescription('Save a payment card')
    .addStringOption(o => o.setName('number').setDescription('Card number').setRequired(true))
    .addStringOption(o => o.setName('exp_mm').setDescription('Expiration month MM').setRequired(true))
    .addStringOption(o => o.setName('exp_yy').setDescription('Expiration year YY').setRequired(true))
    .addStringOption(o => o.setName('cvv').setDescription('CVV').setRequired(true))
    .addStringOption(o => o.setName('zip').setDescription('Billing ZIP').setRequired(true)),
  new SlashCommandBuilder()
    .setName('exportcard')
    .setDescription('Export your saved cards'),
  new SlashCommandBuilder()
    .setName('order')
    .setDescription('Preview your Uber Eats cart and place an order with a card')
    .addStringOption(o =>
      o.setName('link')
        .setDescription('Uber Eats cart or group order link')
        .setRequired(true)
    ),
].map(c => c.toJSON());

async function executeOrder(interaction, order, selectedCard) {
  if (!order) {
    return interaction.editReply({ content: '❌ Order expired or not found.', embeds: [], components: [] });
  }
  if (!selectedCard) {
    return interaction.editReply({ content: '❌ No card selected.', embeds: [], components: [] });
  }

  setPendingOrder(order.orderId, { ...order, selectedCard });

  const check = consumeOrderAllowance(interaction.user.id, order.subtotal || 0);
  if (!check.ok) {
    return interaction.editReply({ content: `❌ ${check.reason}`, embeds: [], components: [] });
  }

  const userObj = getUser(interaction.user.id);
  const ue = new UberEats({
    deviceType: 'android',
    proxy: process.env.PROXY_URL || null,
    streetAddress: userObj.address || '',
    city: userObj.city || '',
    state: userObj.state || '',
    postalCode: userObj.zip || '',
  });

  await ue.init();
  const res = await ue.fullCheckout(order.storeUuid, order.items, {
    card: selectedCard,
    cityName: userObj.city || '',
    address: {
      address1: userObj.address || order.deliveryAddress || '',
      title: userObj.address || order.deliveryAddress || '',
      subtitle: userObj.city && userObj.state ? `${userObj.city}, ${userObj.state}` : '',
    },
  });

  deletePendingOrder(order.orderId);
  const last4 = String(selectedCard.number || '').slice(-4) || '????';
  const placedMsg = `✅ Order placed for **${order.storeName}** using card ending in **...${last4}**! Draft ID: \`${res.draftUUID}\``;

  await interaction.editReply({
    content: placedMsg,
    embeds: [],
    components: [],
  });

  await interaction.user.send({ content: placedMsg }).catch(() => {});

  // Poll Getatext SMS for the Uber Eats tracker link and send it when received
  waitForUberEatsTracker(interaction, res.draftUUID).catch((err) => {
    console.error('Tracker notification failed:', err);
  });
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commands });
  console.log('Slash commands registered.');
});

client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      const { commandName } = interaction;

      if (commandName === 'profile') {
        const userObj = getUser(interaction.user.id);
        return interaction.reply({
          ...buildProfilePayload(userObj, interaction.user),
          flags: MessageFlags.Ephemeral,
        });
      }

      if (commandName === 'deposit') {
        const amount = interaction.options.getNumber('amount');
        const credits = interaction.options.getInteger('credits') ?? 1;
        const ticketId = crypto.randomBytes(4).toString('hex');
        createDepositTicket(ticketId, { userId: interaction.user.id, amount, credits });

        const menu = new StringSelectMenuBuilder()
          .setCustomId(`dep_coin:${ticketId}`)
          .setPlaceholder('Choose crypto...')
          .addOptions(
            { label: 'Bitcoin (BTC)', value: 'BTC' },
            { label: 'Ethereum (ETH)', value: 'ETH' },
            { label: 'Solana (SOL)', value: 'SOL' },
            { label: 'Litecoin (LTC)', value: 'LTC' },
            { label: 'Tether (USDT)', value: 'USDT' }
          );

        return interaction.reply({
          content: `Deposit **$${amount.toFixed(2)}** (${credits} credit(s)) — Ticket \`${ticketId}\`. Choose a coin:`,
          components: [new ActionRowBuilder().addComponents(menu)],
          flags: MessageFlags.Ephemeral,
        });
      }

      if (commandName === 'addcard') {
        saveCard(interaction.user.id, {
          number: interaction.options.getString('number'),
          expMM: interaction.options.getString('exp_mm'),
          expYY: interaction.options.getString('exp_yy'),
          cvv: interaction.options.getString('cvv'),
          zip: interaction.options.getString('zip'),
        });
        return interaction.reply({ content: '✅ Card saved.', flags: MessageFlags.Ephemeral });
      }

      if (commandName === 'exportcard') {
        const cards = getUser(interaction.user.id).cards;
        if (!cards.length) {
          return interaction.reply({ content: 'No cards saved.', flags: MessageFlags.Ephemeral });
        }
        const lines = cards
          .map((c, i) => `#${i + 1}: \`${c.number}|${c.expMM}|${c.expYY}|${c.cvv}|${c.zip}\``)
          .join('\n');
        return interaction.reply({ content: lines, flags: MessageFlags.Ephemeral });
      }

      if (commandName === 'order') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const link = interaction.options.getString('link');
        const userObj = getUser(interaction.user.id);
        const orderId = crypto.randomBytes(4).toString('hex');

        const ue = new UberEats({
          deviceType: 'android',
          proxy: process.env.PROXY_URL || null,
          streetAddress: userObj.address || '',
          city: userObj.city || '',
          state: userObj.state || '',
          postalCode: userObj.zip || '',
        });
        await ue.init();

        const fallbackAddress = userObj.address
          ? `${userObj.address}, ${userObj.city}, ${userObj.state} ${userObj.zip}`.trim()
          : 'Delivery Address';

        const cartPreview = await fetchCartPreviewData(ue, link, fallbackAddress);
        const defaultCard = userObj.cards.length ? userObj.cards[userObj.cards.length - 1] : null;

        const orderData = {
          orderId,
          userId: interaction.user.id,
          ...cartPreview,
          selectedCard: defaultCard,
        };
        setPendingOrder(orderId, orderData);

        return interaction.editReply(buildOrderPreviewPayload(orderData, userObj));
      }
    }

    if (interaction.isButton()) {
      const id = interaction.customId;

      if (id === 'prof_buy_credits') {
        return interaction.reply({
          content: 'Use `/deposit amount:<usd> credits:<count>` to start a crypto deposit.',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (id === 'prof_add_card') {
        return interaction.showModal(buildNewCardModal('modal_new_card:none'));
      }

      if (id === 'prof_export_cards') {
        const cards = getUser(interaction.user.id).cards;
        if (!cards.length) {
          return interaction.reply({ content: 'No cards saved.', flags: MessageFlags.Ephemeral });
        }
        return interaction.reply({
          content: cards.map((c, i) => `#${i + 1}: \`${c.number}|${c.expMM}|${c.expYY}|${c.cvv}|${c.zip}\``).join('\n'),
          flags: MessageFlags.Ephemeral,
        });
      }

      if (id === 'prof_remove_all') {
        removeAllCards(interaction.user.id);
        return interaction.update(buildProfilePayload(getUser(interaction.user.id), interaction.user));
      }

      if (id === 'prof_settings') {
        const u = getUser(interaction.user.id);
        updateUser(interaction.user.id, { rapid: !u.rapid });
        return interaction.update(buildProfilePayload(getUser(interaction.user.id), interaction.user));
      }

      if (id.startsWith('order_cancel:')) {
        const orderId = id.split(':')[1];
        deletePendingOrder(orderId);
        return interaction.update({ content: 'Order cancelled.', embeds: [], components: [] });
      }

      if (id.startsWith('order_place:')) {
        const orderId = id.split(':')[1];
        const order = getPendingOrder(orderId);
        if (!order) {
          return interaction.reply({ content: 'Order expired.', flags: MessageFlags.Ephemeral });
        }
        return interaction.update(buildCardSelectorPayload(interaction.user.id, orderId));
      }

      if (id.startsWith('dep_paid:')) {
        const [, ticketId, coin] = id.split(':');
        const btn = new ButtonBuilder()
          .setCustomId(`dep_approve:${ticketId}`)
          .setLabel('Approve Deposit')
          .setStyle(ButtonStyle.Success);
        await interaction.channel.send({
          content: `Deposit \`${ticketId}\` (${coin}) marked paid by <@${interaction.user.id}>.`,
          components: [new ActionRowBuilder().addComponents(btn)],
        });
        return interaction.update({ content: 'Submitted for admin confirmation.', components: [] });
      }

      if (id.startsWith('dep_approve:')) {
        if (!isAdmin(interaction.user.id)) {
          return interaction.reply({ content: 'Admins only.', flags: MessageFlags.Ephemeral });
        }
        const ticketId = id.split(':')[1];
        const ticket = completeDepositTicket(ticketId);
        if (!ticket) {
          return interaction.reply({ content: 'Already processed.', flags: MessageFlags.Ephemeral });
        }
        const updated = addBalanceAndCredits(ticket.userId, ticket.amount, ticket.credits);
        return interaction.update({
          content: `✅ Credited <@${ticket.userId}>: +$${ticket.amount.toFixed(2)} balance, +${ticket.credits} credit(s) (Total credits: ${updated.credits}).`,
          components: [],
        });
      }
    }

    if (interaction.isStringSelectMenu()) {
      if (interaction.customId.startsWith('dep_coin:')) {
        const [, ticketId] = interaction.customId.split(':');
        const coin = interaction.values[0];
        const paidBtn = new ButtonBuilder()
          .setCustomId(`dep_paid:${ticketId}:${coin}`)
          .setLabel('I Have Paid')
          .setStyle(ButtonStyle.Success);
        return interaction.update({
          content: `Send **${coin}** to:\n\`\`\`\n${WALLETS[coin]}\n\`\`\`\nTicket: \`${ticketId}\``,
          components: [new ActionRowBuilder().addComponents(paidBtn)],
        });
      }

      if (interaction.customId.startsWith('select_card:')) {
        const orderId = interaction.customId.split(':')[1];
        const choice = interaction.values[0];

        if (choice === 'new_card') {
          return interaction.showModal(buildNewCardModal(`modal_new_card:${orderId}`));
        }

        const idx = Number(choice.replace('card_', ''));
        const card = getUser(interaction.user.id).cards[idx];
        const order = getPendingOrder(orderId);
        await interaction.deferUpdate();
        return executeOrder(interaction, order, card);
      }
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_new_card:')) {
      const orderId = interaction.customId.split(':')[1];
      const [mm, yy] = interaction.fields.getTextInputValue('exp').split('/');
      const card = {
        number: interaction.fields.getTextInputValue('number'),
        expMM: mm || '01',
        expYY: yy || '28',
        cvv: interaction.fields.getTextInputValue('cvv'),
        zip: interaction.fields.getTextInputValue('zip'),
      };
      saveCard(interaction.user.id, card);

      if (orderId && orderId !== 'none') {
        const order = getPendingOrder(orderId);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return executeOrder(interaction, order, card);
      }
      return interaction.reply({ content: '✅ Card saved.', flags: MessageFlags.Ephemeral });
    }
  } catch (err) {
    console.error(err);
    const text = `❌ ${err.message}`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: text, embeds: [], components: [] }).catch(() => {});
    } else {
      await interaction.reply({ content: text, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
});

client.login(process.env.DISCORD_TOKEN);
