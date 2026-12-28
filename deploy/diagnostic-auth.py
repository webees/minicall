import argparse
import getpass
import hashlib
import os
from pathlib import Path
import secrets

ROOT = Path(__file__).resolve().parents[1]
SECRETS = ROOT / ".secrets"


def create(path, content):
    with path.open("x", encoding="utf-8") as output:
        output.write(content)


def main():
    parser = argparse.ArgumentParser(description="Create the diagnostic verifier / 创建诊断密码校验文件")
    parser.add_argument("--init", action="store_true", help="Initialize missing local settings / 初始化缺失的本地配置")
    args = parser.parse_args()
    os.umask(0o077)
    auth = SECRETS / "diagnostic_auth"
    turn = SECRETS / "turn_secret"
    settings = ROOT / ".env"
    if not auth.exists():
        password = getpass.getpass("Diagnostic password / 诊断密码: ")
        if not 1 <= len(password) <= 128 or password != getpass.getpass("Repeat / 重复输入: "):
            raise SystemExit("Passwords must match and contain 1–128 characters / 密码须一致且为 1–128 个字符")
        salt = secrets.token_bytes(16)
        verifier = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600000)
        SECRETS.mkdir(mode=0o700, exist_ok=True)
        create(auth, f"{salt.hex()}:{verifier.hex()}\n")
    elif not args.init:
        raise SystemExit("Verifier already exists / 校验文件已存在")
    if args.init:
        if not turn.exists():
            create(turn, secrets.token_hex(32) + "\n")
        if not settings.exists():
            create(settings, (ROOT / ".env.example").read_text(encoding="utf-8"))


if __name__ == "__main__":
    main()
