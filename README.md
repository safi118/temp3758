# Discord Ordering Bot Bundle (v2 — Cart Preview + Card Selection)

## What Changed in v2
- `/order` now extracts cart/menu items across multiple possible shapes (`cart.items`, `cartItems`, `items`, `ssrMenuItems`, `menuItems`, or `ue.getCart(link)` if defined on your `UberEats` class), normalizes prices, and shows the cart items, subtotal, and active/saved card right inside the order preview card before placing the order.
- Clicking **Place Order** opens the **Select a Card** menu (showing the cart summary plus saved cards and **Enter a new card**), and submitting a new card or choosing a saved card completes the order with that card.

## Files Included
- `index.js`: All-in-one bot including `GetatextClient` (using `process.env.GETATEXT_API_KEY`), JSON persistence (`db.json` or `DB_PATH`), slash commands (`/profile`, `/deposit`, `/addcard`, `/exportcard`, `/order`), buttons, select menus, modals, and `UberEats` checkout integration.
- `package.json`: Dependencies (`discord.js`, `dotenv`) and `npm start` script.
- `.env.example`: Environment variable template.
