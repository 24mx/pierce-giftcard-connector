import { ByProjectKeyRequestBuilder } from '@commercetools/platform-sdk/dist/declarations/src/generated/client/by-project-key-request-builder';

/**
 * What the connector must know of the customer account behind a cart before it spends that account's
 * points. Loyalty links accounts to a person by e-mail and does not verify the address itself (yet), so
 * an account registered on, or changed to, someone else's e-mail would reach that person's points;
 * commercetools keeps such an e-mail unverified until its token is confirmed.
 */
export interface CustomerAccountClient {
  /** Whether the e-mail of `customerId` is verified, or null when no such customer exists. */
  emailVerified(customerId: string): Promise<boolean | null>;
}

export class CommercetoolsCustomerAccountClient implements CustomerAccountClient {
  constructor(private readonly client: ByProjectKeyRequestBuilder) {}

  public async emailVerified(customerId: string): Promise<boolean | null> {
    try {
      const response = await this.client.customers().withId({ ID: customerId }).get().execute();
      return response.body.isEmailVerified;
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) {
        return null;
      }
      throw e;
    }
  }
}
