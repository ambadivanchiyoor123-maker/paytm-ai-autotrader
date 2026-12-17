from datetime import datetime, timedelta, timezone
import hashlib
from typing import Dict, List, Optional, Tuple


def hash_recovery_code(code: str) -> str:
    cleaned = (code or "").strip().upper()
    return hashlib.sha256(cleaned.encode("utf-8")).hexdigest()


class SmartAntiLockoutGuard:
    """
    Provides tiered cooldowns on repeated failed attempts without permanent lockouts.
    """

    def __init__(self) -> None:
        # Keyed by normalized email (or email + ip)
        self._state: Dict[str, Dict[str, object]] = {}

    def _get_entry(self, key: str) -> Dict[str, object]:
        if key not in self._state:
            self._state[key] = {
                "failed_count": 0,
                "lock_until": None,
            }
        return self._state[key]

    def check_allowed(self, key: str, now: Optional[datetime] = None) -> Tuple[bool, int]:
        current_time = now or datetime.now(timezone.utc)
        entry = self._get_entry(key)
        lock_until = entry.get("lock_until")

        if isinstance(lock_until, datetime) and lock_until > current_time:
            remaining_seconds = int((lock_until - current_time).total_seconds()) + 1
            return False, max(remaining_seconds, 1)

        return True, 0

    def record_failure(self, key: str, now: Optional[datetime] = None) -> Tuple[int, int]:
        current_time = now or datetime.now(timezone.utc)
        entry = self._get_entry(key)
        failed_count = int(entry.get("failed_count", 0)) + 1
        entry["failed_count"] = failed_count

        # Tiered cooldowns: no lock on 1-2 tries, brief cooldown at 3, longer at 5+
        cooldown_seconds = 0
        if failed_count >= 5:
            cooldown_seconds = 300  # 5 minutes
        elif failed_count == 3:
            cooldown_seconds = 30   # 30 seconds

        if cooldown_seconds > 0:
            entry["lock_until"] = current_time + timedelta(seconds=cooldown_seconds)
        else:
            entry["lock_until"] = None

        return failed_count, cooldown_seconds

    def record_success(self, key: str) -> None:
        self._state[key] = {
            "failed_count": 0,
            "lock_until": None,
        }


def verify_and_consume_backup_code(
    provided_code: str,
    stored_code_hashes: List[str],
) -> Tuple[bool, List[str]]:
    """
    Verifies a backup recovery code against stored SHA-256 hashes.
    Returns (is_valid, remaining_hashes).
    """
    provided_hash = hash_recovery_code(provided_code)
    remaining: List[str] = []
    matched = False

    for h in stored_code_hashes:
        if not matched and h == provided_hash:
            matched = True
            # Consume the matched backup code so it cannot be reused
            continue
        remaining.append(h)

    return matched, remaining