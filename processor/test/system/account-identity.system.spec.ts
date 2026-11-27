import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { Cart } from '@commercetools/platform-sdk';
import { BalanceResponse, RedeemResponse } from '../../../packages/loyalty-connector-contract/src';
import { CartAccount, commercetools } from './support/commercetools';
import { describeSystem, systemEnv, testEmail } from './support/env';
import { loyalty } from './support/loyalty';
import { processor, ProcessorError } from './support/processor';

const GRANT = 1_000;
const POINTS = 100;

/**
 * The processor names the points owner to loyalty by the cart's commercetools account (accountId), and
 * spends points only for an account whose e-mail commercetools has verified (TASK-524.1): loyalty links
 * the account to a person by that e-mail and does not verify it itself yet.
 */
describeSystem('who may spend the points: the cart account and its verified e-mail', () => {
  const env = systemEnv()!;
  const ct = commercetools(env);
  const backend = loyalty(env);
  const routes = processor(env);

  let email: string;
  let granted: boolean;
  let cart: Cart | undefined;

  beforeEach(() => {
    email = testEmail();
    granted = false;
  });

  afterEach(async () => {
    try {
      if (granted) {
        await backend.releaseAll(email);
      }
    } finally {
      if (cart) {
        await ct.deleteCart(cart);
      }
      cart = undefined;
    }
  });

  const openCart = async (account: CartAccount) => {
    // Denomination discounts are Store-scoped, so the cart lives in the first loyalty Store.
    const { storeKey, currency, country } = env.loyaltyStores[0];
    cart = await ct.createCart({ email, account, storeKey, currency, country });
    // After the account: loyalty grants only to an e-mail that has a commercetools account.
    if (account !== 'guest') {
      await backend.grant(email, GRANT);
      granted = true;
    }
    return ct.createSession(cart.id);
  };

  const balance = <T = BalanceResponse>(sessionId: string) => routes.post<T>('/balance', sessionId, { code: '' });

  const redeem = <T = RedeemResponse>(sessionId: string) =>
    routes.post<T>('/redeem', sessionId, { code: 'points', redeemPoints: POINTS });

  test('an account with a verified e-mail reads its balance and redeems', async () => {
    const sessionId = await openCart('verified');

    const quoted = await balance(sessionId);
    const redeemed = await redeem(sessionId);

    expect({ status: quoted.status, body: quoted.body }).toMatchObject({ status: 200, body: { points: GRANT } });
    expect({ status: redeemed.status, body: redeemed.body }).toMatchObject({ status: 200, body: { points: POINTS } });
    expect((await backend.balance(email)).points).toBe(GRANT - POINTS);
  });

  test('an account whose e-mail is not verified reads its balance but redeem is 403 CustomerEmailNotVerified', async () => {
    const sessionId = await openCart('unverified');
    const before = cart!.totalPrice.centAmount;

    const quoted = await balance(sessionId);
    const refused = await redeem<ProcessorError>(sessionId);

    expect({ status: quoted.status, body: quoted.body }).toMatchObject({ status: 200, body: { points: GRANT } });
    expect(refused.status).toBe(403);
    expect(refused.body.status.state).toBe('CustomerEmailNotVerified');
    expect((await ct.getCart(cart!.id)).totalPrice.centAmount).toBe(before);
    expect((await backend.balance(email)).points).toBe(GRANT);
  });

  test('a guest cart is CustomerNotIdentified on balance and on redeem', async () => {
    const sessionId = await openCart('guest');

    const quoted = await balance<ProcessorError>(sessionId);
    const refused = await redeem<ProcessorError>(sessionId);

    expect(quoted.status).toBe(400);
    expect(quoted.body.status.state).toBe('CustomerNotIdentified');
    expect(refused.status).toBe(400);
    expect(refused.body.status.state).toBe('CustomerNotIdentified');
  });
});
