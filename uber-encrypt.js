function buildBraintreeToken(card = {}) {
  return {
    cardNumber: Buffer.from(String(card.number || '')).toString('base64'),
    expirationMonth: Buffer.from(String(card.expMM || '')).toString('base64'),
    expirationYear: Buffer.from(String(card.expYY || '')).toString('base64'),
    cvv: Buffer.from(String(card.cvv || '')).toString('base64'),
  };
}

module.exports = { buildBraintreeToken };
