from datetime import datetime, timezone
import os
import random
from typing import Dict, List, Literal, Optional, Tuple
from urllib import error, parse, request
import json


class PaytmMoneyClient:
    """Client wrapper for Paytm Money live quotes and orders with safe fallback."""

    def __init__(self) -> None:
        self.base_url = os.environ.get(
            "PAYTM_MONEY_BASE_URL", "https://developer.paytmmoney.com"
        ).rstrip("/")
        self.ltp_path = os.environ.get(
            "PAYTM_LTP_PATH", "/data/v1/ltp"
        )
        self.order_path = os.environ.get(
            "PAYTM_ORDER_PATH", "/orders/v1/place/regular"
        )
        self.live_api_enabled = (
            os.environ.get("PAYTM_LIVE_API_ENABLED", "false").strip().lower()
            in {"1", "true", "yes"}
        )

    def _headers(self, access_token: str) -> Dict[str, str]:
        return {
            "Authorization": f"Bearer {access_token.strip()}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

    def fetch_ltp_batch(
        self,
        symbols: List[str],
        fallback_prices: Dict[str, float],
        access_token: Optional[str] = None,
    ) -> Tuple[List[dict], Dict[str, float], str]:
        """Return (price_items, updated_prices, source_mode)."""
        clean_symbols = [s.strip() for s in symbols if s and s.strip()]
        if not clean_symbols:
            clean_symbols = ["NIFTY 50", "RELIANCE", "HDFCBANK"]

        updated = dict(fallback_prices)

        if self.live_api_enabled and access_token and len(access_token.strip()) >= 8:
            try:
                query = parse.urlencode({"symbols": ",".join(clean_symbols)})
                url = f"{self.base_url}{self.ltp_path}?{query}"
                req = request.Request(
                    url, headers=self._headers(access_token), method="GET"
                )
                with request.urlopen(req, timeout=4) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                    parsed_map: Dict[str, float] = {}
                    data_obj = raw.get("data") if isinstance(raw, dict) else None
                    if isinstance(data_obj, dict):
                        for sym, info in data_obj.items():
                            if isinstance(info, dict) and isinstance(
                                info.get("last_price"), (int, float)
                            ):
                                parsed_map[str(sym)] = round(float(info["last_price"]), 2)
                    if parsed_map:
                        items = []
                        for sym in clean_symbols:
                            px = parsed_map.get(sym, updated.get(sym, 1250.0))
                            updated[sym] = px
                            items.append({"symbol": sym, "ltp": px})
                        return items, updated, "PAYTM_LIVE"
            except (error.URLError, error.HTTPError, TimeoutError, ValueError):
                pass

        items = []
        for sym in clean_symbols:
            current = updated.get(sym, 1250.0)
            step = 14.0 if current > 10000 else 2.2
            delta = random.uniform(-0.47, 0.53) * step
            next_price = round(max(1.0, current + delta), 2)
            updated[sym] = next_price
            items.append({"symbol": sym, "ltp": next_price})

        return items, updated, "SIMULATED"

    def place_order(
        self,
        *,
        order_id: str,
        symbol: str,
        side: Literal["BUY", "SELL"],
        qty: int,
        price: float,
        mode: Literal["PAPER", "LIVE_GUARDED"],
        source: str,
        access_token: Optional[str] = None,
    ) -> dict:
        """Execute in PAPER mode or call Paytm Money API when LIVE_GUARDED is enabled."""
        exec_price = round(float(price), 2)
        now_time = datetime.now().strftime("%H:%M:%S")

        if mode == "LIVE_GUARDED" and self.live_api_enabled:
            if not access_token or len(access_token.strip()) < 8:
                raise RuntimeError("Paytm access token missing for LIVE_GUARDED order.")

            payload = {
                "symbol": symbol,
                "transaction_type": side,
                "quantity": qty,
                "price": exec_price,
                "order_type": "LIMIT" if exec_price > 0 else "MARKET",
                "product": "INTRADAY",
                "source": source,
            }
            url = f"{self.base_url}{self.order_path}"
            req = request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers=self._headers(access_token),
                method="POST",
            )
            with request.urlopen(req, timeout=5) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                remote_id = (
                    body.get("data", {}).get("order_id")
                    if isinstance(body, dict) and isinstance(body.get("data"), dict)
                    else None
                )
                return {
                    "order_id": str(remote_id or order_id),
                    "symbol": symbol,
                    "side": side,
                    "qty": qty,
                    "entry_price": exec_price,
                    "mode": mode,
                    "source": source,
                    "status": "OPEN",
                    "execution_channel": "PAYTM_LIVE",
                    "time": now_time,
                    "timestamp_utc": datetime.now(timezone.utc).isoformat(),
                }

        return {
            "order_id": order_id,
            "symbol": symbol,
            "side": side,
            "qty": qty,
            "entry_price": exec_price,
            "mode": mode,
            "source": source,
            "status": "FILLED",
            "execution_channel": "PAPER_SIMULATED",
            "time": now_time,
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        }
