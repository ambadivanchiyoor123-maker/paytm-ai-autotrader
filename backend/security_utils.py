import base64
import hashlib
import os
from cryptography.fernet import Fernet
import pyotp


def _build_fernet(master_secret: str) -> Fernet:
    digest = hashlib.sha256(master_secret.encode("utf-8")).digest()
    key = base64.urlsafe_b64encode(digest)
    return Fernet(key)


def encrypt_secret(plain_text: str) -> str:
    master_secret = os.environ.get("ENCRYPTION_MASTER_KEY", "")
    if not master_secret:
        raise RuntimeError("ENCRYPTION_MASTER_KEY is not configured")
    f = _build_fernet(master_secret)
    return f.encrypt(plain_text.encode("utf-8")).decode("utf-8")


def decrypt_secret(cipher_text: str) -> str:
    master_secret = os.environ.get("ENCRYPTION_MASTER_KEY", "")
    if not master_secret:
        raise RuntimeError("ENCRYPTION_MASTER_KEY is not configured")
    f = _build_fernet(master_secret)
    return f.decrypt(cipher_text.encode("utf-8")).decode("utf-8")


def verify_totp_code(totp_secret: str, code: str) -> bool:
    clean_code = (code or "").strip().replace(" ", "")
    if not totp_secret or not clean_code.isdigit() or len(clean_code) != 6:
        return False
    totp = pyotp.TOTP(totp_secret)
    return bool(totp.verify(clean_code, valid_window=1))