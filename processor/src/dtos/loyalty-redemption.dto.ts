import { Static, Type } from '@sinclair/typebox';
import { AmountSchema } from './operations/payment-intents.dto';

export const ErrorSchema = Type.Object({
  code: Type.String(),
  message: Type.String(),
});

const StatusSchema = Type.Object({
  state: Type.String(),
  errors: Type.Optional(ErrorSchema),
});

export const BalanceResponseSchema = Type.Object({
  status: StatusSchema,
  amount: AmountSchema,
  points: Type.Number(),
  // The redemption id the cart already carries, if any - null otherwise. Lets a caller
  // reconstruct "a redemption is active" state after losing it client-side (e.g. a page refresh
  // mid-checkout) without reading commercetools itself.
  openRedemptionId: Type.Union([Type.String(), Type.Null()]),
  // The redeemable cap for THIS cart (balance capped by what the cart still asks for and the card
  // floor) and the precise cents-per-point rate in `amount.currencyCode` - not the full spendable
  // balance `points` reports above. Both come from the same call as the balance, so `maxPoints: 0`
  // says exactly one thing: nothing is redeemable against this cart right now.
  maxPoints: Type.Number(),
  rate: Type.Number(),
  // How many points openRedemptionId's own reservation covers, or null when openRedemptionId is
  // null. Lets a caller restore a slider's position after losing it client-side (e.g. a page
  // refresh), which openRedemptionId alone cannot do - it names which redemption is open, not how
  // much of it there is.
  openRedemptionPoints: Type.Union([Type.Number(), Type.Null()]),
  // Whether openRedemptionId's own reservation is currently locked for final submission
  // (see FinalizeRequestSchema below), or null when the backend hasn't shipped this field yet.
  openRedemptionLocked: Type.Union([Type.Boolean(), Type.Null()]),
  // The cart's total before the loyalty discount, in minor units of `amount.currencyCode`: the total the
  // cap is measured on, passed through from the loyalty backend (the connector computes no total). Lets
  // a caller price a points preview against the cart as it was before any points. Null when the backend
  // hasn't shipped this field yet.
  cartTotalCents: Type.Union([Type.Number(), Type.Null()]),
});

// Exactly one of the two names the redemption. `redeemPoints` reserves exactly those points and lets the
// loyalty backend price them in the cart's currency; `redeemAmount` is a caller-priced amount the backend
// converts back into points, which can land a point off in a currency worth more than a EUR cent per
// minor unit (GBP, CHF). Both present is a 400 InvalidRedeemRequest.
export const RedeemRequestSchema = Type.Object({
  code: Type.String(),
  redeemAmount: Type.Optional(AmountSchema),
  redeemPoints: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const RedeemResponseSchema = Type.Object({
  result: Type.String(),
  // The UUID this connector minted and put on the cart - the hold's
  // key in the loyalty backend, and the id /finalize and /release take.
  redemptionId: Type.String(),
  points: Type.Number(),
  // What commercetools actually took off the cart's gross total once the redemption was on it.
  // Always equals the requested amount on a 200: anything else is a 409 DiscountNotApplied instead.
  appliedAmount: AmountSchema,
});

export const BalanceRequestSchema = Type.Object({
  code: Type.String(),
});

export const FinalizeRequestSchema = Type.Object({
  redemptionId: Type.String(),
});

export const FinalizeResponseSchema = Type.Object({
  result: Type.String(),
});

/** Takes the redemption off the cart and gives the points back; the storefront's "remove points" action. */
export const ReleaseRequestSchema = Type.Object({
  redemptionId: Type.String(),
});

export const ReleaseResponseSchema = Type.Object({
  result: Type.String(),
});

export type RedeemRequestDTO = Static<typeof RedeemRequestSchema>;
export type RedeemResponseDTO = Static<typeof RedeemResponseSchema>;
export type BalanceRequestSchemaDTO = Static<typeof BalanceRequestSchema>;
export type BalanceResponseSchemaDTO = Static<typeof BalanceResponseSchema>;
export type FinalizeRequestDTO = Static<typeof FinalizeRequestSchema>;
export type FinalizeResponseDTO = Static<typeof FinalizeResponseSchema>;
export type ReleaseRequestDTO = Static<typeof ReleaseRequestSchema>;
export type ReleaseResponseDTO = Static<typeof ReleaseResponseSchema>;
