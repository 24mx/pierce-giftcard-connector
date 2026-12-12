export type LoyaltyAmount = {
  centAmount: number;
  currencyCode: string;
};

export type LoyaltyBalanceRequest = {
  /** The commercetools id of the cart's customer account; loyalty finds the person it belongs to. */
  accountId: string;
  currencyCode: string;
  /**
   * Naming a cart additionally asks what that cart would accept. Both or neither: the backend
   * answers half a pair with a 400 rather than guessing which half was meant.
   */
  cartId?: string;
  /** The cart's total, in minor units of `currencyCode` — the ceiling the cap is measured against. */
  cartTotal?: number;
  /** When the checkout session this quote runs under expires; recorded on the cart's open hold. */
  sessionExpiresAt?: string;
};

/** The largest reservation this cart would accept, in points and in the balance's own currency. */
export type LoyaltyCap = {
  maxPoints: number;
  maxCents: number;
};

export type LoyaltyBalanceResponse = {
  points: number;
  amount: LoyaltyAmount;
  /** Local currency units per 1 EUR — converts slider positions without a request per tick. */
  rateToEur: number;
  /** Present only when the request named a cart. See GiftcardCap in the loyalty backend. */
  cap?: LoyaltyCap;
  /**
   * Points already committed to this cart's own open reservation, if it has one - a real `0` when
   * the request named a cart with none, absent (not `0`) when no cart was named at all. The ledger is
   * the authority on what is committed; the cart's denomination field is only its projection.
   */
  openHoldPoints?: number;
  /**
   * Whether that same open reservation is currently locked for final submission (see
   * LoyaltyClient#lock) - a real `false` when the request named a cart with an unlocked or no
   * open hold, absent when no cart was named at all. Present so a caller can tell its own
   * already-finalized redemption apart from one it has not finalized yet.
   */
  openHoldLocked?: boolean;
};

export type LoyaltyHoldRequest = {
  /** The commercetools id of the cart's customer account, as in LoyaltyBalanceRequest. */
  accountId: string;
  /** The UUID this connector minted for the redemption and writes onto the cart; the hold's idempotency key. */
  redemptionId: string;
  cartId: string;
  /** A caller-priced amount the backend converts back into points. Exactly one of this and `points`. */
  amount?: LoyaltyAmount;
  /** Exactly these points, priced by the backend in `currencyCode` (returned as the response's `amount`). */
  points?: number;
  currencyCode?: string;
  /**
   * The cart total this reservation is measured against. The backend keeps EUR 1 of every order
   * payable by a non-points method and enforces that floor itself, so the rule no longer depends on
   * this connector's arithmetic being right.
   */
  cartTotal: LoyaltyAmount;
  /** When the checkout session this hold is taken under expires; the backend's sweep waits for it. */
  sessionExpiresAt?: string;
};

/** Shared by hold and void: the points touched plus the resulting spendable balance. */
export type LoyaltyHoldResponse = {
  redemptionId: string;
  points: number;
  balance: number;
  /** Set only for a hold named in points: the amount to put on the cart, rounded down by the backend. */
  amount?: LoyaltyAmount;
};

export type LoyaltyVoidRequest = {
  redemptionId: string;
};

export type LoyaltyReleaseRequest = {
  redemptionId: string;
};

/**
 * How the backend's release ended. VOIDED: the discount is off the cart and the points are back.
 * CAPTURED: an order carries the discount, the points stay spent. AWAITING_ORDER: the cart already
 * became an order the backend cannot see yet, the points stay withheld until it can.
 */
export type LoyaltyReleaseOutcome = 'VOIDED' | 'CAPTURED' | 'AWAITING_ORDER';

export type LoyaltyReleaseResponse = {
  redemptionId: string;
  outcome: LoyaltyReleaseOutcome;
  balance: number;
};

/**
 * Locks a reservation against being voided-and-recreated, right before a checkout's final
 * submission. See LoyaltyClient#lock for why this exists.
 */
export type LoyaltyLockRequest = {
  redemptionId: string;
};

/** Error body returned by the loyalty backend for every non-2xx response. */
export type LoyaltyErrorResponse = {
  error?: string;
  /**
   * The backend's refusal code (e.g. `redemption.card_floor_breached`), on every refusal it answers
   * with; a code never changes, so a client branches on it and not on the status alone.
   */
  reason?: string;
  /** Present only on the /hold 409 for "this cart already has a different open reservation". */
  existingRedemptionId?: string;
  /** Present only on the /void or /release 409 for "this reservation is locked for final submission". */
  lockedUntil?: string;
};
