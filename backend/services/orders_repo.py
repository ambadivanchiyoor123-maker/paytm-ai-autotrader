from datetime import datetime, timezone
import os
from typing import Any

from supabase import Client, create_client


def get_supabase_client() -> Client | None:
    url = os.getenv("SUPABASE_URL", "").strip()
    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    if not url or not service_key:
        return None
    return create_client(url, service_key)


def build_order_record(payload: dict[str, Any], order_id: str) -> dict[str, Any]:
    now_utc = datetime.now(timezone.utc)
    side = str(payload.get("side", "")).upper().strip()
    mode = str(payload.get("mode", "PAPER")).upper().strip()
    qty = int(payload["qty"])
    entry_price = float(payload.get("price", payload.get("entry_price", 0.0)))

    return {
        "order_id": order_id,
        "symbol": str(payload.get("symbol", "")).upper().strip(),
        "side": side,
        "qty": qty,
        "entry_price": entry_price,
        "mode": mode,
        "source": str(payload.get("source", "Manual")),
        "status": str(payload.get("status", "FILLED")),
        "execution_channel": str(payload.get("execution_channel", "PAPER_SIMULATED")),
        "time": now_utc.strftime("%H:%M:%S"),
        "timestamp_utc": now_utc.isoformat(),
    }


def insert_order(order_record: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    client = get_supabase_client()
    if client is None:
        return {**order_record, "persisted_to_db": False}, False

    row_to_insert = {**order_record, "persisted_to_db": True}
    response = client.table("orders").insert(row_to_insert).execute()
    rows = response.data or []
    if not rows:
        raise RuntimeError("Supabase insert returned no row data")

    saved = dict(rows[0])
    saved["persisted_to_db"] = True
    return saved, True


def list_orders(limit: int = 100, fallback_orders: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    client = get_supabase_client()
    if client is None:
        return fallback_orders or []

    response = (
        client.table("orders")
        .select("*")
        .order("timestamp_utc", desc=True)
        .limit(limit)
        .execute()
    )
    return response.data or []
