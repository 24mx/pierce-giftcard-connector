import {
  Cart,
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentService,
  ErrorGeneral,
  healthCheckCommercetoolsPermissions,
  statusHandler,
} from '@commercetools/connect-payments-sdk';
import { randomUUID } from 'crypto';
import {
  CancelPaymentRequest,
  CapturePaymentRequest,
  PaymentProviderModificationResponse,
  RefundPaymentRequest,
  ReversePaymentRequest,
  StatusResponse,
} from './types/operation.type';
import { AmountSchemaDTO } from '../dtos/operations/payment-intents.dto';
import {
  BalanceResponseSchemaDTO,
  FinalizeRequestDTO,
  FinalizeResponseDTO,
  RedeemRequestDTO,
  RedeemResponseDTO,
  ReleaseRequestDTO,
  ReleaseResponseDTO,
} from '../dtos/loyalty-redemption.dto';
import { getConfig } from '../config/config';
import { appLogger, paymentSDK } from '../payment-sdk';
import { AbstractGiftCardService } from './abstract-giftcard.service';
import { LoyaltyAPI } from '../clients/loyalty.client';
import { LoyaltyHoldResponse } from '../clients/types/loyalty.client.type';
import { LoyaltyApiError } from '../errors/loyalty-api.error';
import { getCartIdFromContext, getCtSessionIdFromContext } from '../libs/fastify/context/context';
import { MockCustomError } from '../errors/mock-api.error';
import { BalanceConverter } from './converters/balance-converter';
import { CartRedemption } from '../redemption/cart-redemption';
import { SessionExpiryClient } from '../clients/session-expiry.client';
import { CustomerAccountClient } from '../clients/customer-account.client';
import packageJSON from '../../package.json';
import { log } from '../libs/logger';

export type LoyaltyRedemptionServiceOptions = {
  ctCartService: CommercetoolsCartService;
  ctPaymentService: CommercetoolsPaymentService;
  ctOrderService: CommercetoolsOrderService;
  cartRedemption: CartRedemption;
  accounts: CustomerAccountClient;
  sessions: SessionExpiryClient;
};

/**
 * Spends loyalty points as a cart discount. A redemption is a hold in the loyalty backend (which debits
 * the points at once) plus its representation on the cart ({@link CartRedemption}), which makes
 * commercetools take the amount off. No Payment is created: the card leg covers whatever the
 * discounted cart still asks for.
 *
 * Order matters in redeem(): hold first, cart second. A hold whose cart write failed costs the customer
 * their points until the void here (or the backend's sweep) gives them back - recoverable. A cart
 * discount with no hold behind it is goods sold for points nobody debited - not recoverable, and what
 * the backend's coverage audit exists to catch.
 */
export class LoyaltyRedemptionService extends AbstractGiftCardService {
  private readonly cartRedemption: CartRedemption;
  private readonly accounts: CustomerAccountClient;
  private readonly sessions: SessionExpiryClient;
  private readonly balanceConverter = new BalanceConverter();

  constructor(opts: LoyaltyRedemptionServiceOptions) {
    super(opts.ctCartService, opts.ctPaymentService, opts.ctOrderService);
    this.cartRedemption = opts.cartRedemption;
    this.accounts = opts.accounts;
    this.sessions = opts.sessions;
  }

  async status(): Promise<StatusResponse> {
    const handler = await statusHandler({
      timeout: getConfig().healthCheckTimeout,
      log: appLogger,
      checks: [
        healthCheckCommercetoolsPermissions({
          // manage_orders covers the cart updates, view_customers whether the points owner's e-mail is verified; the
          // payment-intents route keeps its own scopes.
          requiredPermissions: [
            'manage_orders',
            'view_customers',
            'view_sessions',
            'view_api_clients',
            'introspect_oauth_tokens',
            'manage_checkout_payment_intents',
          ],
          ctAuthorizationService: paymentSDK.ctAuthorizationService,
          projectKey: getConfig().projectKey,
        }),
        // The loyalty backend exposes no health endpoint yet, so this only asserts that the
        // connector knows where to reach it. Upgrade to a real probe once one exists.
        async () => {
          const loyaltyApiUrl = getConfig().loyaltyApiUrl;
          if (!loyaltyApiUrl) {
            return {
              name: 'Loyalty API configuration',
              status: 'DOWN',
              message: 'LOYALTY_API_URL is not configured, the connector cannot reach the points ledger',
              details: {},
            };
          }
          return {
            name: 'Loyalty API configuration',
            status: 'UP',
            details: { loyaltyApiUrl, authenticated: Boolean(getConfig().loyaltyApiKey) },
          };
        },
      ],
      metadataFn: async () => ({ name: packageJSON.name, description: packageJSON.description }),
    })();
    return handler.body;
  }

  /**
   * The `code` field is ignored: the loyalty account is the cart customer and the currency is the
   * cart's. The connector only names the cart: the backend reads it in commercetools and measures the
   * cap against its undiscounted total itself, adding back the redemption the cart may already carry,
   * so a shopper changing their mind sees the full range again. No total is computed here - a cart
   * whose points discount commercetools capped at its total owes 0, and still gets its quote.
   */
  async balance(_code: string): Promise<BalanceResponseSchemaDTO> {
    const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    const accountId = this.getLoyaltyAccountId(cart);
    try {
      const result = await LoyaltyAPI().balance({
        accountId,
        currencyCode: cart.totalPrice.currencyCode,
        cartId: cart.id,
        sessionExpiresAt: await this.currentSessionExpiry(),
      });
      if (!result.cap) {
        // We named a cart, so the backend owes a cap. Reporting 0 instead would be indistinguishable
        // from a shopper with nothing left to redeem.
        throw new MockCustomError({
          message: 'the loyalty service did not quote a cap for this cart',
          code: 500,
          key: 'GenericError',
        });
      }
      return this.balanceConverter.convert(result, this.cartRedemption.carriedBy(cart), result.cap);
    } catch (e) {
      throw this.toConnectorError(e, accountId);
    }
  }

  /**
   * Named in points (`redeemPoints`), the backend reserves exactly those points and prices them in the
   * cart's currency, and that priced amount is what goes on the cart - the shopper is debited exactly
   * what they picked. Named in an amount (`redeemAmount`, kept for callers that have not moved yet), the
   * amount goes on the cart and the backend converts it back into points.
   */
  async redeem(opts: { data: RedeemRequestDTO }): Promise<RedeemResponseDTO> {
    const { redeemAmount, redeemPoints } = opts.data;
    if ((redeemAmount === undefined) === (redeemPoints === undefined)) {
      throw new MockCustomError({
        message: 'exactly one of redeemAmount and redeemPoints must be given',
        code: 400,
        key: 'InvalidRedeemRequest',
      });
    }
    // Refused before anything is read or held: an amount the cart representation cannot carry.
    if (redeemAmount) {
      this.cartRedemption.assertApplicable(redeemAmount);
    }
    let cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    if (!redeemAmount) {
      // The points path learns its amount only from the hold, but a currency the representation cannot
      // carry at all can be refused now, before the ledger is touched.
      this.cartRedemption.assertCurrency(cart.totalPrice.currencyCode);
    }
    const accountId = this.getLoyaltyAccountId(cart);
    await this.assertEmailVerified(accountId);

    // A previous redeem on this cart is replaced, never stacked: the backend allows one open hold per
    // cart, and the field can only hold one redemption anyway. The backend releases it (discount off
    // the cart first, points back only then; a lock aborts before anything moved), and the cart is
    // read again, so the amount applied below is measured on the cart without the old discount.
    const carried = this.cartRedemption.carriedBy(cart);
    if (carried) {
      try {
        await this.releaseOrAbort(carried);
      } catch (e) {
        if (!(e instanceof LoyaltyApiError && e.status === 404)) {
          throw e;
        }
        // The backend holds nothing for the carried discount (as on remove): there are no points to give
        // back, so taking the stale discount off is all that is left before the new hold.
        await this.cartRedemption.clear(cart, carried);
      }
      cart = await this.ctCartService.getCart({ id: cart.id });
    }

    // Asked only for its refusal: a cart a card payment already covers (Success or Pending charge or
    // authorization) is refused before the ledger is touched, since points would only shrink a cart that
    // is paid for. Without the old discount the cart owes more than 0, so the capped cart never reaches it.
    await this.ctCartService.getPaymentAmount({ cart });

    const redemptionId = randomUUID();
    let hold: LoyaltyHoldResponse;
    try {
      // No cart total goes with the hold: the backend measures the EUR 1 card floor against the cart it
      // reads in commercetools.
      hold = await LoyaltyAPI().hold({
        accountId,
        redemptionId,
        cartId: cart.id,
        ...(redeemAmount
          ? { amount: redeemAmount }
          : { points: redeemPoints, currencyCode: cart.totalPrice.currencyCode }),
        sessionExpiresAt: await this.currentSessionExpiry(),
      });
    } catch (e) {
      // Nothing is on the cart yet, so an uncertain hold (timeout, 5xx) leaves at worst a hold the
      // backend's sweep releases at TTL - never a discount without a hold.
      throw this.toConnectorError(e, accountId);
    }
    const amount = redeemAmount ?? (await this.pricedOrVoid(hold, redemptionId));

    let applied: number;
    try {
      applied = await this.cartRedemption.apply(cart, redemptionId, amount);
    } catch (e) {
      // The write may have reached commercetools before the failure surfaced, so only the backend's
      // clear-first release is safe here.
      await this.releaseQuietly(redemptionId, 'writeFailed');
      throw e;
    }

    if (applied !== amount.centAmount) {
      // A stopping promotion above the loyalty discount, a currency the representation is not set up
      // in, or a cart too small for the amount: commercetools did not do what the hold assumed, so undo
      // both sides rather than leave points spent against a partial discount.
      await this.releaseQuietly(redemptionId, 'discountNotApplied');
      throw new MockCustomError({
        message: `commercetools applied ${applied} of the requested ${amount.centAmount} ${amount.currencyCode}`,
        code: 409,
        key: 'DiscountNotApplied',
      });
    }

    return {
      result: 'Success',
      redemptionId,
      points: hold.points,
      appliedAmount: { centAmount: applied, currencyCode: amount.currencyCode },
    };
  }

  /**
   * The storefront's "remove points". The session proves the caller owns THIS cart and nothing else,
   * so a redemption id the cart does not carry is refused before the ledger is touched - releasing it
   * would strip someone else's checkout of the hold behind its discount. The backend then takes the
   * discount off and gives the points back (a lock conflict refuses before anything moved).
   */
  async release(opts: { data: ReleaseRequestDTO }): Promise<ReleaseResponseDTO> {
    const cart = await this.ctCartService.getCart({ id: getCartIdFromContext() });
    if (this.cartRedemption.carriedBy(cart) !== opts.data.redemptionId) {
      throw new MockCustomError({
        message: 'this cart does not carry the given redemption',
        code: 404,
        key: 'RedemptionNotOnCart',
      });
    }
    try {
      await this.releaseOrAbort(opts.data.redemptionId);
    } catch (e) {
      if (!(e instanceof LoyaltyApiError && e.status === 404)) {
        throw e;
      }
      // The backend holds nothing for this discount, so there are no points to give back: taking the
      // discount off is all that is left, and it cannot hand anything away.
      await this.cartRedemption.clear(cart, opts.data.redemptionId);
    }
    return { result: 'Success' };
  }

  /**
   * Called by the storefront right before it submits the checkout's final payment, so a second tab
   * cannot void-and-recreate this reservation while a card leg elsewhere may already have read its
   * amount (see the loyalty backend's RedemptionHoldService#lockForFinalization). A 409 fails the
   * checkout: with the backend's refusal code redemption.card_floor_breached the cart shrank since
   * the points were applied and they would leave less than EUR 1 for the card (CardFloorBreached,
   * the shopper applies points again); any other 409 is a competing finalize or release in flight
   * (FinalizationInProgress). Anything else is logged and swallowed - the reservation itself still
   * stands or has already resolved on its own.
   */
  async finalize(opts: { data: FinalizeRequestDTO }): Promise<FinalizeResponseDTO> {
    try {
      await LoyaltyAPI().lock({ redemptionId: opts.data.redemptionId });
    } catch (e) {
      if (e instanceof LoyaltyApiError && e.status === 409) {
        if (e.body?.reason === 'redemption.card_floor_breached') {
          throw new MockCustomError({
            message: `the cart changed since the points of reservation ${opts.data.redemptionId} were applied: less than EUR 1 would be left for the card, apply points again`,
            code: 409,
            key: 'CardFloorBreached',
          });
        }
        throw new MockCustomError({
          message: 'this reservation is already being finalized elsewhere',
          code: 409,
          key: 'FinalizationInProgress',
        });
      }
      log.error('Could not lock the loyalty reservation for final submission; proceeding without it.', {
        redemptionId: opts.data.redemptionId,
        action: 'finalize',
        error: e instanceof LoyaltyApiError ? e.message : String(e),
      });
    }
    return { result: 'Success' };
  }

  // No Payment exists in this integration, so commercetools has nothing to route here. A call arriving
  // anyway means something is wired up that should not be; it stays an alarm rather than a silent no-op.
  async capturePayment(request: CapturePaymentRequest): Promise<PaymentProviderModificationResponse> {
    throw this.unsupported('capture', request.payment?.id);
  }

  async cancelPayment(request: CancelPaymentRequest): Promise<PaymentProviderModificationResponse> {
    throw this.unsupported('cancel', request.payment?.id);
  }

  async refundPayment(request: RefundPaymentRequest): Promise<PaymentProviderModificationResponse> {
    throw this.unsupported('refund', request.payment?.id);
  }

  async reversePayment(request: ReversePaymentRequest): Promise<PaymentProviderModificationResponse> {
    throw this.unsupported('reverse', request.payment?.id);
  }

  private unsupported(operation: string, paymentId: string | undefined): Error {
    return new ErrorGeneral('operation not supported', {
      fields: { pspReference: paymentId },
      privateMessage: `this connector creates no Payment, so ${operation} has nothing to act on`,
    });
  }

  /**
   * The amount a points hold was priced at, checked against the cart representation. Nothing is on the
   * cart yet, so a hold this connector cannot put on the cart is voided at once rather than released:
   * there is no discount to take off first, and the points go straight back.
   */
  private async pricedOrVoid(hold: LoyaltyHoldResponse, redemptionId: string): Promise<AmountSchemaDTO> {
    if (!hold.amount) {
      await this.voidQuietly(redemptionId, 'unpricedHold');
      throw new MockCustomError({
        message: 'the loyalty service did not price the points hold',
        code: 500,
        key: 'GenericError',
      });
    }
    try {
      this.cartRedemption.assertApplicable(hold.amount);
      return hold.amount;
    } catch (e) {
      await this.voidQuietly(redemptionId, 'amountNotDecomposable');
      throw e;
    }
  }

  /** Expiry of the checkout session this request runs under; undefined when unknown (sent as absent). */
  private async currentSessionExpiry(): Promise<string | undefined> {
    let sessionId: string | undefined;
    try {
      sessionId = getCtSessionIdFromContext();
    } catch {
      sessionId = undefined;
    }
    return (await this.sessions.expiryOf(sessionId ?? '')) ?? undefined;
  }

  /**
   * Loyalty is told the customer account the cart belongs to and finds the person it belongs to
   * itself (decision-15). A guest cart (no customerId) is refused however plausible its email looks:
   * the session only proves the caller owns this cart, and a guest can write any address onto it.
   */
  private getLoyaltyAccountId(cart: Cart): string {
    if (!cart.customerId) {
      throw this.customerNotIdentified();
    }
    return cart.customerId;
  }

  /**
   * Points are spent only by an account whose e-mail commercetools has verified: loyalty finds the
   * person by that e-mail and does not verify it itself yet (TASK-527), so an unconfirmed address could
   * be someone else's. Asked before anything is released or held. The balance stays readable. An e-mail
   * changed between this read and the hold is not seen: a window of one request, closed only by
   * loyalty's own rule.
   */
  private async assertEmailVerified(accountId: string): Promise<void> {
    const verified = await this.accounts.emailVerified(accountId);
    if (verified === null) {
      throw this.customerNotIdentified();
    }
    if (!verified) {
      throw new MockCustomError({
        message: 'the e-mail of the customer account is not verified, its loyalty points cannot be spent yet',
        code: 403,
        key: 'CustomerEmailNotVerified',
      });
    }
  }

  private customerNotIdentified(): MockCustomError {
    return new MockCustomError({
      message: 'the cart belongs to no customer account, loyalty points cannot be identified',
      code: 400,
      key: 'CustomerNotIdentified',
    });
  }

  /**
   * Releases a redemption through the backend and insists that it really went back: a lock refuses
   * with FinalizationInProgress, and an outcome other than VOIDED means an order already carries the
   * discount - the caller must not go on as if the cart were free of it. A backend 404 (no such hold)
   * is rethrown as is, for the caller to decide; any other failure fails the operation, leaving the
   * cart and the hold exactly as they were.
   */
  private async releaseOrAbort(redemptionId: string): Promise<void> {
    let outcome: string;
    try {
      outcome = (await LoyaltyAPI().release({ redemptionId })).outcome;
    } catch (e) {
      if (e instanceof LoyaltyApiError && e.status === 409 && e.body?.lockedUntil) {
        throw new MockCustomError({
          message: 'this reservation is being finalized elsewhere and cannot be changed right now',
          code: 409,
          key: 'FinalizationInProgress',
        });
      }
      if (e instanceof LoyaltyApiError && e.status === 404) {
        throw e;
      }
      throw this.toConnectorError(e);
    }
    if (outcome !== 'VOIDED') {
      throw new MockCustomError({
        message: `the redemption already reached an order (${outcome}), it cannot be released`,
        code: 409,
        key: 'GenericError',
      });
    }
  }

  /**
   * Undoes a hold whose cart write failed or did not apply. Best effort: if the backend cannot release
   * it now, the hold stays open and the backend's sweep releases it (cart first) later - the points are
   * withheld meanwhile, never handed back against a discount.
   */
  private async releaseQuietly(redemptionId: string, action: string): Promise<void> {
    try {
      await LoyaltyAPI().release({ redemptionId });
    } catch (e) {
      log.error('Could not release the loyalty reservation: the backend sweep releases it later.', {
        redemptionId,
        action,
        error: e instanceof LoyaltyApiError ? e.message : String(e),
      });
    }
  }

  /** Gives back a hold that never reached the cart. Best effort, like releaseQuietly: the sweep is the backstop. */
  private async voidQuietly(redemptionId: string, action: string): Promise<void> {
    try {
      await LoyaltyAPI().voidHold({ redemptionId });
    } catch (e) {
      log.error('Could not void the loyalty reservation: the backend sweep releases it later.', {
        redemptionId,
        action,
        error: e instanceof LoyaltyApiError ? e.message : String(e),
      });
    }
  }

  /**
   * Maps a loyalty backend failure onto the error taxonomy the storefront understands. Anything that
   * is not a backend rejection is a service failure: the caller must fail the operation rather than
   * assume anything about the ledger.
   */
  private toConnectorError(e: unknown, accountId?: string): Error {
    if (!(e instanceof LoyaltyApiError)) {
      return e instanceof Error ? e : new Error(String(e));
    }
    switch (e.status) {
      case 400:
        return new MockCustomError({
          message: 'cart and loyalty currency do not match',
          code: 400,
          key: 'CurrencyNotMatch',
        });
      case 404:
        // Only balance and hold come here with a 404, and both name the account: commercetools no
        // longer has it, so there is no one to spend the points for. A wrong loyaltyApiUrl or a proxy
        // answering 404 looks the same to the shopper, so it is logged.
        log.warn('Loyalty answered 404 for the cart account; refused as CustomerNotIdentified.', {
          accountId,
          error: e.message,
        });
        return this.customerNotIdentified();
      case 409:
        if (e.body?.existingRedemptionId) {
          return new MockCustomError({
            message: 'the cart already has an open reservation',
            code: 409,
            key: 'CartAlreadyHeld',
          });
        }
        return new MockCustomError({
          message: 'not enough loyalty points to cover the requested amount',
          code: 409,
          key: 'InsufficientFunds',
        });
      default:
        return new MockCustomError({
          message: 'the loyalty service is currently not available',
          code: 500,
          key: 'GenericError',
        });
    }
  }
}
