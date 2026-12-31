# Vibe Pay Buyout Adapter

Server-side adapter for the Vibe Pay direct buyout product `DIRECT_0818ab29b9ce3042b8744ef1b01fa900`.

It invokes the server-side RPC prefix `alipay.aipay.nowpaydirect.`:

- `charge.query`
- `purchase.consult`

`externalBuyerId` is supplied by the calling application and should be the in-app user ID.

## Endpoints

- `GET /v1/purchase/status?externalBuyerId=<user-id>`
- `POST /v1/purchase/consult` with `{"externalBuyerId":"<user-id>"}`
- `GET /v1/purchase/charge?externalBuyerId=<user-id>`

## Configuration

```env
VIBE_PAY_BASE_URL=https://gateway.example
VIBE_PAY_API_KEY_UPSTREAM=<gateway-key>
VIBE_PAY_API_KEY=<internal-api-key>
VIBE_PAY_OUT_PRODUCT_ID=DIRECT_0818ab29b9ce3042b8744ef1b01fa900
VIBE_PAY_STATE_FILE=/data/vibe-pay-state.json
```