from pathlib import Path as _Path
import sys as _sys
_BACKEND_DIR = str(_Path(__file__).resolve().parent)
if _BACKEND_DIR not in _sys.path:
    _sys.path.insert(0, _BACKEND_DIR)
from services.orders_repo import build_order_record, insert_order, list_orders as repo_list_orders

from pathlib import Path as _Path
import sys as _sys
_BACKEND_DIR = str(_Path(__file__).resolve().parent)
if _BACKEND_DIR not in _sys.path:
    _sys.path.insert(0, _BACKEND_DIR)
from services.orders_repo import build_order_record, insert_order, list_orders

from datetime import date, datetime, timezone
import os
from pathlib import Path
from threading import Lock
from typing import List, Literal, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, EmailStr, Field
from supabase import Client, create_client

from auth_guard import SmartAntiLockoutGuard, verify_and_consume_backup_code
from paytm_money_client import PaytmMoneyClient
from security_utils import decrypt_secret, encrypt_secret, verify_totp_code

load_dotenv()
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env", override=True)

app = FastAPI(title="Stealth Trading Backend", version="0.4.0")

# Configure allowed frontend origin(s) via environment variable
allowed_origins_raw = os.environ.get(
    "ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"
)
allowed_origins = [o.strip() for o in allowed_origins_raw.split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
)

anti_lockout = SmartAntiLockoutGuard()
paytm_client = PaytmMoneyClient()

_state_lock = Lock()
_trading_frozen = False
_freeze_reason: Optional[str] = None
_encrypted_paytm_token: Optional[str] = None
_orders_store: List[dict] = []
_order_counter = 200

_base_prices = {
    "NIFTY 50": 24650.0,
    "RELIANCE": 1305.0,
    "HDFCBANK": 1746.5,
    "TCS": 4120.0,
    "INFY": 1890.0,
}


def _get_supabase_client() -> Optional[Client]:
    url = os.environ.get("SUPABASE_URL", "").strip()
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    if not url or not service_key:
        return None
    return create_client(url, service_key)


def _persist_order_to_supabase(order_record: dict) -> bool:
    sb = _get_supabase_client()
    if sb is None:
        return False
    row = {
        "order_id": order_record["order_id"],
        "symbol": order_record["symbol"],
        "side": order_record["side"],
        "qty": int(order_record["qty"]),
        "entry_price": float(order_record["entry_price"]),
        "mode": order_record["mode"],
        "source": order_record.get("source", "Manual"),
        "status": order_record.get("status", "FILLED"),
        "execution_channel": order_record.get("execution_channel", "PAPER_SIMULATED"),
        "order_time": order_record.get("time"),
    }
    try:
        sb.table("orders").upsert(row, on_conflict="order_id").execute()
        return True
    except Exception:
        return False


def _load_orders_from_supabase(limit: int = 100) -> List[dict]:
    sb = _get_supabase_client()
    if sb is None:
        return []
    try:
        res = (
            sb.table("orders")
            .select(
                "order_id, symbol, side, qty, entry_price, mode, source, status, execution_channel, order_time"
            )
            .order("created_at", desc=True)
            .limit(limit)
            .execute()
        )
        rows = res.data or []
        return [
            {
                "order_id": r["order_id"],
                "symbol": r["symbol"],
                "side": r["side"],
                "qty": int(r["qty"]),
                "entry_price": float(r["entry_price"]),
                "mode": r["mode"],
                "source": r.get("source") or "Manual",
                "status": r.get("status") or "FILLED",
                "execution_channel": r.get("execution_channel") or "PAPER_SIMULATED",
                "time": r.get("order_time") or "",
            }
            for r in rows
        ]
    except Exception:
        return []


def _get_decrypted_paytm_token() -> Optional[str]:
    if not _encrypted_paytm_token:
        return None
    try:
        return decrypt_secret(_encrypted_paytm_token)
    except Exception:
        return None


def _log_security_event(
    event_type: str,
    email_attempted: str,
    request: Request,
    details: str,
) -> None:
    client_ip = request.client.host if request.client else "unknown"
    user_agent = request.headers.get("user-agent", "unknown")
    sb = _get_supabase_client()
    if sb is None:
        return
    try:
        sb.table("security_audit_logs").insert(
            {
                "event_type": event_type,
                "email_attempted": email_attempted,
                "ip_address": client_ip,
                "user_agent": user_agent,
                "details": details,
            }
        ).execute()
    except Exception:
        pass


class LoginRequest(BaseModel):
    email: EmailStr
    code: str = Field(..., min_length=6, max_length=32)


class TokenConfigRequest(BaseModel):
    paytm_access_token: str = Field(..., min_length=8)
    daily_capital: float = Field(..., ge=0)
    max_daily_loss: float = Field(..., ge=0)
    auto_trading_enabled: bool = False


class KillSwitchRequest(BaseModel):
    reason: str = Field(default="Manual kill-switch activated", max_length=250)


class PlaceOrderRequest(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=40)
    side: Literal["BUY", "SELL"]
    qty: int = Field(..., gt=0, le=100000)
    price: Optional[float] = Field(default=None, gt=0)
    mode: Literal["PAPER", "LIVE_GUARDED"] = "PAPER"
    source: str = Field(default="Manual", max_length=60)


@app.get("/health")
def health() -> dict:
    with _state_lock:
        frozen = _trading_frozen
        reason = _freeze_reason if frozen else None
    return {
        "status": "ok",
        "trading_frozen": frozen,
        "freeze_reason": reason,
        "paytm_live_api_enabled": paytm_client.live_api_enabled,
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
    }
@app.post("/auth/login")
def login(payload: LoginRequest, request: Request) -> dict:
    allowed_email = os.environ.get("ALLOWED_ADMIN_EMAIL", "").strip().lower()
    totp_secret_enc = os.environ.get("TOTP_SECRET_ENCRYPTED", "").strip()
    backup_hashes_raw = os.environ.get("BACKUP_CODE_HASHES_CSV", "").strip()

    email_norm = payload.email.strip().lower()
    guard_key = email_norm

    allowed, retry_after = anti_lockout.check_allowed(guard_key)
    if not allowed:
        _log_security_event(
            "LOGIN_COOLDOWN_BLOCK",
            email_norm,
            request,
            f"Blocked during cooldown; retry_after={retry_after}s",
        )
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed attempts. Please wait {retry_after} seconds and try again.",
        )

    if not allowed_email or email_norm != allowed_email:
        failed_count, cooldown = anti_lockout.record_failure(guard_key)
        _log_security_event(
            "LOGIN_INVALID_EMAIL",
            email_norm,
            request,
            f"Unauthorized email attempt (attempt #{failed_count}, cooldown={cooldown}s)",
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials.",
        )

    verified = False
    used_backup = False

    if totp_secret_enc:
        try:
            totp_secret = decrypt_secret(totp_secret_enc)
            if verify_totp_code(totp_secret, payload.code):
                verified = True
        except Exception:
            verified = False

    remaining_hashes: List[str] = []
    if not verified and backup_hashes_raw:
        stored_hashes = [h.strip() for h in backup_hashes_raw.split(",") if h.strip()]
        matched, remaining_hashes = verify_and_consume_backup_code(
            payload.code, stored_hashes
        )
        if matched:
            verified = True
            used_backup = True

    if not verified:
        failed_count, cooldown = anti_lockout.record_failure(guard_key)
        _log_security_event(
            "LOGIN_FAILED_CODE",
            email_norm,
            request,
            f"Invalid TOTP/backup code (attempt #{failed_count}, cooldown={cooldown}s)",
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication code.",
        )

    anti_lockout.record_success(guard_key)
    _log_security_event(
        "LOGIN_BACKUP_USED" if used_backup else "LOGIN_SUCCESS",
        email_norm,
        request,
        "Authenticated via backup code" if used_backup else "Authenticated via TOTP",
    )

    response = {
        "authenticated": True,
        "used_backup_code": used_backup,
        "remaining_backup_codes_count": len(remaining_hashes) if used_backup else None,
    }
    if used_backup:
        response["remaining_backup_code_hashes"] = remaining_hashes
    return response


@app.post("/config/token")
def save_daily_token_config(payload: TokenConfigRequest) -> dict:
    global _trading_frozen, _freeze_reason, _encrypted_paytm_token
    try:
        encrypted_token = encrypt_secret(payload.paytm_access_token)
        today_str = date.today().isoformat()

        with _state_lock:
            _trading_frozen = False
            _freeze_reason = None
            _encrypted_paytm_token = encrypted_token

        record = {
            "trade_date": today_str,
            "daily_capital": payload.daily_capital,
            "max_daily_loss": payload.max_daily_loss,
            "auto_trading_enabled": payload.auto_trading_enabled,
            "trading_frozen": False,
            "freeze_reason": None,
            "encrypted_paytm_token": encrypted_token,
            "token_verified_at": datetime.now(timezone.utc).isoformat(),
        }

        sb = _get_supabase_client()
        if sb is not None:
            try:
                sb.table("daily_trading_config").upsert(
                    record, on_conflict="trade_date"
                ).execute()
            except Exception:
                pass

        return {
            "saved": True,
            "trade_date": today_str,
            "encrypted_token_preview": encrypted_token[:16] + "...",
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}")


@app.get("/signals")
def get_signals() -> dict:
    with _state_lock:
        nifty_px = round(_base_prices.get("NIFTY 50", 24650.0), 2)
        rel_px = round(_base_prices.get("RELIANCE", 1305.0), 2)
        hdfc_px = round(_base_prices.get("HDFCBANK", 1746.5), 2)

    return {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "signals": [
            {
                "id": "SIG-NIFTY",
                "symbol": "NIFTY 50",
                "action": "HOLD",
                "confidence": "76%",
                "basePrice": nifty_px,
                "note": "Consolidation near intraday pivot; wait for breakout",
            },
            {
                "id": "SIG-REL",
                "symbol": "RELIANCE",
                "action": "BUY",
                "confidence": "83%",
                "basePrice": rel_px,
                "note": "Strong volume uptick above VWAP",
            },
            {
                "id": "SIG-HDFC",
                "symbol": "HDFCBANK",
                "action": "BUY",
                "confidence": "79%",
                "basePrice": hdfc_px,
                "note": "Higher-low support holding on 5m chart",
            },
        ],
    }


@app.get("/market/prices")
def get_market_prices(symbols: str = Query(default="NIFTY 50,RELIANCE,HDFCBANK")) -> dict:
    requested = [s.strip() for s in symbols.split(",") if s.strip()]
    with _state_lock:
        snapshot = dict(_base_prices)
        token = _get_decrypted_paytm_token()

    items, updated, source_mode = paytm_client.fetch_ltp_batch(
        requested, snapshot, access_token=token
    )

    with _state_lock:
        _base_prices.update(updated)

    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "source": source_mode,
        "prices": items,
    }


def _sync_order_counter_from_db() -> None:
    global _order_counter
    try:
        existing = repo_list_orders(limit=200, fallback_orders=[])
        max_num = _order_counter
        for item in existing:
            oid = str(item.get("order_id") or "")
            if oid.startswith("ORD-") and oid[4:].isdigit():
                val = int(oid[4:])
                if val > max_num:
                    max_num = val
        if max_num >= _order_counter:
            _order_counter = max_num
    except Exception:
        pass

@app.post("/orders/place")
def place_order(payload: PlaceOrderRequest) -> dict:
    global _order_counter


    _sync_order_counter_from_db()
    with _state_lock:
        if _trading_frozen:
            raise HTTPException(
                status_code=status.HTTP_423_LOCKED,
                detail=_freeze_reason or "Trading is frozen by kill-switch.",
            )
        _order_counter += 1
        order_id = f"ORD-{_order_counter}"
        sym = payload.symbol.strip()
        ref_price = (
            payload.price
            if payload.price is not None
            else _base_prices.get(sym, 1300.0)
        )
        token = _get_decrypted_paytm_token()

    try:
        order_record = paytm_client.place_order(
            order_id=order_id,
            symbol=sym,
            side=payload.side,
            qty=payload.qty,
            price=float(ref_price),
            mode=payload.mode,
            source=payload.source,
            access_token=token,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))

    try:
        order_record, persisted = insert_order(order_record)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Order persistence failed: {exc}",
        ) from exc
    order_record["persisted_to_db"] = persisted

    with _state_lock:
        _base_prices[sym] = float(order_record["entry_price"])
        _orders_store.insert(0, order_record)
        del _orders_store[100:]

    return {
        "placed": True,
        "persisted_to_db": persisted,
        "order": order_record,
    }


@app.get("/orders")
def list_orders(limit: int = 100) -> dict:
    with _state_lock:
        fallback = list(_orders_store)
    try:
        orders = repo_list_orders(limit=limit, fallback_orders=fallback)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to retrieve orders: {exc}",
        ) from exc

    has_db = bool(os.getenv("SUPABASE_URL", "").strip() and os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip())
    source = "SUPABASE" if has_db else "MEMORY"
    return {"orders": orders, "source": source, "count": len(orders)}

@app.post("/trading/kill-switch")
def activate_kill_switch(payload: KillSwitchRequest, request: Request) -> dict:
    global _trading_frozen, _freeze_reason
    today_str = date.today().isoformat()
    reason_clean = payload.reason.strip() or "Manual kill-switch activated"

    with _state_lock:
        _trading_frozen = True
        _freeze_reason = reason_clean

    sb = _get_supabase_client()
    if sb is not None:
        try:
            sb.table("daily_trading_config").update(
                {
                    "auto_trading_enabled": False,
                    "trading_frozen": True,
                    "freeze_reason": reason_clean,
                }
            ).eq("trade_date", today_str).execute()
        except Exception:
            pass

    _log_security_event(
        "KILL_SWITCH_ACTIVATED",
        os.environ.get("ALLOWED_ADMIN_EMAIL", "admin"),
        request,
        reason_clean,
    )

    return {
        "frozen": True,
        "trade_date": today_str,
        "reason": reason_clean,
    }


@app.post("/trading/reset-freeze")
def reset_trading_freeze(request: Request) -> dict:
    global _trading_frozen, _freeze_reason
    today_str = date.today().isoformat()

    with _state_lock:
        _trading_frozen = False
        _freeze_reason = None

    sb = _get_supabase_client()
    if sb is not None:
        try:
            sb.table("daily_trading_config").update(
                {
                    "trading_frozen": False,
                    "freeze_reason": None,
                }
            ).eq("trade_date", today_str).execute()
        except Exception:
            pass

    _log_security_event(
        "KILL_SWITCH_RESET",
        os.environ.get("ALLOWED_ADMIN_EMAIL", "admin"),
        request,
        "Trading freeze cleared via /trading/reset-freeze",
    )

    return {
        "frozen": False,
        "trade_date": today_str,
        "reason": None,
    }



