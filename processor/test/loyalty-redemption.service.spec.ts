import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { Cart } from '@commercetools/platform-sdk';
import { ErrorInvalidOperation } from '@commercetools/connect-payments-sdk';
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import * as StatusHandler from '@commercetools/connect-payments-sdk/dist/api/handlers/status.handler';
import { paymentSDK } from '../src/payment-sdk';
import * as Config from '../src/config/config';
import { LoyaltyRedemptionService } from '../src/services/loyalty-redemption.service';
import {
  CartRedemptionFieldsClient,
  CartRedemptionFieldsWrite,
  CartRedemptionWriteResult,
} from '../src/clients/cart-redemption-fields.client';
import { MockCustomError } from '../src/errors/mock-api.error';
import { DenominationCartRedemption } from '../src/redemption/denomination-cart-redemption';
import { SessionExpiryClient } from '../src/clients/session-expiry.client';
import { CustomerAccountClient } from '../src/clients/customer-account.client';
import { log } from '../src/libs/logger';
import { cartCarryingRedemption, getCartOK, getCartWithCustomerEmail } from './mocks/coco';

const LOYALTY_URL = 'https://loyalty.test';

const denominationCents = (keys: readonly string[]) => keys.reduce((sum, key) => sum + Number(key.slice(1)), 0);

/**
 * The service runs here on the denomination representation, over an in-memory stand-in for the cart
 * fields client - what the storefront really gets. In-memory stand-in for the cart fields client. `nextTotalAfterWrite` is what the "cart" totals once
 * the denominations are on it - the service reads that drop as proof commercetools applied the discount.
 */
class FakeCartFields implements CartRedemptionFieldsClient {
  public writes: CartRedemptionFieldsWrite[] = [];
  public clears = 0;
  public nextTotalAfterWrite: number | null = null;
  public failWriteWith: Error | null = null;
  public failClearWith: Error | null = null;

  read(cart: Cart) {
    const fields = cart.custom?.fields ?? {};
    return {
      redemptionId: typeof fields.loyaltyRedemptionId === 'string' ? fields.loyaltyRedemptionId : null,
      denominations: Array.isArray(fields.loyaltyRedemption) ? (fields.loyaltyRedemption as string[]) : [],
    };
  }

  async write(cart: Cart, fields: CartRedemptionFieldsWrite): Promise<CartRedemptionWriteResult> {
    if (this.failWriteWith) {
      throw this.failWriteWith;
    }
    this.writes.push(fields);
    const total = this.nextTotalAfterWrite ?? cart.totalPrice.centAmount - denominationCents(fields.denominations);
    // A totalPrice-targeted discount comes off the gross the shopper pays as well.
    const taxedPrice = cart.taxedPrice && {
      ...cart.taxedPrice,
      totalGross: {
        ...cart.taxedPrice.totalGross,
        centAmount: cart.taxedPrice.totalGross.centAmount - denominationCents(fields.denominations),
      },
    };
    const updated = {
      ...cart,
      version: cart.version + 1,
      totalPrice: { ...cart.totalPrice, centAmount: total },
      ...(taxedPrice && { taxedPrice }),
      custom: {
        type: { typeId: 'type', id: 'loyalty-type-id' },
        fields: { loyaltyRedemptionId: fields.redemptionId, loyaltyRedemption: fields.denominations },
      },
    };
    return { baseline: cart, updated };
  }

  async clear(cart: Cart, expectedRedemptionId: string): Promise<Cart> {
    if (this.failClearWith) {
      throw this.failClearWith;
    }
    if (this.read(cart).redemptionId !== expectedRedemptionId) {
      return cart;
    }
    this.clears++;
    const restored = cart.totalPrice.centAmount + denominationCents(this.read(cart).denominations);
    return {
      ...cart,
      version: cart.version + 1,
      custom: undefined,
      totalPrice: { ...cart.totalPrice, centAmount: restored },
    };
  }
}

/**
 * Every account a test cart names exists and has a verified e-mail, unless the test puts it in
 * `unverified` or `gone`; `asked` records whose e-mail was checked.
 */
class FakeAccounts implements CustomerAccountClient {
  public unverified = new Set<string>();
  public gone = new Set<string>();
  public asked: string[] = [];

  async emailVerified(customerId: string): Promise<boolean | null> {
    this.asked.push(customerId);
    if (this.gone.has(customerId)) {
      return null;
    }
    return !this.unverified.has(customerId);
  }
}

/** The checkout session the request runs under expires at `expiry` (null: it could not be read). */
class FakeSessions implements SessionExpiryClient {
  public expiry: string | null = '2099-01-01T10:20:45.661Z';

  async expiryOf(): Promise<string | null> {
    return this.expiry;
  }
}

const setupConfig = (extra: Record<string, unknown> = {}) =>
  jest.spyOn(Config, 'getConfig').mockReturnValue({
    loyaltyApiUrl: LOYALTY_URL,
    loyaltyTimeoutMs: 5000,
    loyaltyApiKey: '',
    healthCheckTimeout: 5000,
    projectKey: 'p',
    loyaltyDiscountLevelsByCurrency: { EUR: 18 },
    ...extra,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);

const balanceBody = (overrides: Record<string, unknown> = {}) => ({
  points: 2600,
  amount: { centAmount: 2600, currencyCode: 'EUR' },
  rateToEur: 1,
  cap: { maxPoints: 2600, maxCents: 2600 },
  openHoldPoints: 0,
  openHoldLocked: false,
  cartTotalCents: 3000,
  ...overrides,
});

/** Answers every release with VOIDED and records which redemption ids were released. */
const releaseRecorder = (released: string[]) =>
  http.post(`${LOYALTY_URL}/loyalty/redemption/release`, async ({ request }) => {
    const { redemptionId } = (await request.json()) as { redemptionId: string };
    released.push(redemptionId);
    return HttpResponse.json({ redemptionId, outcome: 'VOIDED', balance: 5000 });
  });

const holdEcho = () =>
  http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
    const body = (await request.json()) as { redemptionId: string; amount: { centAmount: number } };
    return HttpResponse.json({ redemptionId: body.redemptionId, points: body.amount.centAmount, balance: 0 });
  });

describe('loyalty-redemption.service', () => {
  const server = setupServer();
  let cartFields: FakeCartFields;
  let accounts: FakeAccounts;
  let sessions: FakeSessions;
  let service: LoyaltyRedemptionService;

  beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
  beforeEach(() => {
    jest.resetAllMocks();
    cartFields = new FakeCartFields();
    accounts = new FakeAccounts();
    sessions = new FakeSessions();
    service = new LoyaltyRedemptionService({
      ctCartService: paymentSDK.ctCartService,
      ctPaymentService: paymentSDK.ctPaymentService,
      ctOrderService: paymentSDK.ctOrderService,
      cartRedemption: new DenominationCartRedemption(cartFields, async () => undefined),
      accounts,
      sessions,
    });
    // The quote asks commercetools for no "still owed" figure (the backend measures the cart itself); redeem
    // asks only for its paid-in-full refusal. Modelled as the SDK behaves, so a call that comes back to the
    // quote fails here as it would in production: the real getPaymentAmount refuses a cart that owes nothing
    // (paid 0 >= total 0) as already paid in full.
    jest.spyOn(DefaultCartService.prototype, 'getPaymentAmount').mockImplementation(async ({ cart }) => {
      if (cart.totalPrice.centAmount <= 0) {
        throw new ErrorInvalidOperation('The cart has already been paid in full');
      }
      return {
        centAmount: cart.totalPrice.centAmount,
        currencyCode: cart.totalPrice.currencyCode,
        fractionDigits: 2,
      };
    });
  });
  afterEach(() => {
    server.resetHandlers();
    jest.restoreAllMocks();
  });
  afterAll(() => server.close());

  describe('status', () => {
    test('reports the loyalty backend configuration alongside the CoCo permissions', async () => {
      setupConfig();
      jest
        .spyOn(StatusHandler, 'healthCheckCommercetoolsPermissions')
        .mockReturnValue(async () => ({ name: 'CoCo Permissions', status: 'UP', details: {} }));

      const result = await service.status();

      expect(result.checks.map((c) => c.name)).toStrictEqual(['CoCo Permissions', 'Loyalty API configuration']);
      expect(result.checks[1].status).toBe('UP');
    });
  });

  describe('balance', () => {
    test('asks for the cart customer in the cart currency and reports the cap', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('Demo@Example.COM');
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let url: URL | undefined;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, ({ request }) => {
          url = new URL(request.url);
          return HttpResponse.json(balanceBody());
        }),
      );

      const result = await service.balance('');

      expect(url?.searchParams.get('accountId')).toBe(cart.customerId);
      expect(url?.searchParams.has('userId')).toBe(false);
      expect(url?.searchParams.get('currency')).toBe('EUR');
      expect(url?.searchParams.get('cartId')).toBe(cart.id);
      expect(result).toStrictEqual({
        status: { state: 'Valid' },
        amount: { centAmount: 2600, currencyCode: 'EUR' },
        points: 2600,
        openRedemptionId: null,
        maxPoints: 2600,
        rate: 1,
        openRedemptionPoints: 0,
        openRedemptionLocked: false,
        cartTotalCents: 3000,
      });
    });

    test('answers cartTotalCents as null, not 0, from a backend that does not send it', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, () =>
          HttpResponse.json(balanceBody({ cartTotalCents: undefined })),
        ),
      );

      const result = await service.balance('');

      expect(result.cartTotalCents).toBeNull();
    });

    /**
     * commercetools caps the points discount at the cart's total, so a cart carrying a redemption can total 0.
     * The quote still owes the shopper a cap (the backend measures the cart itself): the connector names the
     * cart and computes no total of its own, which the SDK's "still owed" would refuse as paid in full.
     */
    test('quotes a cart whose capped total is 0, naming the cart and sending no total of its own', async () => {
      setupConfig();
      const cart = cartCarryingRedemption('demo@example.com', 'red-capped', ['D4096'], 0);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let url: URL | undefined;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, ({ request }) => {
          url = new URL(request.url);
          return HttpResponse.json(balanceBody({ openHoldPoints: 4096 }));
        }),
      );

      const result = await service.balance('');

      expect(url?.searchParams.get('cartId')).toBe(cart.id);
      expect(url?.searchParams.get('currency')).toBe('EUR');
      expect(url?.searchParams.has('cartTotal')).toBe(false);
      expect(result).toMatchObject({ openRedemptionId: 'red-capped', openRedemptionPoints: 4096, maxPoints: 2600 });
    });

    test('answers an account whose e-mail is not verified without asking commercetools about it', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('demo@example.com');
      accounts.unverified.add(cart.customerId!);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      server.use(http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, () => HttpResponse.json(balanceBody())));

      const result = await service.balance('');

      expect(result.amount.centAmount).toBe(2600);
      expect(accounts.asked).toStrictEqual([]);
    });

    test('throws CustomerNotIdentified when the cart belongs to no customer account', async () => {
      setupConfig();
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(getCartOK({ customerEmail: undefined }));

      await expect(service.balance('')).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
    });

    test('refuses a guest cart: an email typed into the cart does not prove whose points they are', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('victim@example.com', { customerId: undefined }));
      let backendCalled = false;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, () => {
          backendCalled = true;
          return HttpResponse.json(balanceBody());
        }),
      );

      await expect(service.balance('')).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
      expect(backendCalled).toBe(false);
    });

    test('names the customer account, never the email written on the cart', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('someone-else@example.com', { customerId: 'account-of-the-owner' });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let url: URL | undefined;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, ({ request }) => {
          url = new URL(request.url);
          return HttpResponse.json(balanceBody());
        }),
      );

      await service.balance('');

      expect(url?.searchParams.get('accountId')).toBe('account-of-the-owner');
      expect(url?.search).not.toContain('example.com');
    });

    /**
     * The storefront re-quotes on every widget load, including under each new checkout session on the
     * same cart; the backend's sweep keeps its hands off the cart until the latest one has expired.
     */
    test('reports the expiry of the checkout session it was called under', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      let url: URL | undefined;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, ({ request }) => {
          url = new URL(request.url);
          return HttpResponse.json(balanceBody());
        }),
      );

      await service.balance('');

      expect(url?.searchParams.get('sessionExpiresAt')).toBe('2099-01-01T10:20:45.661Z');
    });

    test('still quotes when the session expiry cannot be read', async () => {
      setupConfig();
      sessions.expiry = null;
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      let url: URL | undefined;
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, ({ request }) => {
          url = new URL(request.url);
          return HttpResponse.json(balanceBody());
        }),
      );

      await service.balance('');

      expect(url?.searchParams.has('sessionExpiresAt')).toBe(false);
    });

    test('refuses a cart whose customer account loyalty cannot find in commercetools', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('gone@example.com');
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      const warn = jest.spyOn(log, 'warn').mockImplementation(() => log);
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, () =>
          HttpResponse.json({ error: 'no such account' }, { status: 404 }),
        ),
      );

      await expect(service.balance('')).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
      // A wrong loyaltyApiUrl or a proxy answering 404 looks the same to the shopper: the log tells them apart.
      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ accountId: cart.customerId }));
    });

    test('fails when the backend answers without a cap', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        http.get(`${LOYALTY_URL}/loyalty/redemption/balance`, () =>
          HttpResponse.json({ points: 1, amount: { centAmount: 1, currencyCode: 'EUR' }, rateToEur: 1 }),
        ),
      );

      await expect(service.balance('')).rejects.toThrow(MockCustomError);
    });
  });

  describe('redeem', () => {
    const redeem = (centAmount: number) =>
      service.redeem({ data: { code: '', redeemAmount: { centAmount, currencyCode: 'EUR' } } });

    test('tells the backend when the checkout session behind the hold expires', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          holdBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 1000, balance: 0 });
        }),
      );

      await redeem(1000);

      expect(holdBody.sessionExpiresAt).toBe('2099-01-01T10:20:45.661Z');
    });

    /**
     * A card payment that already covers the cart (a Success or Pending charge while the order is still
     * being created): points spent now would only shrink a cart the charge has already paid for.
     */
    test('refuses a cart already paid in full before anything is held or written', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      jest
        .spyOn(DefaultCartService.prototype, 'getPaymentAmount')
        .mockRejectedValue(new ErrorInvalidOperation('The cart has already been paid in full'));
      let held = false;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held = true;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(1000)).rejects.toThrow('The cart has already been paid in full');
      expect(held).toBe(false);
      expect(cartFields.writes).toStrictEqual([]);
    });

    test('refuses a guest cart before anything is held or written', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('victim@example.com', { customerId: undefined }));
      let held = false;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held = true;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(1000)).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
      expect(held).toBe(false);
      expect(cartFields.writes).toStrictEqual([]);
    });

    test('refuses a hold for an account loyalty cannot find in commercetools, writing nothing', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('gone@example.com'));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () =>
          HttpResponse.json({ error: 'no such account' }, { status: 404 }),
        ),
      );

      await expect(redeem(1000)).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
      expect(cartFields.writes).toStrictEqual([]);
    });

    /**
     * Accounts link to a person by e-mail, and loyalty does not verify the address yet: an account
     * registered on, or changed to, someone else's e-mail would spend that person's points. commercetools
     * marks such an e-mail unverified until its token is confirmed, so the hold waits for that.
     */
    test('refuses a hold for an account whose e-mail is not verified, releasing and holding nothing', async () => {
      setupConfig();
      const carrying = cartCarryingRedemption('demo@example.com', 'red-old', ['D1024'], 3975);
      accounts.unverified.add(carrying.customerId!);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(carrying);
      const calls: string[] = [];
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () => {
          calls.push('release');
          return HttpResponse.json({ redemptionId: 'red-old', outcome: 'VOIDED', balance: 2600 });
        }),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          calls.push('hold');
          return HttpResponse.json({});
        }),
      );

      const refusal = redeem(1000);

      await expect(refusal).rejects.toMatchObject({ code: 'CustomerEmailNotVerified', httpErrorStatus: 403 });
      expect(calls).toStrictEqual([]);
      expect(cartFields.writes).toStrictEqual([]);
      expect(cartFields.clears).toBe(0);
    });

    test('asks commercetools whether the e-mail of the cart account is verified before the hold', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('demo@example.com');
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      server.use(holdEcho());

      await redeem(1000);

      expect(accounts.asked).toStrictEqual([cart.customerId]);
    });

    test('refuses a hold for an account commercetools no longer has, holding nothing', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('gone@example.com');
      accounts.gone.add(cart.customerId!);
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let held = false;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held = true;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(1000)).rejects.toMatchObject({ code: 'CustomerNotIdentified' });
      expect(held).toBe(false);
    });

    test('holds first, then writes the denominations, and reports the applied amount', async () => {
      setupConfig();
      const cart = getCartWithCustomerEmail('Demo@Example.COM');
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      const order: string[] = [];
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          order.push('hold');
          holdBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 1234, balance: 1366 });
        }),
      );
      const originalWrite = cartFields.write.bind(cartFields);
      cartFields.write = async (c, f) => {
        order.push('write');
        return originalWrite(c, f);
      };

      const result = await redeem(1234);

      expect(order).toStrictEqual(['hold', 'write']);
      expect(holdBody).toMatchObject({
        accountId: cart.customerId,
        cartId: cart.id,
        amount: { centAmount: 1234, currencyCode: 'EUR' },
      });
      // The backend measures the card floor against the cart it reads itself: no total goes with the hold.
      expect(holdBody).not.toHaveProperty('cartTotal');
      expect(typeof holdBody.redemptionId).toBe('string');
      expect(cartFields.writes).toStrictEqual([
        { redemptionId: holdBody.redemptionId, denominations: ['D1024', 'D128', 'D64', 'D16', 'D2'] },
      ]);
      expect(result).toStrictEqual({
        result: 'Success',
        redemptionId: holdBody.redemptionId,
        points: 1234,
        appliedAmount: { centAmount: 1234, currencyCode: 'EUR' },
      });
    });

    test('measures the applied amount on the taxed gross, not on the net total', async () => {
      setupConfig();
      // A project with net prices: totalPrice is the net, taxedPrice.totalGross is what the shopper pays.
      const cart = getCartWithCustomerEmail('demo@example.com', {
        totalPrice: { type: 'centPrecision', currencyCode: 'EUR', centAmount: 4200, fractionDigits: 2 },
        taxedPrice: {
          totalNet: { type: 'centPrecision', currencyCode: 'EUR', centAmount: 4200, fractionDigits: 2 },
          totalGross: { type: 'centPrecision', currencyCode: 'EUR', centAmount: 4999, fractionDigits: 2 },
          taxPortions: [],
        },
      });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          holdBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 2400, balance: 200 });
        }),
      );
      // The net total moves by a different number than the gross: only the gross drop may count.
      cartFields.nextTotalAfterWrite = 4200 - 2017;

      const result = await redeem(2400);

      expect(result).toMatchObject({ result: 'Success', appliedAmount: { centAmount: 2400, currencyCode: 'EUR' } });
    });

    test('releases the hold through the backend when commercetools applied a different amount', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const released: string[] = [];
      server.use(holdEcho(), releaseRecorder(released));
      // A StopAfterThisDiscount promotion above ours: the cart only dropped by 1000.
      cartFields.nextTotalAfterWrite = 4999 - 1000;

      const result = redeem(2400);

      await expect(result).rejects.toMatchObject({ code: 'DiscountNotApplied', httpErrorStatus: 409 });
      expect(released).toHaveLength(1);
      // The backend takes the discount off before it gives the points back; the connector never does.
      expect(cartFields.clears).toBe(0);
    });

    test('still refuses the redeem when the backend cannot release after a discount mismatch', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        holdEcho(),
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () => HttpResponse.json({}, { status: 500 })),
      );
      cartFields.nextTotalAfterWrite = 4999 - 1000;

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'DiscountNotApplied' });
      expect(cartFields.clears).toBe(0);
    });

    test('releases the hold through the backend when the cart write itself fails', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const released: string[] = [];
      server.use(holdEcho(), releaseRecorder(released));
      cartFields.failWriteWith = new Error('commercetools is down');

      await expect(redeem(2400)).rejects.toThrow('commercetools is down');
      // The write may have landed before the failure surfaced: only the backend's clear-first release
      // is safe here, a bare void would leave that discount without a hold.
      expect(released).toHaveLength(1);
    });

    test('releases the redemption the cart already carries through the backend before holding the new amount', async () => {
      setupConfig();
      const carrying = cartCarryingRedemption('demo@example.com', 'red-old', ['D1024'], 3975);
      // The backend's release took the old discount off, so the cart is read again afterwards.
      const cleared = getCartWithCustomerEmail('demo@example.com', { id: carrying.id, version: carrying.version + 1 });
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValueOnce(carrying)
        .mockResolvedValueOnce(cleared);
      const calls: string[] = [];
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, async ({ request }) => {
          calls.push('release:' + ((await request.json()) as { redemptionId: string }).redemptionId);
          return HttpResponse.json({ redemptionId: 'red-old', outcome: 'VOIDED', balance: 2600 });
        }),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          holdBody = (await request.json()) as Record<string, unknown>;
          calls.push('hold');
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 2400, balance: 200 });
        }),
      );

      await redeem(2400);

      expect(calls).toStrictEqual(['release:red-old', 'hold']);
      expect(cartFields.clears).toBe(0);
      expect(holdBody.redemptionId).not.toBe('red-old');
    });

    /**
     * The backend holds nothing for the redemption the cart carries (a dev backend restarted on an empty
     * database, say): there are no points to give back, so the stale discount is taken off the cart, as the
     * remove path does, and the new hold goes ahead instead of the apply failing with a 500.
     */
    test('clears a carried redemption the backend knows nothing of and holds the new amount', async () => {
      setupConfig();
      const carrying = cartCarryingRedemption('demo@example.com', 'red-gone', ['D1024'], 3975);
      const cleared = getCartWithCustomerEmail('demo@example.com', { id: carrying.id, version: carrying.version + 1 });
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValueOnce(carrying)
        .mockResolvedValueOnce(cleared);
      const calls: string[] = [];
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () => {
          calls.push('release');
          return HttpResponse.json({ error: 'no such hold' }, { status: 404 });
        }),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          holdBody = (await request.json()) as Record<string, unknown>;
          calls.push('hold');
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 2400, balance: 200 });
        }),
      );

      await redeem(2400);

      expect(calls).toStrictEqual(['release', 'hold']);
      expect(cartFields.clears).toBe(1);
    });

    test('aborts when the redemption already on the cart is locked for finalization', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-locked', ['D1024'], 3975));
      let held = 0;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () =>
          HttpResponse.json({ error: 'locked', lockedUntil: '2026-01-01T00:00:00' }, { status: 409 }),
        ),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held++;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'FinalizationInProgress', httpErrorStatus: 409 });
      expect(held).toBe(0);
    });

    test('does not hold the new amount when the backend could not release the old redemption', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-old', ['D1024'], 3975));
      let held = 0;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () => HttpResponse.json({}, { status: 500 })),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held++;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'GenericError' });
      expect(held).toBe(0);
    });

    test('does not hold the new amount when the old redemption already reached an order', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-old', ['D1024'], 3975));
      let held = 0;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () =>
          HttpResponse.json({ redemptionId: 'red-old', outcome: 'AWAITING_ORDER', balance: 2600 }),
        ),
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held++;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'GenericError' });
      expect(held).toBe(0);
    });

    test('refuses an amount the denominations cannot compose before touching the ledger', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      let held = 0;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held++;
          return HttpResponse.json({});
        }),
      );

      await expect(redeem(300000)).rejects.toMatchObject({ code: 'AmountNotDecomposable', httpErrorStatus: 400 });
      expect(held).toBe(0);
    });

    test('decomposes against the levels configured for the cart currency, not a fixed 18', async () => {
      setupConfig({ loyaltyDiscountLevelsByCurrency: { EUR: 18, RON: 21 } });
      const cart = getCartWithCustomerEmail('demo@example.com', {
        totalPrice: { type: 'centPrecision', currencyCode: 'RON', centAmount: 2000000, fractionDigits: 2 },
      });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      let holdBody: Record<string, unknown> = {};
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          holdBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ redemptionId: holdBody.redemptionId, points: 300000, balance: 0 });
        }),
      );
      // 300000 minor units exceeds 18 levels' reach (262143) but not 21's (2097151).
      cartFields.nextTotalAfterWrite = 2000000 - 300000;

      const result = await service.redeem({
        data: { code: '', redeemAmount: { centAmount: 300000, currencyCode: 'RON' } },
      });

      expect(result.appliedAmount).toStrictEqual({ centAmount: 300000, currencyCode: 'RON' });
      expect(cartFields.writes[0].denominations).toContain('D262144');
    });

    test('refuses a currency with no configured denominations before touching the ledger', async () => {
      setupConfig({ loyaltyDiscountLevelsByCurrency: { EUR: 18 } });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(
        getCartWithCustomerEmail('demo@example.com', {
          totalPrice: { type: 'centPrecision', currencyCode: 'PLN', centAmount: 100000, fractionDigits: 2 },
        }),
      );
      let held = 0;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () => {
          held++;
          return HttpResponse.json({});
        }),
      );

      await expect(
        service.redeem({ data: { code: '', redeemAmount: { centAmount: 100, currencyCode: 'PLN' } } }),
      ).rejects.toMatchObject({ code: 'CurrencyNotMatch', httpErrorStatus: 400 });
      expect(held).toBe(0);
    });

    test('maps an insufficient-balance 409 and writes nothing to the cart', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () =>
          HttpResponse.json({ error: 'not enough points' }, { status: 409 }),
        ),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'InsufficientFunds', httpErrorStatus: 409 });
      expect(cartFields.writes).toHaveLength(0);
    });

    test('maps a cart-already-held 409 to CartAlreadyHeld', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () =>
          HttpResponse.json({ error: 'held', existingRedemptionId: 'red-elsewhere' }, { status: 409 }),
        ),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'CartAlreadyHeld', httpErrorStatus: 409 });
      expect(cartFields.writes).toHaveLength(0);
    });

    test('writes nothing to the cart when the hold outcome is uncertain', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, () =>
          HttpResponse.json({ error: 'boom' }, { status: 500 }),
        ),
      );

      await expect(redeem(2400)).rejects.toMatchObject({ code: 'GenericError', httpErrorStatus: 500 });
      expect(cartFields.writes).toHaveLength(0);
    });
  });

  describe('redeem in points', () => {
    const redeemPoints = (points: number) => service.redeem({ data: { code: '', redeemPoints: points } });

    /** Answers a points hold the way the backend prices it: `centsFor(points)` in the asked currency. */
    const pointsHold = (centsFor: (points: number) => number, bodies: Record<string, unknown>[] = []) =>
      http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
        const body = (await request.json()) as { redemptionId: string; points: number; currencyCode: string };
        bodies.push(body);
        return HttpResponse.json({
          redemptionId: body.redemptionId,
          points: body.points,
          balance: 0,
          amount: { centAmount: centsFor(body.points), currencyCode: body.currencyCode },
        });
      });

    test('holds the points in the cart currency and puts the amount the backend priced on the cart', async () => {
      setupConfig({ loyaltyDiscountLevelsByCurrency: { EUR: 18, GBP: 18 } });
      const cart = getCartWithCustomerEmail('demo@example.com', {
        totalPrice: { type: 'centPrecision', currencyCode: 'GBP', centAmount: 4999, fractionDigits: 2 },
      });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      const bodies: Record<string, unknown>[] = [];
      // 0.85 GBP per EUR, rounded down: 7 points are 5 pence.
      server.use(pointsHold((points) => Math.floor(points * 0.85), bodies));

      const result = await redeemPoints(7);

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        accountId: cart.customerId,
        cartId: cart.id,
        points: 7,
        currencyCode: 'GBP',
      });
      expect(bodies[0]).not.toHaveProperty('amount');
      expect(cartFields.writes).toStrictEqual([{ redemptionId: bodies[0].redemptionId, denominations: ['D4', 'D1'] }]);
      expect(result).toStrictEqual({
        result: 'Success',
        redemptionId: bodies[0].redemptionId,
        points: 7,
        appliedAmount: { centAmount: 5, currencyCode: 'GBP' },
      });
    });

    test('refuses a request naming both the amount and the points before touching the ledger', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const bodies: Record<string, unknown>[] = [];
      server.use(pointsHold((points) => points, bodies));

      await expect(
        service.redeem({
          data: { code: '', redeemPoints: 100, redeemAmount: { centAmount: 100, currencyCode: 'EUR' } },
        }),
      ).rejects.toMatchObject({ code: 'InvalidRedeemRequest', httpErrorStatus: 400 });
      expect(bodies).toHaveLength(0);
    });

    test('refuses a cart currency with no configured denominations before touching the ledger', async () => {
      setupConfig({ loyaltyDiscountLevelsByCurrency: { EUR: 18 } });
      const cart = getCartWithCustomerEmail('demo@example.com', {
        totalPrice: { type: 'centPrecision', currencyCode: 'PLN', centAmount: 100000, fractionDigits: 2 },
      });
      jest.spyOn(DefaultCartService.prototype, 'getCart').mockResolvedValue(cart);
      const bodies: Record<string, unknown>[] = [];
      server.use(pointsHold((points) => points, bodies));

      await expect(redeemPoints(100)).rejects.toMatchObject({ code: 'CurrencyNotMatch', httpErrorStatus: 400 });
      expect(bodies).toHaveLength(0);
    });

    test('voids the hold and writes nothing when the priced amount cannot be composed', async () => {
      setupConfig({ loyaltyDiscountLevelsByCurrency: { EUR: 4 } });
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const voided: string[] = [];
      server.use(
        pointsHold((points) => points),
        http.post(`${LOYALTY_URL}/loyalty/redemption/void`, async ({ request }) => {
          const { redemptionId } = (await request.json()) as { redemptionId: string };
          voided.push(redemptionId);
          return HttpResponse.json({ redemptionId, points: 0, balance: 5000 });
        }),
      );

      // 4 levels reach 15 minor units at most.
      await expect(redeemPoints(16)).rejects.toMatchObject({ code: 'AmountNotDecomposable', httpErrorStatus: 400 });
      expect(voided).toHaveLength(1);
      expect(cartFields.writes).toHaveLength(0);
    });

    test('voids the hold and fails when the backend does not price points holds yet', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const voided: string[] = [];
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/hold`, async ({ request }) => {
          const body = (await request.json()) as { redemptionId: string };
          return HttpResponse.json({ redemptionId: body.redemptionId, points: 100, balance: 0 });
        }),
        http.post(`${LOYALTY_URL}/loyalty/redemption/void`, async ({ request }) => {
          const { redemptionId } = (await request.json()) as { redemptionId: string };
          voided.push(redemptionId);
          return HttpResponse.json({ redemptionId, points: 0, balance: 5000 });
        }),
      );

      await expect(redeemPoints(100)).rejects.toMatchObject({ code: 'GenericError', httpErrorStatus: 500 });
      expect(voided).toHaveLength(1);
      expect(cartFields.writes).toHaveLength(0);
    });

    test('releases the hold when commercetools applied less than the priced amount', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(getCartWithCustomerEmail('demo@example.com'));
      const released: string[] = [];
      server.use(
        pointsHold((points) => points),
        releaseRecorder(released),
      );
      cartFields.nextTotalAfterWrite = 4999 - 1000;

      await expect(redeemPoints(2400)).rejects.toMatchObject({ code: 'DiscountNotApplied', httpErrorStatus: 409 });
      expect(released).toHaveLength(1);
    });
  });

  describe('release', () => {
    test('releases through the backend and never touches the cart itself', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-1', ['D1024'], 3975));
      const released: string[] = [];
      server.use(releaseRecorder(released));

      const result = await service.release({ data: { redemptionId: 'red-1' } });

      expect(result).toStrictEqual({ result: 'Success' });
      expect(released).toStrictEqual(['red-1']);
      expect(cartFields.clears).toBe(0);
    });

    test('a locked hold refuses the release', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-1', ['D1024'], 3975));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () =>
          HttpResponse.json({ error: 'locked', lockedUntil: '2026-01-01T00:00:00' }, { status: 409 }),
        ),
      );

      await expect(service.release({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: 'FinalizationInProgress',
      });
      expect(cartFields.clears).toBe(0);
    });

    /**
     * A discount the backend holds nothing for: there are no points to give back, so the only thing
     * left to do is take the discount off, and nothing can go wrong doing it here.
     */
    test('clears the cart itself when the backend knows no such hold', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-1', ['D1024'], 3975));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () =>
          HttpResponse.json({ error: 'no such hold' }, { status: 404 }),
        ),
      );

      await expect(service.release({ data: { redemptionId: 'red-1' } })).resolves.toStrictEqual({ result: 'Success' });
      expect(cartFields.clears).toBe(1);
    });

    /**
     * The session only proves the caller owns THIS cart. A redemption id that this cart does not carry
     * belongs to someone else's checkout, and releasing it would strip their discount of its hold.
     */
    test('refuses to release a redemption the cart does not carry', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-other', ['D1024'], 3975));
      const released: string[] = [];
      server.use(releaseRecorder(released));

      await expect(service.release({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: 'RedemptionNotOnCart',
        httpErrorStatus: 404,
      });
      expect(released).toStrictEqual([]);
      expect(cartFields.clears).toBe(0);
    });

    test('surfaces a backend failure instead of reporting success', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-1', ['D1024'], 3975));
      server.use(http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () => HttpResponse.json({}, { status: 500 })));

      await expect(service.release({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: 'GenericError',
      });
      expect(cartFields.clears).toBe(0);
    });

    test('does not report success when the cart already became an order', async () => {
      setupConfig();
      jest
        .spyOn(DefaultCartService.prototype, 'getCart')
        .mockResolvedValue(cartCarryingRedemption('demo@example.com', 'red-1', ['D1024'], 3975));
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/release`, () =>
          HttpResponse.json({ redemptionId: 'red-1', outcome: 'CAPTURED', balance: 0 }),
        ),
      );

      await expect(service.release({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: 'GenericError',
      });
    });
  });

  describe('finalize', () => {
    test('locks the reservation', async () => {
      setupConfig();
      let body: unknown;
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/lock`, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({ redemptionId: 'red-1', points: 1, balance: 1 });
        }),
      );

      await expect(service.finalize({ data: { redemptionId: 'red-1' } })).resolves.toStrictEqual({ result: 'Success' });
      expect(body).toStrictEqual({ redemptionId: 'red-1' });
    });

    test('a 409 fails the checkout; anything else is swallowed', async () => {
      setupConfig();
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/lock`, () =>
          HttpResponse.json({ error: 'locked' }, { status: 409 }),
        ),
      );
      await expect(service.finalize({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: 'FinalizationInProgress',
      });

      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/lock`, () =>
          HttpResponse.json({ error: 'boom' }, { status: 500 }),
        ),
      );
      await expect(service.finalize({ data: { redemptionId: 'red-1' } })).resolves.toStrictEqual({ result: 'Success' });
    });

    // The card floor fails the checkout with its own key; any other 409 refusal stays FinalizationInProgress.
    test.each([
      ['redemption.card_floor_breached', 'CardFloorBreached'],
      ['redemption.being_released', 'FinalizationInProgress'],
    ])('a 409 refusal %s fails the checkout with %s', async (reason, key) => {
      setupConfig();
      server.use(
        http.post(`${LOYALTY_URL}/loyalty/redemption/lock`, () =>
          HttpResponse.json({ message: 'refused', reason }, { status: 409 }),
        ),
      );

      await expect(service.finalize({ data: { redemptionId: 'red-1' } })).rejects.toMatchObject({
        code: key,
        httpErrorStatus: 409,
      });
    });
  });

  describe('payment-intents operations', () => {
    test.each(['capturePayment', 'cancelPayment', 'refundPayment', 'reversePayment'] as const)(
      '%s is not supported: no Payment exists',
      async (action) => {
        setupConfig();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const payment = { id: 'p', amountPlanned: { centAmount: 1, currencyCode: 'EUR' } } as any;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await expect(service[action]({ payment, amount: payment.amountPlanned } as any)).rejects.toThrow(
          'operation not supported',
        );
      },
    );
  });
});
