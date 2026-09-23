export function chooseCheckout(flags) {
  if (flags.isEnabled("checkout-v2")) {
    return "new-checkout";
  }
  return "old-checkout";
}

export function chooseReceipt(flags) {
  return flags.variation("legacy-receipt", "on") ? "legacy" : "current";
}
