# connect-giftcard-integration-template

> **Pierce fork.** Mirror of the upstream template at tag `v0.4.0`, adapted so that the "gift card"
> is a customer's loyalty point balance: points are held when the shopper redeems them and debited
> by the loyalty backend once an order exists, so nothing this connector does needs compensating.
> Upstream: `commercetools/connect-giftcard-integration-template` (remote `upstream`).
> For commands and local testing in this fork, see
> [Local development](/docs/LOCAL_DEVELOPMENT.md).
> Everything below this note is upstream documentation.

This repository provides a [connect](https://docs.commercetools.com/connect) template for giftcard integration connector. This boilerplate code acts as a starting point for integration with external giftcard service provider.

## Pierce: redemption as a cart discount (approach B, 2026-09-23)

This fork no longer creates a commercetools `Payment`. A points redemption is:

- a **hold** in the Pierce loyalty backend (`POST /loyalty/redemption/hold`, keyed by a `redemptionId` UUID the processor mints), which debits the points at once;
- two **custom fields on the cart** — `loyaltyRedemptionId` and `loyaltyRedemption` (a set of denomination keys such as `D1024`) — which commercetools copies onto the order;
- the **automatic CartDiscounts** `loyalty-<storeKey>-D1 … loyalty-<storeKey>-D<2^(levels-1)>` (powers of two of the minor unit, `stackingMode: Stacking`, `target: totalPrice`, predicate `custom.loyaltyRedemption contains "Dn"`, `stores: [<storeKey>]`) that those keys unlock. Each commercetools Store gets its own scoped set, sized to its currency: how many binary levels a currency needs — and therefore the ceiling an amount can be composed up to — is currency-dependent (EUR 18, RON 21, SEK 22 today). See [`docs/LOYALTY_DENOMINATIONS_EN.md`](docs/LOYALTY_DENOMINATIONS_EN.md) for the whole mechanism and why the sets are per-Store.

Routes (all session-authenticated via `x-session-id`):

| Route | What it does |
|---|---|
| `POST /balance` | Spendable points and the cart cap; the loyalty backend reads the cart in commercetools and measures the cap against its *undiscounted* total. `openRedemptionId` is read off the cart's custom field. |
| `POST /redeem` | Releases any redemption the cart already carries, holds the new amount, writes the two fields and verifies the cart's gross total dropped by exactly the requested amount. Anything else voids the hold, clears the fields and answers `409 DiscountNotApplied`. |
| `POST /finalize` | Locks the hold for the checkout's final submission. |
| `POST /release` | The storefront's "remove points": the loyalty backend's `/release` takes the discount off the cart first, then looks for an order, and gives the points back only when none carries it. |

`POST /payment-intents/:id` operations (capture/cancel/refund/reverse) are alarms: no Payment exists for commercetools to route.

How a redemption is carried on the cart is one replaceable piece: the service talks only to `CartRedemption` (`processor/src/redemption/cart-redemption.ts`), and `cartRedemptionFromConfig` builds today's implementation, `DenominationCartRedemption` (custom fields + power-of-two CartDiscounts, including their provisioning). A different representation is a new implementation there, shipped together with the loyalty backend's `CtRedemptionPlatformAdapter`.

`npm run connector:post-deploy` provisions the cart Type and, for every Store listed in `LOYALTY_DISCOUNT_STORES` (`storeKey:currency:levels` triples, default `lu:EUR:19,ro:RON:22,se:SEK:23`, sized to the backend's per-order cap), that Store's own scoped set of denomination discounts, idempotently (see `processor/src/connectors/loyalty-provisioning.ts`); it needs `manage_types` and `manage_cart_discounts`. The loyalty backend reads the same field names and discount-key prefix (`loyalty.redemption.commercetools.*` in `pierce-loyalty`), so both deployments must agree on the field names and the key prefix (`LOYALTY_REDEMPTION_ID_FIELD` / `LOYALTY_DENOMINATIONS_FIELD` / `LOYALTY_DISCOUNT_KEY_PREFIX` here; `LOYALTY_REDEMPTION_ID_FIELD` / `LOYALTY_REDEMPTION_DENOMINATIONS_FIELD` / `LOYALTY_REDEMPTION_DISCOUNT_KEY_PREFIX` in the backend). `LOYALTY_CART_TYPE_KEY` matters to this connector only. **Cutover:** the backend contract switched from `paymentId` to `redemptionId` at the same time, so the two deployments ship together, after open holds on the old model have drained (one TTL plus a sweep).

Who tests what across the backend, this connector and the storefront, and how the storefront team can test against a deployed processor: see [`TESTING.md`](TESTING.md).

## Template Features
- Typescript language supported.
- Uses Fastify as web server framework.
- Uses [commercetools SDK](https://docs.commercetools.com/sdk/js-sdk-getting-started) for the commercetools-specific communication.
- Uses [connect payment SDK](https://github.com/commercetools/connect-payments-sdk) to manage request context, sessions and JWT authentication.
- Includes local development utilities in npm commands to build, start, test, lint & prettify code.

## Prerequisite

#### 1. commercetools composable commerce API client

Users are expected to create API client responsible for payment management in composable commerce project. Details of the API client are taken as input as environment variables/ configuration for connect such as `CTP_PROJECT_KEY` , `CTP_CLIENT_ID`, `CTP_CLIENT_SECRET`. For details, please read [Deployment Configuration](./README.md#deployment-configuration).
In addition, please make sure the API client should have enough scope to be able to manage payment. For details, please refer to [Running Application](./processor/README.md#running-application)

#### 2. various URLs from commercetools composable commerce

Various URLs from commercetools platform are required to be configured so that the connect application can handle session and authentication process for endpoints.
Their values are taken as input as environment variables/ configuration for connect with variable names `CTP_API_URL`, `CTP_AUTH_URL` and `CTP_SESSION_URL`.

## Getting started

The template contains two modules :

- Enabler: Acts as a wrapper implementation in which frontend components from PSPs embedded. It gives control to checkout product on when and how to load the connector frontend based on business configuration. In cases connector is used directly and not through Checkout product, the connector library can be loaded directly on frontend than the PSP one.
- Processor : Acts as backend services which is middleware to 3rd party PSPs to be responsible for managing transactions with PSPs and updating payment entity in composable commerce. `connect-payment-sdk` will be offered to be used in connector to manage request context, sessions and other tools necessary to transact.
Regarding the development of processor module, please refer to the following documentations:

- [Development of Processor](./processor/README.md)

#### 1. Develop your specific needs

To proceed payment operations via external PSPs, users need to extend this connector with the following task

- API communication: Implementation to communicate between this connector application and the external system using libraries provided by PSPs. Please remember that the payment requests might not be sent to PSPs successfully in a single attempt. It should have needed retry and recovery mechanism.

#### 2. Register as connector in commercetools Connect

Follow guidelines [here](https://docs.commercetools.com/connect/getting-started) to register the connector for public/private use.

## Deployment Configuration

In order to deploy your customized connector application on commercetools Connect, it needs to be published. For details, please refer to [documentation about commercetools Connect](https://docs.commercetools.com/connect/concepts)
In addition, in order to support connect, the tax integration connector template has a folder structure as listed below

```
├── enabler
│   ├── src
│   ├── test
│   └── package.json
├── processor
│   ├── src
│   ├── test
│   └── package.json
└── connect.yaml
```

Connect deployment configuration is specified in `connect.yaml` which is required information needed for publishing of the application. Following is the deployment configuration used by Enabler and Processor modules

```
deployAs:
  - name: enabler
    applicationType: assets
  - name: processor
    applicationType: service
    endpoint: /
    configuration:
      standardConfiguration:
        - key: CTP_PROJECT_KEY
          description: commercetools project key
          required: true
        - key: CTP_CLIENT_ID
          description: commercetools client ID with manage_payments, manage_orders, view_sessions, view_api_clients, manage_checkout_payment_intents & introspect_oauth_tokens scopes
          required: true
        - key: CTP_AUTH_URL
          description: commercetools Auth URL
          required: true
          default: https://auth.europe-west1.gcp.commercetools.com
        - key: CTP_API_URL
          description: commercetools API URL
          required: true
          default: https://api.europe-west1.gcp.commercetools.com
        - key: CTP_SESSION_URL
          description: Session API URL
          required: true
          default: https://session.europe-west1.gcp.commercetools.com
        - key: CTP_JWKS_URL
          description: JWKs url (example - https://mc-api.europe-west1.gcp.commercetools.com/.well-known/jwks.json)
          required: true
          default: https://mc-api.europe-west1.gcp.commercetools.com/.well-known/jwks.json
        - key: CTP_JWT_ISSUER
          description: JWT Issuer for jwt validation (example - https://mc-api.europe-west1.gcp.commercetools.com)
          required: true
          default: https://mc-api.europe-west1.gcp.commercetools.com
        - key: LOYALTY_API_URL
          description: Base URL of the Pierce loyalty backend, owner of the points ledger
          required: true
        - key: LOYALTY_TIMEOUT_MS
          description: Timeout for calls to the loyalty backend, kept well under the widget's patience
          required: false
          default: "5000"
      securedConfiguration:
        - key: CTP_CLIENT_SECRET
          description: commercetools client secret
          required: true
```

Here you can see the details about various variables in configuration

- `CTP_PROJECT_KEY`: The key of commercetools composable commerce project.
- `CTP_CLIENT_ID`: The client ID of your commercetools composable commerce user account. It is used in commercetools client to communicate with commercetools composable commerce via SDK. Expected scopes are: `manage_payments` `manage_orders` `view_sessions` `view_api_clients` `manage_checkout_payment_intents` `introspect_oauth_tokens` `manage_types` `view_types`.
- `CTP_CLIENT_SECRET`: The client secret of commercetools composable commerce user account. It is used in commercetools client to communicate with commercetools composable commerce via SDK.
- `CTP_AUTH_URL`: The URL for authentication in commercetools platform. It is used to generate OAuth 2.0 token which is required in every API call to commercetools composable commerce. The default value is `https://auth.europe-west1.gcp.commercetools.com`. For details, please refer to documentation [here](https://docs.commercetools.com/tutorials/api-tutorial#authentication).
- `CTP_API_URL`: The URL for commercetools composable commerce API. Default value is `https://api.europe-west1.gcp.commercetools.com`.
- `CTP_SESSION_URL`: The URL for session creation in commercetools platform. Connectors relies on the session created to be able to share information between enabler and processor. The default value is `https://session.europe-west1.gcp.commercetools.com`.
- `CTP_JWKS_URL`: The URL which provides JSON Web Key Set. Default value is `https://mc-api.europe-west1.gcp.commercetools.com/.well-known/jwks.json`
- `CTP_JWT_ISSUER`: The issuer inside JSON Web Token which is required in JWT validation process. Default value is `https://mc-api.europe-west1.gcp.commercetools.com`
- `LOYALTY_API_URL`: The base URL of the Pierce loyalty backend, which owns the points ledger. The connector is only an HTTP client of it.
- `LOYALTY_TIMEOUT_MS`: Timeout for calls to the loyalty backend, in milliseconds. Keep it well under the checkout widget's patience. Default value is `5000`.
- `LOYALTY_CF_ACCESS_CLIENT_ID` / `LOYALTY_CF_ACCESS_CLIENT_SECRET` (secured): Cloudflare Access service token for the loyalty backend's public hostname, sent as `CF-Access-Client-Id` / `CF-Access-Client-Secret` on every call. Leave both empty when the backend is not behind Cloudflare Access.

## Development

In order to get started developing this connector certain configuration are necessary, most of which involve updating environment variables in both services (enabler, processor).

#### Configuration steps

#### 1. Environment Variable Setup

Navigate to each service directory and duplicate the .env.template file, renaming the copy to .env. Populate the newly created .env file with the appropriate values.

```bash
cp .env.template .env
```

#### 2. Spin Up Components via Docker Compose

With the help of docker compose, you are able to spin up all necessary components required for developing the connector by running the following command from the root directory;

```bash
docker compose up
```

This command would start 3 required services, necessary for development

1. JWT Server
2. Enabler
3. Processor

## Other resources

* [Local development — commands and local testing](/docs/LOCAL_DEVELOPMENT.md)
* [Developers documentation](/docs/TECH_DOCUMENTATION.md)
* [Mock values](/docs/MOCKS.md)