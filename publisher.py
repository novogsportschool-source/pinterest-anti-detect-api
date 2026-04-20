#!/usr/bin/env python3
"""
Pinterest Auto-Publisher v3.0 (Round-Robin Edition)
─────────────────────────────
Забирает записи из таблицы pinterest_food_queue (Supabase),
публикует через ApiPin-сервер (server.js) и обновляет статусы.

Улучшения:
  • Справедливая очередь: берет строго по 1 пину из каждой категории
"""

import argparse
import logging
import os
import signal
import sys
import time
from datetime import datetime, timezone
from typing import Optional

import requests
from dotenv import load_dotenv
from supabase import Client, create_client
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential,
)

# ──────────────────────────────────────────────
# 1. КОНФИГУРАЦИЯ
# ──────────────────────────────────────────────
load_dotenv()

SUPABASE_URL: str = os.getenv("SUPABASE_URL", "")
SUPABASE_KEY: str = os.getenv("SUPABASE_KEY", "")
API_PIN_URL: str = os.getenv("API_PIN_URL", "http://localhost:3005")

BATCH_SIZE: int = int(os.getenv("BATCH_SIZE", "5"))
DELAY_SEC: int = int(os.getenv("DELAY_SEC", "30"))
REQUEST_TIMEOUT: int = int(os.getenv("REQUEST_TIMEOUT", "30"))
TABLE_NAME: str = "pinterest_food_queue"

# Аккаунты и доски — по одной записи на категорию.
CONFIG: dict = {
    "desserts": {
        "login": "bezsmertniysergiy123@gmail.com",
        "token": "desserts_token_777",
        "board_id": "1106337533402405073",
    },
     "cake": {
         "login": "novogsportschool@gmail.com",
         "token": "cake_token_777",
         "board_id": "1121818657121433672",
     },
}

# ──────────────────────────────────────────────
# 2. ЛОГИРОВАНИЕ
# ──────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("publisher")

# ──────────────────────────────────────────────
# 3. GRACEFUL SHUTDOWN
# ──────────────────────────────────────────────
_shutdown_requested = False

def _handle_signal(signum, frame):
    global _shutdown_requested
    sig_name = signal.Signals(signum).name
    log.warning(f"Получен сигнал {sig_name} — завершаю после текущего пина...")
    _shutdown_requested = True

signal.signal(signal.SIGINT, _handle_signal)
signal.signal(signal.SIGTERM, _handle_signal)

# ──────────────────────────────────────────────
# 4. ИНИЦИАЛИЗАЦИЯ SUPABASE
# ──────────────────────────────────────────────
if not SUPABASE_URL or not SUPABASE_KEY:
    log.error("SUPABASE_URL и SUPABASE_KEY обязательны. Задайте их в .env")
    sys.exit(1)

supabase: Client = create_client(SUPABASE_URL, SUPABASE_KEY)

# ──────────────────────────────────────────────
# 5. ВАЛИДАЦИЯ
# ──────────────────────────────────────────────
def validate_row(row: dict) -> Optional[str]:
    """Проверяет строку перед публикацией. Возвращает текст ошибки или None."""
    if not row.get("storage_path"):
        return "Отсутствует storage_path"
    if not row.get("category"):
        return "Отсутствует category"
    if not row.get("title") and not row.get("description"):
        return "Пустой title и description"
    return None

# ──────────────────────────────────────────────
# 6. ПУБЛИКАЦИЯ С RETRY
# ──────────────────────────────────────────────
@retry(
    retry=retry_if_exception_type((requests.ConnectionError, requests.Timeout)),
    stop=stop_after_attempt(3),
    wait=wait_exponential(multiplier=2, min=4, max=30),
    before_sleep=lambda rs: log.warning(
        f"Повтор #{rs.attempt_number} через {rs.next_action.sleep:.0f}с..."
    ),
    reraise=True,
)
def _call_api(payload: dict) -> requests.Response:
    """Отправляет запрос к ApiPin с автоматическим retry."""
    return requests.post(
        f"{API_PIN_URL}/pin/create",
        json=payload,
        timeout=REQUEST_TIMEOUT,
    )

def publish_pin(row: dict, dry_run: bool = False) -> bool:
    """Публикует один пин. True — успех, False — ошибка/пропуск."""
    row_id = row.get("id", "?")
    cat = row.get("category", "unknown")

    err = validate_row(row)
    if err:
        log.error(f"[ID {row_id}] Валидация: {err}")
        _update_status(row_id, "error")
        return False

    if cat not in CONFIG:
        log.warning(f"[ID {row_id}] Категория '{cat}' не настроена — пропуск")
        return False

    acc = CONFIG[cat]

    image_url = (
        f"{SUPABASE_URL}/storage/v1/object/public/"
        f"pinterest-images/{row['storage_path']}"
    )
    link_url = row.get("final_pin_url", "https://www.instagram.com/coffe_cocoss")

    payload = {
        "username": acc["login"],
        "token": acc["token"],
        "board_id": acc["board_id"],
        "title": (row.get("title") or "")[:100],
        "description": (row.get("description") or "")[:500],
        "link": link_url,
        "image": image_url,
    }

    if dry_run:
        log.info(f"[DRY-RUN] [ID {row_id}] {cat} -> {row.get('title', '')[:50]}")
        return True

    try:
        resp = _call_api(payload)

        if resp.status_code == 200:
            data = resp.json()
            pin_id = data.get("pin_id", "n/a")
            log.info(f"[ID {row_id}] Опубликован (pin_id={pin_id}, cat={cat})")
            _update_status(row_id, "published")
            return True
        else:
            body = resp.text[:200]
            log.error(f"[ID {row_id}] API ответ {resp.status_code}: {body}")
            _update_status(row_id, "error")
            return False

    except requests.ConnectionError:
        log.error(f"[ID {row_id}] ApiPin недоступен ({API_PIN_URL})")
        _update_status(row_id, "error")
        return False
    except requests.Timeout:
        log.error(f"[ID {row_id}] Таймаут запроса к ApiPin")
        _update_status(row_id, "error")
        return False
    except Exception as exc:
        log.error(f"[ID {row_id}] Непредвиденная ошибка: {exc}")
        _update_status(row_id, "error")
        return False

# ──────────────────────────────────────────────
# 7. ОБНОВЛЕНИЕ СТАТУСА В SUPABASE
# ──────────────────────────────────────────────
def _update_status(row_id: int, status: str):
    """Обновляет статус записи; при published ставит ISO-8601 timestamp."""
    try:
        update_data: dict = {"status": status}
        if status == "published":
            update_data["published_at"] = datetime.now(timezone.utc).isoformat()

        supabase.table(TABLE_NAME).update(update_data).eq("id", row_id).execute()
    except Exception as exc:
        log.error(f"[ID {row_id}] Не удалось обновить статус: {exc}")

# ──────────────────────────────────────────────
# 8. ПОЛУЧЕНИЕ ОЧЕРЕДИ (ИЗМЕНЕНО: СПРАВЕДЛИВАЯ ОЧЕРЕДЬ)
# ──────────────────────────────────────────────
def fetch_queue(categories: list, limit: int) -> list:
    """Забирает записи pending по одной из каждой категории (справедливая очередь)."""
    collected_pins = []
    try:
        # Цикл по всем активным категориям
        for cat in categories:
            result = (
                supabase.table(TABLE_NAME)
                .select("*")
                .eq("status", "pending")
                .eq("category", cat)
                .order("id")
                .limit(1)  # Берем строго 1 самый старый пин из этой категории
                .execute()
            )
            # Если в этой категории есть пины, добавляем в наш список
            if result.data:
                collected_pins.extend(result.data)
                
        # Ограничиваем общий список лимитом BATCH_SIZE
        return collected_pins[:limit]
    except Exception as exc:
        log.error(f"Ошибка при запросе очереди: {exc}")
        return []

# ──────────────────────────────────────────────
# 9. ОСНОВНОЙ ЦИКЛ
# ──────────────────────────────────────────────
def main():
    parser = argparse.ArgumentParser(description="Pinterest Auto-Publisher v3.0")
    parser.add_argument("--dry-run", action="store_true",
                        help="Проверить без реальной публикации")
    parser.add_argument("--batch", type=int, default=BATCH_SIZE,
                        help=f"Пинов за запуск (default {BATCH_SIZE})")
    parser.add_argument("--delay", type=int, default=DELAY_SEC,
                        help=f"Пауза между пинами, сек (default {DELAY_SEC})")
    args = parser.parse_args()

    active_categories = list(CONFIG.keys())
    if not active_categories:
        log.warning("Нет активных категорий — нечего публиковать.")
        return

    mode = " | DRY-RUN" if args.dry_run else ""
    log.info(
        f"Запуск | категории={active_categories} | "
        f"batch={args.batch} | delay={args.delay}с{mode}"
    )

    rows = fetch_queue(active_categories, args.batch)
    if not rows:
        log.info("Нет записей pending — отдыхаем.")
        return

    log.info(f"В работе: {len(rows)} шт.")
    stats = {"ok": 0, "fail": 0, "skip": 0}

    for i, row in enumerate(rows):
        if _shutdown_requested:
            log.warning("Прерывание — остаток не обработан.")
            break

        success = publish_pin(row, dry_run=args.dry_run)
        if success:
            stats["ok"] += 1
        elif row.get("category", "") not in CONFIG:
            stats["skip"] += 1
        else:
            stats["fail"] += 1

        # Пауза (кроме последнего)
        if i < len(rows) - 1 and not _shutdown_requested:
            log.info(f"Пауза {args.delay}с...")
            for _ in range(args.delay):
                if _shutdown_requested:
                    break
                time.sleep(1)

    log.info(
        f"Готово | ok={stats['ok']} | fail={stats['fail']} | skip={stats['skip']}"
    )

if __name__ == "__main__":
    main()